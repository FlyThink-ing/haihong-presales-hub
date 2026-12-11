import { randomUUID } from "node:crypto";
import { audit } from "./audit.js";
import { nowIso } from "./database.js";
import { AppError, assert, CUSTOMER_RELATIONSHIPS, CUSTOMER_STATUSES, PROJECT_STAGES, MANAGER_POSITIONS, ROLES } from "./domain.js";
import { canReadAllCustomersAndQuotes, canReadCustomer, managedUserIds, requireCustomerAccess } from "./permissions.js";
import { recordPendingQuoteHandoffs } from "./quote-handoff-service.js";
import { recordCustomerDictionaryUsage, validateCustomerDictionaryValue } from "./customer-dictionary-service.js";
import { validateMapResource } from "./map-resource.js";

function customerView(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    shortName: row.short_name,
    source: row.source,
    customerType: row.customer_type,
    registeredOn: row.registered_on,
    status: row.status,
    relationshipStatus: row.relationship_status || (row.status === "合同签订完成" ? "DEAL" : "POTENTIAL"),
    starred: Boolean(row.starred_by),
    projectStats: { total: row.project_total || 0, inProgress: row.project_in_progress || 0, signed: row.project_signed || 0, unconfirmed: row.project_unconfirmed || 0 },
    needSummary: row.need_summary,
    industry: row.industry,
    industries: row.industries_json ? JSON.parse(row.industries_json) : row.industry ? [row.industry] : [],
    customerGroup: row.customer_group,
    province: row.province,
    city: row.city,
    district: row.district,
    address: row.address,
    longitude: row.longitude,
    latitude: row.latitude,
    summary: row.summary,
    notes: row.notes,
    owner: { id: row.owner_id, displayName: row.owner_name },
    mapPoint: row.map_x_percent === null || row.map_y_percent === null || !row.map_asset_sha256 ? null : {
      xPercent: row.map_x_percent,
      yPercent: row.map_y_percent,
      assetSha256: row.map_asset_sha256
    },
    lastFollowupAt: row.last_followup_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function optionalText(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function customerIndustries(input, fallback = []) {
  const values = input.industries === undefined
    ? input.industry === undefined ? fallback : input.industry ? [input.industry] : []
    : input.industries;
  assert(Array.isArray(values) && values.length <= 30 && values.every(value => typeof value === "string" && value.trim().length <= 100),
    400, "CUSTOMER_INDUSTRIES_INVALID", "行业最多选择或填写 30 项，每项不超过 100 个字");
  return [...new Set(values.map(value => value.trim()).filter(Boolean))];
}

function coordinate(value, minimum, maximum, label) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  assert(Number.isFinite(number) && number >= minimum && number <= maximum, 400, "CUSTOMER_COORDINATE_INVALID", `${label}必须在 ${minimum} 至 ${maximum} 之间`);
  return number;
}

const ACTIVE_CUSTOMER_FROM = "FROM (SELECT * FROM customers WHERE deleted_at IS NULL) c JOIN users u ON u.id = c.owner_id";

const CUSTOMER_SELECT = `
  SELECT c.*, u.display_name AS owner_name, u.manager_id AS owner_manager_id, star.user_id AS starred_by,
    ps.total AS project_total, ps.in_progress AS project_in_progress, ps.signed AS project_signed, ps.unconfirmed AS project_unconfirmed,
    (SELECT MAX(f.occurred_at) FROM followups f WHERE f.customer_id = c.id) AS last_followup_at
  ${ACTIVE_CUSTOMER_FROM}
  LEFT JOIN customer_stars star ON star.customer_id = c.id AND star.user_id = ?
  LEFT JOIN (
    SELECT customer_id, COUNT(*) AS total,
      SUM(CASE WHEN is_active = 1 AND stage NOT IN ('合同签订完成','丢标','中止') THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN stage = '合同签订完成' THEN 1 ELSE 0 END) AS signed,
      SUM(CASE WHEN is_active = 1 AND stage IS NULL THEN 1 ELSE 0 END) AS unconfirmed
    FROM projects GROUP BY customer_id
  ) ps ON ps.customer_id = c.id
`;

function requireAssignableOwner(db, actor, ownerId) {
  const owner = db.prepare(`SELECT id, role, manager_id, is_active FROM users WHERE id = ?`).get(ownerId);
  assert(owner?.is_active && owner.role === ROLES.PRESALES, 400, "OWNER_INVALID", "负责人必须是已启用的售前人员");
  if (actor.role === ROLES.PRESALES) assert(owner.id === actor.id, 403, "OWNER_FORBIDDEN", "售前人员只能将客户登记到本人名下");
  if (actor.role === ROLES.MANAGER) assert(owner.manager_id === actor.id, 403, "OWNER_FORBIDDEN", "只能选择本人管理范围内的售前人员");
  assert(actor.role !== ROLES.VP, 403, "CUSTOMER_CREATE_FORBIDDEN", "副总经理不直接创建或分配客户");
  return owner;
}

function normalizeCustomerFilters(filters = {}) {
  const result = {
    search: String(filters.search || "").trim(),
    ownerId: String(filters.ownerId || "").trim(),
    status: String(filters.status || "").trim(),
    relationshipStatus: String(filters.relationshipStatus || "").trim(),
    projectStage: String(filters.projectStage || "").trim(),
    starredOnly: filters.starredOnly === true || filters.starredOnly === "true",
    starredFirst: filters.starredFirst === true || filters.starredFirst === "true",
    source: String(filters.source || "").trim(),
    customerType: String(filters.customerType || "").trim(),
    industry: String(filters.industry || "").trim(),
    region: String(filters.region || "").trim(),
    registeredFrom: String(filters.registeredFrom || "").trim(),
    registeredTo: String(filters.registeredTo || "").trim()
  };
  if (result.status) assert(CUSTOMER_STATUSES.includes(result.status), 400, "CUSTOMER_FILTER_STATUS_INVALID", "客户状态筛选值无效");
  if (result.relationshipStatus) assert(CUSTOMER_RELATIONSHIPS.includes(result.relationshipStatus), 400, "CUSTOMER_RELATIONSHIP_INVALID", "请选择有效的客户合作关系");
  if (result.projectStage) assert(result.projectStage === "UNCONFIRMED" || PROJECT_STAGES.includes(result.projectStage), 400, "PROJECT_STAGE_INVALID", "请选择有效的项目阶段");
  if (result.registeredFrom) assert(validDate(result.registeredFrom), 400, "CUSTOMER_FILTER_DATE_INVALID", "登记开始日期无效");
  if (result.registeredTo) assert(validDate(result.registeredTo), 400, "CUSTOMER_FILTER_DATE_INVALID", "登记结束日期无效");
  assert(!result.registeredFrom || !result.registeredTo || result.registeredFrom <= result.registeredTo, 400, "CUSTOMER_FILTER_DATE_RANGE_INVALID", "登记开始日期不能晚于结束日期");
  return result;
}

function customerListScope(db, actor, { companyDirectory = false, includeVpApprovalScope = false } = {}) {
  const companyRead = companyDirectory && canReadAllCustomersAndQuotes(actor);
  const vpApprovalScope = actor.role === ROLES.VP && !companyRead;
  if (vpApprovalScope && !includeVpApprovalScope) return null;
  const ownerIds = companyRead || vpApprovalScope || actor.role === ROLES.ADMIN ? null : managedUserIds(db, actor);
  if (ownerIds && ownerIds.length === 0) return null;
  const clauses = [];
  const params = [];
  if (ownerIds) {
    clauses.push(`c.owner_id IN (${ownerIds.map(() => "?").join(",")})`);
    params.push(...ownerIds);
  }
  return { vpApprovalScope, clauses, params };
}

export function getCustomerDashboardCounts(db, actor) {
  const scope = customerListScope(db, actor);
  if (!scope) return { customerCount: 0, customerStatusCounts: {} };
  const { clauses, params } = scope;
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const counts = db.prepare(`
    SELECT c.status, COUNT(*) AS count
    ${ACTIVE_CUSTOMER_FROM}
    ${where}
    GROUP BY c.status
  `).all(...params);
  return {
    customerCount: counts.reduce((total, row) => total + row.count, 0),
    customerStatusCounts: Object.fromEntries(counts.map(row => [row.status, row.count]))
  };
}

function customerQuery(db, actor, filters = {}, { companyDirectory = false, includeVpApprovalScope = false, limit = 200 } = {}) {
  const normalized = normalizeCustomerFilters(filters);
  const scope = customerListScope(db, actor, { companyDirectory, includeVpApprovalScope });
  if (!scope) return [];
  const { vpApprovalScope, clauses, params } = scope;
  if (vpApprovalScope) {
    clauses.push(`EXISTS (
      SELECT 1 FROM quotes q JOIN quote_versions qv ON qv.quote_id = q.id
      WHERE q.customer_id = c.id AND q.deleted_at IS NULL AND (qv.status = 'APPROVED' OR (qv.status = 'PENDING_VP' AND COALESCE(qv.approval_stage, 'VP') = 'VP'))
    )`);
  }
  if (normalized.search) {
    clauses.push(`(c.full_name LIKE ? OR c.short_name LIKE ? OR c.industry LIKE ? OR c.province LIKE ? OR c.city LIKE ?)`);
    const value = `%${normalized.search}%`;
    params.push(value, value, value, value, value);
  }
  if (normalized.ownerId) { clauses.push("c.owner_id = ?"); params.push(normalized.ownerId); }
  if (normalized.status) { clauses.push("c.status = ?"); params.push(normalized.status); }
  if (normalized.relationshipStatus) { clauses.push("c.relationship_status = ?"); params.push(normalized.relationshipStatus); }
  if (normalized.starredOnly) clauses.push("star.user_id IS NOT NULL");
  if (normalized.projectStage === "UNCONFIRMED") clauses.push("EXISTS (SELECT 1 FROM projects p WHERE p.customer_id = c.id AND p.stage IS NULL)");
  else if (normalized.projectStage) { clauses.push("EXISTS (SELECT 1 FROM projects p WHERE p.customer_id = c.id AND p.stage = ?)"); params.push(normalized.projectStage); }
  if (normalized.source) { clauses.push("c.source = ?"); params.push(normalized.source); }
  if (normalized.customerType) { clauses.push("c.customer_type = ?"); params.push(normalized.customerType); }
  if (normalized.industry) { clauses.push("c.industry LIKE ?"); params.push(`%${normalized.industry}%`); }
  if (normalized.region) {
    clauses.push("(c.province LIKE ? OR c.city LIKE ? OR c.district LIKE ?)");
    const value = `%${normalized.region}%`;
    params.push(value, value, value);
  }
  if (normalized.registeredFrom) { clauses.push("c.registered_on >= ?"); params.push(normalized.registeredFrom); }
  if (normalized.registeredTo) { clauses.push("c.registered_on <= ?"); params.push(normalized.registeredTo); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 5000));
  const rows = db.prepare(`${CUSTOMER_SELECT} ${where} ORDER BY ${normalized.starredFirst ? "(star.user_id IS NOT NULL) DESC, " : ""}c.updated_at DESC, c.id LIMIT ${safeLimit}`).all(actor.id, ...params);
  if (!companyDirectory) return rows.map(customerView);
  return rows.map(row => ({
    ...customerView(row),
    canSupplementRegisteredOn: !row.registered_on && (
      actor.role === ROLES.ADMIN || actor.id === row.owner_id ||
      (actor.role === ROLES.MANAGER && actor.positionCode === MANAGER_POSITIONS.GENERAL_MANAGER && row.owner_manager_id === actor.id)
    )
  }));
}

export function listCustomers(db, actor, filters = {}, options = {}) {
  return customerQuery(db, actor, filters, options);
}

export function listMapCustomers(db, actor, filters = {}, options = {}) {
  return customerQuery(db, actor, filters, { ...options, includeVpApprovalScope: true });
}

export function getCustomer(db, actor, customerId, { companyDirectory = false } = {}) {
  const scoped = canReadCustomer(db, actor, customerId);
  if (!scoped && !(companyDirectory && canReadAllCustomersAndQuotes(actor))) {
    throw new AppError(404, "CUSTOMER_NOT_FOUND", "客户不存在或当前账号无权访问");
  }
  const row = db.prepare(`${CUSTOMER_SELECT} WHERE c.id = ?`).get(actor.id, customerId);
  if (!row) throw new AppError(404, "CUSTOMER_NOT_FOUND", "客户不存在或当前账号无权访问");
  const customer = customerView(row);
  if (!scoped) return customer;
  customer.importOrigins = db.prepare(`
    SELECT o.*, f.original_name, u.display_name AS operated_by_name
    FROM customer_import_origins o
    JOIN stored_files f ON f.id = o.source_file_id
    JOIN users u ON u.id = o.operated_by
    WHERE o.customer_id = ? ORDER BY o.imported_at DESC
  `).all(customerId).map(item => ({
    id: item.id,
    batchId: item.import_job_id,
    sourceFileName: item.original_name,
    sheetName: item.sheet_name,
    sourceRowNumber: item.source_row_number,
    originalRegisteredOn: item.original_registered_on,
    originalStatus: item.original_status,
    mappedStatus: item.mapped_status,
    disposition: item.disposition,
    operatedBy: { id: item.operated_by, displayName: item.operated_by_name },
    importedAt: item.imported_at,
    forceReason: item.force_reason,
    distinguishingBasisType: item.distinguishing_basis_type,
    distinguishingBasis: item.distinguishing_basis
  }));
  customer.visitImportOrigins = db.prepare(`
    SELECT o.*, u.display_name AS operated_by_name
    FROM visit_import_origins o JOIN users u ON u.id = o.operated_by
    WHERE o.customer_id = ? ORDER BY o.imported_at DESC
  `).all(customerId).map(item => ({
    sourceKey: item.source_key,
    batchId: item.import_job_id,
    sourceSha256: item.source_sha256,
    sheetName: item.sheet_name,
    sourceRowNumber: item.source_row_number,
    source: JSON.parse(item.source_json),
    normalized: JSON.parse(item.normalized_json),
    disposition: item.disposition,
    operatedBy: { id: item.operated_by, displayName: item.operated_by_name },
    importedAt: item.imported_at
  }));
  customer.weeklyReportOrigins = db.prepare(`
    SELECT o.*, u.display_name AS first_confirmed_by_name
    FROM weekly_report_origins o
    JOIN users u ON u.id = o.first_confirmed_by
    WHERE EXISTS (
      SELECT 1 FROM weekly_report_decisions d WHERE d.source_key = o.source_key AND d.customer_id = ?
    )
    ORDER BY o.first_confirmed_at DESC
  `).all(customerId).map(item => ({
    sourceKey: item.source_key,
    batchId: item.first_import_job_id,
    sourceSha256: item.source_sha256,
    sheetName: item.sheet_name,
    sourceRowNumber: item.source_row_number,
    sourceCells: JSON.parse(item.cells_json),
    candidates: JSON.parse(item.candidates_json),
    firstConfirmedBy: { id: item.first_confirmed_by, displayName: item.first_confirmed_by_name },
    firstConfirmedAt: item.first_confirmed_at,
    decisions: db.prepare(`SELECT * FROM weekly_report_decisions WHERE source_key = ? AND customer_id = ? ORDER BY operated_at, id`).all(item.source_key, customerId).map(decision => ({
      id: decision.id,
      businessType: decision.business_type,
      dateHandling: decision.date_handling,
      dateCellReference: decision.date_cell_reference,
      contentHandling: decision.content_handling,
      contentCellReferences: JSON.parse(decision.content_cell_references_json),
      operatedBy: decision.operated_by,
      operatedAt: decision.operated_at,
      createdBusinessRecords: [],
      amountTransferred: false
    }))
  }));
  customer.duplicateRelations = db.prepare(`
    SELECT r.*, c.full_name AS related_customer_name
    FROM customer_duplicate_relations r
    JOIN customers c ON c.id = r.related_customer_id
    WHERE r.customer_id = ? ORDER BY r.created_at DESC
  `).all(customerId).filter(item => canReadCustomer(db, actor, item.related_customer_id)).map(item => ({
    id: item.id,
    relatedCustomer: { id: item.related_customer_id, name: item.related_customer_name },
    type: item.relation_type,
    reason: item.reason,
    distinguishingBasisType: item.distinguishing_basis_type,
    distinguishingBasis: item.distinguishing_basis,
    createdAt: item.created_at
  }));
  return customer;
}

export function createCustomer(db, actor, input, { allowUnknownRegisteredOn = false, allowDuplicate = false, allowHistoricalDictionaryValues = false, auditSource = "MANUAL", requireCompleteManual = false } = {}) {
  assert(input?.fullName?.trim(), 400, "CUSTOMER_NAME_REQUIRED", "客户名称不能为空");
  assert(input?.needSummary?.trim(), 400, "CUSTOMER_NEED_REQUIRED", "客户需求不能为空");
  const ownerId = input.ownerId || (actor.role === ROLES.PRESALES ? actor.id : null);
  const industries = customerIndustries(input);
  if (requireCompleteManual) {
    const fields = [["ownerId", "当前负责人"], ["source", "客户来源"], ["customerType", "客户类型"], ["industry", "行业"], ["province", "省份"], ["city", "城市"]];
    const missing = fields.filter(([key]) => !String(key === "ownerId" ? ownerId ?? "" : key === "industry" ? industries.join("、") : input?.[key] ?? "").trim()).map(([, label]) => label);
    assert(!missing.length, 400, "CUSTOMER_REQUIRED_FIELDS_MISSING", `请填写：${missing.join("、")}`);
  }
  const status = input.status ?? (input.relationshipStatus ? "初期接洽" : null);
  const relationshipStatus = input.relationshipStatus ?? (status === "合同签订完成" ? "DEAL" : "POTENTIAL");
  assert(CUSTOMER_STATUSES.includes(status), 400, "CUSTOMER_STATUS_INVALID", "客户状态无效");
  assert(CUSTOMER_RELATIONSHIPS.includes(relationshipStatus), 400, "CUSTOMER_RELATIONSHIP_INVALID", "请选择有效的客户合作关系");
  const registeredOn = input.registeredOn || null;
  if (registeredOn === null) assert(allowUnknownRegisteredOn, 400, "CUSTOMER_REGISTERED_ON_REQUIRED", "登记时间不能为空");
  else assert(validDate(registeredOn), 400, "CUSTOMER_REGISTERED_ON_INVALID", "登记时间必须是有效日期");
  const duplicate = db.prepare(`SELECT id FROM customers WHERE deleted_at IS NULL AND LOWER(TRIM(full_name)) = LOWER(TRIM(?)) LIMIT 1`).get(input.fullName);
  assert(!duplicate || allowDuplicate, 409, "CUSTOMER_NAME_DUPLICATE", "系统内已存在同名客户，请确认主体后处理历史明细");
  requireAssignableOwner(db, actor, ownerId || actor.id);
  if (!allowHistoricalDictionaryValues) {
    validateCustomerDictionaryValue(db, "SOURCE", input.source || null);
    validateCustomerDictionaryValue(db, "TYPE", input.customerType || null);
  }
  const id = randomUUID();
  const timestamp = nowIso();
  db.prepare(`
    INSERT INTO customers (
      id, full_name, short_name, source, customer_type, registered_on, status, relationship_status, need_summary,
      industry, industries_json, customer_group, province, city, district, address, longitude, latitude, summary, notes,
      owner_id, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, input.fullName.trim(), input.shortName?.trim() || null, input.source || null, input.customerType || null,
    registeredOn, status, relationshipStatus, input.needSummary.trim(), industries.join("、") || null, JSON.stringify(industries), optionalText(input.customerGroup),
    input.province || null, input.city || null, input.district || null, input.address || null,
    coordinate(input.longitude, -180, 180, "经度"), coordinate(input.latitude, -90, 90, "纬度"), input.summary || null, input.notes || null,
    ownerId || actor.id, actor.id, timestamp, timestamp
  );
  audit(db, { actorId: actor.id, action: "CUSTOMER_CREATED", entityType: "CUSTOMER", entityId: id, summary: { ownerId: ownerId || actor.id, source: auditSource, registeredOnKnown: registeredOn !== null } });
  recordCustomerDictionaryUsage(db, input.source, input.customerType);
  return getCustomer(db, actor, id);
}

export function updateCustomer(db, actor, customerId, input) {
  requireCustomerAccess(db, actor, customerId);
  const current = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(customerId);
  assert(actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && current.owner_id === actor.id), 403, "CUSTOMER_UPDATE_FORBIDDEN", "仅客户当前负责人或管理员可以修改客户主档");
  const ownerRequested = Object.hasOwn(input || {}, "ownerId");
  if (ownerRequested) assert(actor.role === ROLES.ADMIN, 403, "CUSTOMER_OWNER_UPDATE_FORBIDDEN", "仅管理员可以在客户编辑中变更负责人");
  if (ownerRequested) assert(typeof input.ownerId === "string" && input.ownerId.trim(), 400, "OWNER_INVALID", "请选择已启用的售前负责人");
  const ownerChanged = ownerRequested && input.ownerId !== current.owner_id;
  if (ownerChanged) {
    assert(input.expectedOwnerId === current.owner_id, 409, "CUSTOMER_OWNER_CHANGED", "客户负责人已变化，请重新打开客户档案后再修改");
    assert(typeof input.ownerChangeReason === "string" && input.ownerChangeReason.trim(), 400, "TRANSFER_REASON_REQUIRED", "客户负责人变更必须填写原因");
  }
  const value = { ...customerView({ ...current, owner_name: "" }), ...(input || {}) };
  const industries = customerIndustries(input || {}, value.industries);
  assert(value.fullName?.trim(), 400, "CUSTOMER_NAME_REQUIRED", "客户名称不能为空");
  assert(value.needSummary?.trim(), 400, "CUSTOMER_NEED_REQUIRED", "客户需求不能为空");
  assert(CUSTOMER_STATUSES.includes(value.status), 400, "CUSTOMER_STATUS_INVALID", "客户状态无效");
  assert(CUSTOMER_RELATIONSHIPS.includes(value.relationshipStatus), 400, "CUSTOMER_RELATIONSHIP_INVALID", "请选择有效的客户合作关系");
  const registeredOn = value.registeredOn || null;
  if (registeredOn === null) assert(current.registered_on === null, 400, "CUSTOMER_REGISTERED_ON_REQUIRED", "已有登记时间不能清空");
  else assert(validDate(registeredOn), 400, "CUSTOMER_REGISTERED_ON_INVALID", "登记时间必须是有效日期");
  if (value.fullName.trim() !== current.full_name) {
    const duplicate = db.prepare(`SELECT id FROM customers WHERE deleted_at IS NULL AND id <> ? AND LOWER(TRIM(full_name)) = LOWER(TRIM(?)) LIMIT 1`).get(customerId, value.fullName);
    assert(!duplicate, 409, "CUSTOMER_NAME_DUPLICATE", "系统内已存在同名客户，请确认主体后处理历史明细");
  }

  const next = {
    full_name: value.fullName.trim(),
    short_name: optionalText(value.shortName),
    source: value.source || null,
    customer_type: value.customerType || null,
    registered_on: registeredOn,
    status: value.status,
    relationship_status: value.relationshipStatus,
    need_summary: value.needSummary.trim(),
    industry: industries.join("、") || null,
    industries_json: input?.industries === undefined && input?.industry === undefined ? current.industries_json : JSON.stringify(industries),
    customer_group: optionalText(value.customerGroup),
    province: optionalText(value.province),
    city: optionalText(value.city),
    district: optionalText(value.district),
    address: optionalText(value.address),
    longitude: coordinate(value.longitude, -180, 180, "经度"),
    latitude: coordinate(value.latitude, -90, 90, "纬度"),
    summary: optionalText(value.summary),
    notes: optionalText(value.notes)
  };
  validateCustomerDictionaryValue(db, "SOURCE", next.source, current.source);
  validateCustomerDictionaryValue(db, "TYPE", next.customer_type, current.customer_type);
  const changedFields = Object.keys(next).filter(field => !Object.is(current[field], next[field]));
  if (!changedFields.length && !ownerChanged) return getCustomer(db, actor, customerId);

  const before = Object.fromEntries(changedFields.map(field => [field, current[field]]));
  const after = Object.fromEntries(changedFields.map(field => [field, next[field]]));
  const timestamp = nowIso();
  db.transaction(() => {
    if (ownerChanged) {
      const latest = db.prepare("SELECT owner_id FROM customers WHERE id = ? AND deleted_at IS NULL").get(customerId);
      assert(latest?.owner_id === input.expectedOwnerId, 409, "CUSTOMER_OWNER_CHANGED", "客户负责人已变化，请重新打开客户档案后再修改");
    }
    if (changedFields.length) {
      db.prepare(`
        UPDATE customers SET full_name = ?, short_name = ?, source = ?, customer_type = ?, registered_on = ?, status = ?, relationship_status = ?, need_summary = ?,
          industry = ?, industries_json = ?, customer_group = ?, province = ?, city = ?, district = ?, address = ?, longitude = ?, latitude = ?, summary = ?, notes = ?, updated_at = ?
        WHERE id = ?
      `).run(
        next.full_name, next.short_name, next.source, next.customer_type, next.registered_on, next.status, next.relationship_status, next.need_summary,
        next.industry, next.industries_json, next.customer_group, next.province, next.city, next.district, next.address, next.longitude, next.latitude,
        next.summary, next.notes, timestamp, customerId
      );
      audit(db, {
        actorId: actor.id,
        action: "CUSTOMER_UPDATED",
        entityType: "CUSTOMER",
        entityId: customerId,
        summary: { changedFields, before, after }
      });
      recordCustomerDictionaryUsage(db, next.source, next.customer_type);
      if (current.status !== next.status) {
        audit(db, {
          actorId: actor.id,
          action: "CUSTOMER_STATUS_CHANGED",
          entityType: "CUSTOMER",
          entityId: customerId,
          summary: { before: current.status, after: next.status }
        });
      }
      if (current.registered_on !== next.registered_on) {
        audit(db, { actorId: actor.id, action: current.registered_on ? "CUSTOMER_REGISTERED_ON_CHANGED" : "CUSTOMER_REGISTERED_ON_SUPPLEMENTED", entityType: "CUSTOMER", entityId: customerId, summary: { before: current.registered_on, after: next.registered_on } });
      }
    }
    if (ownerChanged) transferCustomer(db, actor, customerId, { newOwnerId: input.ownerId, reason: input.ownerChangeReason });
  }).immediate();
  return getCustomer(db, actor, customerId);
}

export function setCustomerStar(db, actor, customerId, input = {}) {
  requireCustomerAccess(db, actor, customerId, { companyDirectory: true });
  assert(typeof input.starred === "boolean", 400, "CUSTOMER_STAR_INVALID", "标星状态必须为是或否");
  if (input.starred) db.prepare("INSERT OR IGNORE INTO customer_stars (customer_id, user_id, created_at) VALUES (?, ?, ?)").run(customerId, actor.id, nowIso());
  else db.prepare("DELETE FROM customer_stars WHERE customer_id = ? AND user_id = ?").run(customerId, actor.id);
  // 个人关注不更新业务时间、不写入所有人可见的客户操作日志。
  return { customerId, starred: input.starred };
}

export function deleteCustomer(db, actor, customerId) {
  assert(actor.role === ROLES.ADMIN, 403, "CUSTOMER_DELETE_FORBIDDEN", "仅系统管理员可以删除客户");
  const current = db.prepare("SELECT id, deleted_at FROM customers WHERE id = ?").get(customerId);
  assert(current, 404, "CUSTOMER_NOT_FOUND", "客户不存在");
  if (current.deleted_at) return;
  db.transaction(() => {
    db.prepare("UPDATE customers SET deleted_at = ?, deleted_by = ? WHERE id = ?").run(nowIso(), actor.id, customerId);
    audit(db, { actorId: actor.id, action: "CUSTOMER_DELETED", entityType: "CUSTOMER", entityId: customerId });
  })();
}

export function updateCustomerMapPoint(db, storagePath, actor, customerId, input) {
  requireCustomerAccess(db, actor, customerId);
  const current = db.prepare(`SELECT owner_id, map_x_percent, map_y_percent, map_asset_sha256 FROM customers WHERE id = ?`).get(customerId);
  assert(actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && current.owner_id === actor.id), 403, "CUSTOMER_MAP_POINT_FORBIDDEN", "仅客户当前负责人或管理员可以人工修改客户点位");
  const resource = validateMapResource(storagePath);
  assert(resource.status === "READY", 409, "MAP_RESOURCE_UNAVAILABLE", "中国标准地图原图缺失或未通过校验，禁止保存业务点位");
  const expectedAssetSha256 = String(input?.expectedAssetSha256 || "").trim().toLowerCase();
  assert(expectedAssetSha256 === resource.sha256, 409, "MAP_RESOURCE_CHANGED", "地图原图已变化，请刷新地图后重新选择点位");
  const reason = String(input?.reason || "").trim();
  assert(reason, 400, "CUSTOMER_MAP_POINT_REASON_REQUIRED", "人工选点或修改点位必须填写原因");
  const xPercent = coordinate(input?.xPercent, 0, 100, "地图横向百分比");
  const yPercent = coordinate(input?.yPercent, 0, 100, "地图纵向百分比");
  assert(xPercent !== null && yPercent !== null, 400, "CUSTOMER_MAP_POINT_REQUIRED", "人工选点必须同时提供图片横纵百分比坐标");
  if (Object.is(current.map_x_percent, xPercent) && Object.is(current.map_y_percent, yPercent) && current.map_asset_sha256 === resource.sha256) return getCustomer(db, actor, customerId);
  const timestamp = nowIso();
  db.transaction(() => {
    db.prepare(`UPDATE customers SET map_x_percent = ?, map_y_percent = ?, map_asset_sha256 = ?, updated_at = ? WHERE id = ?`).run(xPercent, yPercent, resource.sha256, timestamp, customerId);
    audit(db, {
      actorId: actor.id,
      action: "CUSTOMER_MAP_POINT_UPDATED",
      entityType: "CUSTOMER",
      entityId: customerId,
      summary: {
        before: { xPercent: current.map_x_percent, yPercent: current.map_y_percent, assetSha256: current.map_asset_sha256 },
        after: { xPercent, yPercent, assetSha256: resource.sha256 },
        reason
      }
    });
  })();
  return getCustomer(db, actor, customerId);
}

export const __test = { normalizeCustomerFilters };

export function supplementCustomerRegisteredOn(db, actor, customerId, { registeredOn }) {
  assert([ROLES.PRESALES, ROLES.MANAGER, ROLES.ADMIN].includes(actor.role), 403, "CUSTOMER_UPDATE_FORBIDDEN", "当前角色不能补录客户登记时间");
  assert(validDate(registeredOn), 400, "CUSTOMER_REGISTERED_ON_INVALID", "登记时间必须是有效日期");
  requireCustomerAccess(db, actor, customerId);
  const customer = db.prepare(`SELECT registered_on FROM customers WHERE id = ?`).get(customerId);
  if (!customer) throw new AppError(404, "CUSTOMER_NOT_FOUND", "客户不存在或当前账号无权访问");
  const timestamp = nowIso();
  db.prepare(`UPDATE customers SET registered_on = ?, updated_at = ? WHERE id = ?`).run(registeredOn, timestamp, customerId);
  audit(db, {
    actorId: actor.id,
    action: customer.registered_on ? "CUSTOMER_REGISTERED_ON_CHANGED" : "CUSTOMER_REGISTERED_ON_SUPPLEMENTED",
    entityType: "CUSTOMER",
    entityId: customerId,
    summary: { before: customer.registered_on, after: registeredOn }
  });
  return getCustomer(db, actor, customerId);
}

export function transferCustomer(db, actor, customerId, { newOwnerId, reason }) {
  assert(actor.role === ROLES.MANAGER || actor.role === ROLES.ADMIN, 403, "TRANSFER_FORBIDDEN", "仅部门负责人或管理员可以转让客户");
  assert(reason?.trim(), 400, "TRANSFER_REASON_REQUIRED", "客户转让必须填写原因");
  requireCustomerAccess(db, actor, customerId);
  const customer = db.prepare(`SELECT owner_id FROM customers WHERE id = ?`).get(customerId);
  assert(customer.owner_id !== newOwnerId, 400, "OWNER_UNCHANGED", "新负责人不能与原负责人相同");
  requireAssignableOwner(db, actor, newOwnerId);
  const previousManagerId = db.prepare(`SELECT manager_id FROM users WHERE id = ?`).get(customer.owner_id).manager_id;
  const timestamp = nowIso();
  db.transaction(() => {
    db.prepare(`UPDATE customers SET owner_id = ?, updated_at = ? WHERE id = ?`).run(newOwnerId, timestamp, customerId);
    recordPendingQuoteHandoffs(db, actor, [customerId], previousManagerId, { reason: reason.trim(), changeType: "CUSTOMER_TRANSFER" });
    db.prepare(`
      INSERT INTO customer_transfers (id, customer_id, previous_owner_id, new_owner_id, operated_by, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), customerId, customer.owner_id, newOwnerId, actor.id, reason.trim(), timestamp);
    audit(db, {
      actorId: actor.id,
      action: "CUSTOMER_TRANSFERRED",
      entityType: "CUSTOMER",
      entityId: customerId,
      summary: { previousOwnerId: customer.owner_id, newOwnerId, reason: reason.trim() }
    });
  })();
  return getCustomer(db, actor, customerId);
}

import { randomUUID } from "node:crypto";
import { audit } from "./audit.js";
import { nowIso } from "./database.js";
import { AppError, assert, PROJECT_STAGES, ROLES } from "./domain.js";
import { updateCustomer } from "./customer-service.js";
import { canReadAllCustomersAndQuotes, canReadCustomer, customerReadScope, requireCustomerAccess } from "./permissions.js";
import { createReminder } from "./reminder-service.js";
import { validCalendarDay } from "./historical-followup-parser.js";

export function requireCustomerWrite(db, actor, customerId) {
  const customer = db.prepare(`SELECT id, owner_id FROM customers WHERE id = ?`).get(customerId);
  assert(customer && canReadCustomer(db, actor, customerId), 404, "CUSTOMER_NOT_FOUND", "客户不存在或当前账号无权访问");
  assert(actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && customer.owner_id === actor.id), 403, "CUSTOMER_WRITE_FORBIDDEN", "仅客户当前负责人可以维护该客户档案");
  return customer;
}

function contactView(row) {
  return {
    id: row.id,
    customerId: row.customer_id,
    name: row.name,
    department: row.department,
    title: row.title,
    mobile: row.mobile,
    wechat: row.wechat,
    email: row.email,
    decisionRole: row.decision_role,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function listContacts(db, actor, customerId, { companyDirectory = false } = {}) {
  requireCustomerAccess(db, actor, customerId, { companyDirectory });
  return db.prepare(`SELECT * FROM contacts WHERE customer_id = ? ORDER BY updated_at DESC`).all(customerId).map(contactView);
}

export function createContact(db, actor, customerId, input) {
  requireCustomerWrite(db, actor, customerId);
  assert(input?.name?.trim(), 400, "CONTACT_NAME_REQUIRED", "联系人姓名不能为空");
  const id = randomUUID();
  const timestamp = nowIso();
  db.prepare(`
    INSERT INTO contacts (id, customer_id, name, department, title, mobile, wechat, email, decision_role, notes, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, customerId, input.name.trim(), input.department || null, input.title || null, input.mobile || null, input.wechat || null, input.email || null, input.decisionRole || null, input.notes || null, actor.id, timestamp, timestamp);
  audit(db, { actorId: actor.id, action: "CONTACT_CREATED", entityType: "CONTACT", entityId: id, summary: { customerId } });
  return contactView(db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(id));
}

export function updateContact(db, actor, contactId, input) {
  const current = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(contactId);
  if (!current) throw new AppError(404, "CONTACT_NOT_FOUND", "联系人不存在或当前账号无权访问");
  requireCustomerWrite(db, actor, current.customer_id);
  assert(input?.name?.trim(), 400, "CONTACT_NAME_REQUIRED", "联系人姓名不能为空");
  const timestamp = nowIso();
  db.prepare(`
    UPDATE contacts SET name = ?, department = ?, title = ?, mobile = ?, wechat = ?, email = ?, decision_role = ?, notes = ?, updated_at = ?
    WHERE id = ?
  `).run(input.name.trim(), input.department || null, input.title || null, input.mobile || null, input.wechat || null, input.email || null, input.decisionRole || null, input.notes || null, timestamp, contactId);
  audit(db, { actorId: actor.id, action: "CONTACT_UPDATED", entityType: "CONTACT", entityId: contactId, summary: { customerId: current.customer_id } });
  return contactView(db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(contactId));
}

function projectView(row) {
  return { id: row.id, customerId: row.customer_id, name: row.name, summary: row.summary, stage: row.stage ?? null, active: Boolean(row.is_active), createdAt: row.created_at };
}

export function listProjects(db, actor, customerId = null, { companyDirectory = false } = {}) {
  if (customerId) {
    requireCustomerAccess(db, actor, customerId, { companyDirectory });
    return db.prepare(`SELECT * FROM projects WHERE customer_id = ? ORDER BY created_at DESC`).all(customerId).map(projectView);
  }
  if (actor.role === ROLES.VP) return [];
  const customers = db.prepare(`SELECT id FROM customers`).all().filter(row => canReadCustomer(db, actor, row.id)).map(row => row.id);
  if (!customers.length) return [];
  return db.prepare(`SELECT * FROM projects WHERE customer_id IN (${customers.map(() => "?").join(",")}) ORDER BY created_at DESC`).all(...customers).map(projectView);
}

export function createProject(db, actor, customerId, input) {
  requireCustomerWrite(db, actor, customerId);
  const name = String(input?.name || "").trim();
  const stage = input?.stage ?? "初期接洽";
  assert(name && name.length <= 200, 400, "PROJECT_NAME_REQUIRED", "项目名称不能为空且不超过 200 个字");
  assert(PROJECT_STAGES.includes(stage), 400, "PROJECT_STAGE_INVALID", "请选择有效的项目阶段");
  if (stage === "合同签订完成") assert(input.confirmedSigned === true, 400, "PROJECT_SIGNING_CONFIRMATION_REQUIRED", "请确认该项目已实际签约，内部审批通过不等于签约");
  const id = randomUUID();
  const timestamp = nowIso();
  db.transaction(() => {
    db.prepare(`INSERT INTO projects (id, customer_id, name, summary, stage, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, customerId, name, input.summary || null, stage, timestamp);
    if (stage === "合同签订完成") updateCustomer(db, actor, customerId, { relationshipStatus: "DEAL" });
    audit(db, { actorId: actor.id, action: "PROJECT_CREATED", entityType: "PROJECT", entityId: id, summary: { customerId, stage } });
  })();
  return projectView(db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id));
}

export function updateProject(db, actor, projectId, input = {}) {
  return db.transaction(() => {
    const current = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    assert(current, 404, "PROJECT_NOT_FOUND", "项目不存在或当前账号无权访问");
    requireCustomerWrite(db, actor, current.customer_id);
    if (Object.hasOwn(input, "expectedStage")) assert(input.expectedStage === current.stage, 409, "PROJECT_CHANGED", "项目阶段已变化，请刷新后重试");
    const name = String(input.name ?? current.name).trim();
    const stage = Object.hasOwn(input, "stage") ? input.stage : current.stage;
    const summary = Object.hasOwn(input, "summary") ? String(input.summary || "").trim() || null : current.summary;
    assert(name && name.length <= 200, 400, "PROJECT_NAME_REQUIRED", "项目名称不能为空且不超过 200 个字");
    assert(stage === null || PROJECT_STAGES.includes(stage), 400, "PROJECT_STAGE_INVALID", "请选择有效的项目阶段");
    if (stage === "合同签订完成" && stage !== current.stage) assert(input.confirmedSigned === true, 400, "PROJECT_SIGNING_CONFIRMATION_REQUIRED", "请确认该项目已实际签约，内部审批通过不等于签约");
    if (name === current.name && summary === current.summary && stage === current.stage) return projectView(current);
    db.prepare("UPDATE projects SET name = ?, summary = ?, stage = ? WHERE id = ?").run(name, summary, stage, projectId);
    db.prepare("UPDATE customers SET updated_at = ? WHERE id = ?").run(nowIso(), current.customer_id);
    if (stage === "合同签订完成" && stage !== current.stage) updateCustomer(db, actor, current.customer_id, { relationshipStatus: "DEAL" });
    audit(db, { actorId: actor.id, action: "PROJECT_UPDATED", entityType: "PROJECT", entityId: projectId,
      summary: { customerId: current.customer_id, before: { name: current.name, summary: current.summary, stage: current.stage }, after: { name, summary, stage } } });
    return projectView(db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId));
  })();
}

function followupSummary(row) {
  return {
    id: row.id,
    method: row.method,
    occurredOn: row.occurred_on,
    occurredAt: row.occurred_at,
    occurredPrecision: row.occurred_precision,
    content: row.content,
    nextAction: row.next_action,
    hasRevisions: Boolean(row.has_revisions),
    project: row.project_id ? { id: row.project_id, name: row.project_name } : null,
    followupScope: row.followup_scope || null,
    recordedBy: { id: row.recorded_by, displayName: row.recorder_name }
  };
}

function followupView(row) {
  return {
    ...followupSummary(row),
    customerId: row.customer_id,
    contact: row.contact_id ? { id: row.contact_id, name: row.contact_name } : null,
    historical: Boolean(row.is_historical),
    source: row.source_sha256 ? { sourceSha256: row.source_sha256, sheetName: row.sheet_name, cellReference: row.cell_reference, paragraphNumber: row.paragraph_number, rawDate: row.raw_date, rawMethod: row.raw_method, rawText: row.raw_text, batchId: row.import_job_id, operatedBy: row.operated_by, importedAt: row.imported_at } : null,
    participants: JSON.parse(row.participants_json || "[]"),
    customerFeedback: row.customer_feedback,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const FOLLOWUP_METHODS = ["PHONE", "WECHAT", "ONSITE", "ONLINE", "MEETING", "EMAIL", "OTHER"];
const CORE_FOLLOWUP_METHODS = ["ONSITE", "ONLINE"];
const FOLLOWUP_DATE_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
// New records have a calendar date. Older timestamps use the China business date for display and search.
const FOLLOWUP_DATE = "CASE WHEN f.occurred_precision = 'DAY' THEN f.occurred_at ELSE date(f.occurred_at, '+8 hours') END";
const FOLLOWUP_ORDER = "occurred_on DESC, f.created_at DESC, f.rowid DESC";
const FOLLOWUP_PAGE_SIZE = 30;
const FOLLOWUP_SELECT = `
  SELECT f.*, ${FOLLOWUP_DATE} AS occurred_on,
    EXISTS (SELECT 1 FROM followup_revisions r WHERE r.followup_id = f.id) AS has_revisions, p.name AS project_name, ct.name AS contact_name, u.display_name AS recorder_name,
    s.source_sha256, s.sheet_name, s.cell_reference, s.paragraph_number, s.raw_date, s.raw_method, s.raw_text, s.import_job_id, s.operated_by, s.imported_at
  FROM followups f
  LEFT JOIN projects p ON p.id = f.project_id
  LEFT JOIN contacts ct ON ct.id = f.contact_id
  JOIN users u ON u.id = f.recorded_by
  LEFT JOIN followup_import_origins s ON s.followup_id = f.id
`;

export function listFollowups(db, actor, customerId, { basic = false } = {}) {
  requireCustomerAccess(db, actor, customerId);
  return db.prepare(`${FOLLOWUP_SELECT} WHERE f.customer_id = ? ORDER BY ${FOLLOWUP_ORDER}`)
    .all(customerId).map(basic ? followupSummary : followupView);
}

export function summarizeFollowups(db, actor, query) {
  assert([ROLES.ADMIN, ROLES.MANAGER, ROLES.VP, ROLES.PRESALES].includes(actor.role), 403, "FOLLOWUP_SUMMARY_FORBIDDEN", "当前账号无权查看跟进汇总");
  const { from, to, customer = "", method = "", keyword = "", page: pageValue = "1" } = query;
  assert(validCalendarDay(from) && validCalendarDay(to), 400, "FOLLOWUP_FILTER_DATE_INVALID", "请填写有效的开始和结束日期");
  assert(from <= to, 400, "FOLLOWUP_FILTER_RANGE_INVALID", "开始日期不能晚于结束日期");
  assert([customer, keyword].every(value => typeof value === "string" && value.length <= 200), 400, "FOLLOWUP_FILTER_TEXT_INVALID", "客户名称和关键词最多各填写 200 个字");
  assert(method === "" || FOLLOWUP_METHODS.includes(method), 400, "FOLLOWUP_METHOD_INVALID", "请选择有效的沟通方式");
  const requestedPage = typeof pageValue === "string" && /^\d+$/.test(pageValue) ? Number(pageValue) : NaN;
  assert(Number.isSafeInteger(requestedPage) && requestedPage > 0, 400, "FOLLOWUP_PAGE_INVALID", "页码无效");

  // This read-only report has company scope for approvers; dossier and edit access remain unchanged.
  const scope = canReadAllCustomersAndQuotes(actor) ? { condition: "1 = 1", params: {} } : customerReadScope(actor);
  const conditions = [scope.condition, "customers.deleted_at IS NULL", `${FOLLOWUP_DATE} BETWEEN @from AND @to`];
  const params = { ...scope.params, from, to };
  if (customer.trim()) {
    conditions.push("(instr(lower(customers.full_name), lower(@customer)) > 0 OR instr(lower(customers.short_name), lower(@customer)) > 0)");
    params.customer = customer.trim();
  }
  if (method) {
    conditions.push("f.method = @method");
    params.method = method;
  }
  if (keyword.trim()) {
    conditions.push("instr(lower(f.content), lower(@keyword)) > 0");
    params.keyword = keyword.trim();
  }
  const selection = `
    FROM followups f
    JOIN customers ON customers.id = f.customer_id
    JOIN users AS recorder ON recorder.id = f.recorded_by
    LEFT JOIN projects p ON p.id = f.project_id
    WHERE ${conditions.join(" AND ")}
  `;
  return db.transaction(() => {
    const counts = db.prepare(`SELECT COUNT(*) AS recordCount, COUNT(DISTINCT f.customer_id) AS customerCount ${selection}`).get(params);
    const totalPages = Math.max(1, Math.ceil(counts.recordCount / FOLLOWUP_PAGE_SIZE));
    const page = Math.min(requestedPage, totalPages);
    const rows = db.prepare(`
      SELECT f.id, ${FOLLOWUP_DATE} AS occurred_on, f.method, f.content, f.customer_id, f.project_id, f.followup_scope, p.name AS project_name, customers.full_name, recorder.display_name
      ${selection} ORDER BY ${FOLLOWUP_ORDER} LIMIT @limit OFFSET @offset
    `).all({ ...params, limit: FOLLOWUP_PAGE_SIZE, offset: (page - 1) * FOLLOWUP_PAGE_SIZE });
    return {
      items: rows.map(row => ({
        id: row.id, occurredOn: row.occurred_on, method: row.method, content: row.content,
        customer: { id: row.customer_id, name: row.full_name },
        project: row.project_id ? { id: row.project_id, name: row.project_name } : null,
        followupScope: row.followup_scope || null,
        recordedBy: { displayName: row.display_name }
      })),
      ...counts,
      page,
      totalPages
    };
  })();
}

function validateLinks(db, customerId, input) {
  if (input.projectId) assert(db.prepare(`SELECT 1 FROM projects WHERE id = ? AND customer_id = ?`).get(input.projectId, customerId), 400, "FOLLOWUP_PROJECT_INVALID", "跟进项目与客户不匹配");
  if (input.contactId) assert(db.prepare(`SELECT 1 FROM contacts WHERE id = ? AND customer_id = ?`).get(input.contactId, customerId), 400, "FOLLOWUP_CONTACT_INVALID", "跟进联系人与客户不匹配");
}

function validateFollowupScope(scope, projectId) {
  assert(scope === null || scope === undefined || scope === "PROJECT" || scope === "CUSTOMER", 400, "FOLLOWUP_SCOPE_INVALID", "请选择具体项目或客户整体沟通");
  if (scope === "PROJECT") assert(typeof projectId === "string" && projectId.trim(), 400, "FOLLOWUP_PROJECT_REQUIRED", "请选择具体项目");
  if (scope === "CUSTOMER") assert(!projectId, 400, "FOLLOWUP_SCOPE_INVALID", "客户整体沟通不能同时关联项目");
}

function requireActiveFollowupProject(db, customerId, projectId) {
  assert(db.prepare("SELECT 1 FROM projects WHERE id = ? AND customer_id = ? AND is_active = 1").get(projectId, customerId), 400, "FOLLOWUP_PROJECT_INVALID", "跟进项目与客户不匹配或已停用");
}

export function createFollowup(db, actor, customerId, input, { basic = false } = {}) {
  const customer = requireCustomerWrite(db, actor, customerId);
  const { method, occurredAt, content } = input || {};
  const methods = basic ? CORE_FOLLOWUP_METHODS : FOLLOWUP_METHODS;
  assert(methods.includes(method), 400, "FOLLOWUP_METHOD_INVALID", basic ? "请选择现场拜访或线上沟通" : "跟进方式无效");
  const dayPrecision = typeof occurredAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(occurredAt);
  const timestamp = typeof occurredAt === "string" ? Date.parse(occurredAt) : NaN;
  const validTime = dayPrecision ? validCalendarDay(occurredAt)
    : Number.isFinite(timestamp) && (!basic || (FOLLOWUP_DATE_TIME.test(occurredAt) && validCalendarDay(occurredAt.slice(0, 10))));
  assert(validTime, 400, "FOLLOWUP_TIME_INVALID", "请填写有效的沟通日期");
  const storedDate = dayPrecision ? occurredAt : new Date(timestamp).toISOString();
  assert(typeof content === "string" && content.trim(), 400, "FOLLOWUP_CONTENT_REQUIRED", "请填写沟通要点");
  const activity = basic ? (input?.followupScope == null ? {} : { followupScope: input.followupScope, projectId: input.projectId }) : input;
  const followupScope = activity.followupScope ?? null;
  validateFollowupScope(followupScope, activity.projectId);
  const nextAction = typeof activity.nextAction === "string" ? activity.nextAction.trim() : "";
  assert(basic || nextAction, 400, "FOLLOWUP_NEXT_ACTION_REQUIRED", "下一步行动不能为空");
  const id = randomUUID();
  const createdAt = nowIso();
  let reminder = null;
  db.transaction(() => {
    validateLinks(db, customerId, activity);
    if (followupScope === "PROJECT") requireActiveFollowupProject(db, customerId, activity.projectId);
    db.prepare(`
      INSERT INTO followups (id, customer_id, project_id, followup_scope, contact_id, method, occurred_at, occurred_precision, participants_json, content, customer_feedback, next_action, recorded_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, customerId, activity.projectId || null, followupScope, activity.contactId || null, method, storedDate, dayPrecision ? "DAY" : "DATETIME",
      JSON.stringify(activity.participants || []), content.trim(), activity.customerFeedback || null, nextAction, actor.id, createdAt, createdAt);
    audit(db, { actorId: actor.id, action: "FOLLOWUP_CREATED", entityType: "FOLLOWUP", entityId: id, summary: { customerId, method, ...(followupScope ? { followupScope, projectId: activity.projectId || null } : {}) } });
    if (activity.nextReminder) {
      reminder = createReminder(db, actor, {
        customerId,
        relatedType: "FOLLOWUP",
        relatedId: id,
        title: activity.nextReminder.title || nextAction,
        remindAt: activity.nextReminder.remindAt,
        priority: activity.nextReminder.priority || "MEDIUM",
        assigneeId: customer.owner_id,
        notes: activity.nextReminder.notes || null
      });
    }
  })();
  const row = db.prepare(`${FOLLOWUP_SELECT} WHERE f.id = ?`).get(id);
  return { followup: basic ? followupSummary(row) : followupView(row), reminder };
}

// 仅由历史导入服务在来源唯一约束事务内调用；普通新增 API 不开放此入口。
export function createHistoricalFollowup(db, actor, customerId, entry) {
  requireCustomerWrite(db, actor, customerId);
  assert(validCalendarDay(entry.occurredOn), 400, "FOLLOWUP_DAY_INVALID", "历史跟进必须有合法年月日，不补充拜访时刻");
  assert(entry.rawText?.trim(), 400, "FOLLOWUP_CONTENT_REQUIRED", "历史全文不能为空");
  const id = randomUUID();
  const timestamp = nowIso();
  db.prepare(`INSERT INTO followups (id, customer_id, method, occurred_at, occurred_precision, is_historical, content, next_action, recorded_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'DAY', 1, ?, '', ?, ?, ?)`)
    .run(id, customerId, entry.method, entry.occurredOn, entry.rawText, actor.id, timestamp, timestamp);
  return id;
}

function getFollowupForCustomer(db, actor, followupId, customerId) {
  const row = db.prepare(FOLLOWUP_SELECT + " WHERE f.id = ?").get(followupId);
  assert(row && (customerId === undefined || row.customer_id === customerId), 404, "FOLLOWUP_NOT_FOUND", "跟进记录不存在或当前账号无权访问");
  requireCustomerAccess(db, actor, row.customer_id);
  return row;
}

function validateFollowupEdit(input, allowed) {
  assert(input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).every(key => allowed.includes(key)),
    400, "FOLLOWUP_FIELDS_LOCKED", "此操作不能修改客户、关联项目或其他已锁定字段");
}

function recordFollowupRevision(db, actor, current, reason, changedAt, changes) {
  // Store the existing business columns, not joined source data.
  const before = db.prepare("SELECT * FROM followups WHERE id = ?").get(current.id);
  db.prepare("INSERT INTO followup_revisions (id, followup_id, before_json, changed_by, reason, changed_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), current.id, JSON.stringify(before), actor.id, reason, changedAt);
  audit(db, { actorId: actor.id, action: "FOLLOWUP_UPDATED", entityType: "FOLLOWUP", entityId: current.id,
    summary: { customerId: current.customer_id, ...changes } });
}

export function updateFollowup(db, actor, followupId, input, { customerId, basic = false } = {}) {
  return db.transaction(() => {
    const current = getFollowupForCustomer(db, actor, followupId, customerId);
    requireCustomerWrite(db, actor, current.customer_id);
    assert(actor.id === current.recorded_by, 403, "FOLLOWUP_EDIT_FORBIDDEN", "只有录入人可以编辑自己的沟通记录");
    validateFollowupEdit(input, ["method", "content", "changeReason"]);
    const method = input.method === undefined ? current.method : input.method;
    const text = input.content === undefined ? current.content : input.content;
    assert(method === current.method || (basic ? CORE_FOLLOWUP_METHODS : FOLLOWUP_METHODS).includes(method), 400, "FOLLOWUP_METHOD_INVALID", basic ? "请选择现场拜访或线上沟通" : "跟进方式无效");
    assert(typeof text === "string" && text.trim(), 400, "FOLLOWUP_CONTENT_REQUIRED", "请填写沟通要点");
    const content = input.content === undefined || text === current.content ? current.content : text.trim();
    if (method !== current.method || content !== current.content) {
      const timestamp = nowIso();
      const reason = typeof input.changeReason === "string" ? input.changeReason.trim() : "";
      const fields = [method !== current.method ? "method" : null, content !== current.content ? "content" : null].filter(Boolean);
      recordFollowupRevision(db, actor, current, reason || "编辑沟通方式或要点", timestamp, { fields });
      db.prepare("UPDATE followups SET method = ?, content = ?, updated_at = ? WHERE id = ?").run(method, content, timestamp, followupId);
    }
    const row = getFollowupForCustomer(db, actor, followupId, customerId);
    return (basic ? followupSummary : followupView)(row);
  })();
}

export function correctFollowupDate(db, actor, customerId, followupId, input) {
  assert(actor.role === ROLES.ADMIN, 403, "FOLLOWUP_DATE_FORBIDDEN", "只有管理员可以更正沟通日期");
  return db.transaction(() => {
    const current = getFollowupForCustomer(db, actor, followupId, customerId);
    validateFollowupEdit(input, ["occurredOn", "changeReason"]);
    const { occurredOn, changeReason } = input;
    assert(typeof changeReason === "string" && changeReason.trim() && changeReason.trim().length <= 500, 400, "FOLLOWUP_CHANGE_REASON_REQUIRED", "请填写更正原因（最多 500 字）");
    assert(typeof occurredOn === "string" && validCalendarDay(occurredOn), 400, "FOLLOWUP_TIME_INVALID", "请选择有效的沟通日期");
    assert(occurredOn !== current.occurred_on, 400, "FOLLOWUP_DATE_UNCHANGED", "更正日期不能与原日期相同");
    // A legacy timestamp keeps its time of day when the China calendar date is corrected.
    const offset = Date.parse(occurredOn) - Date.parse(current.occurred_on);
    const occurredAt = current.occurred_precision === "DAY" ? occurredOn : new Date(Date.parse(current.occurred_at) + offset).toISOString();
    const timestamp = nowIso();
    recordFollowupRevision(db, actor, current, changeReason.trim(), timestamp,
      { fields: ["occurredOn"], reason: changeReason.trim(), oldDate: current.occurred_on, newDate: occurredOn });
    db.prepare("UPDATE followups SET occurred_at = ?, updated_at = ? WHERE id = ?").run(occurredAt, timestamp, followupId);
    return followupSummary(getFollowupForCustomer(db, actor, followupId, customerId));
  })();
}

export function listFollowupRevisions(db, actor, customerId, followupId) {
  const current = getFollowupForCustomer(db, actor, followupId, customerId);
  const entries = db.prepare(`
    SELECT r.id, r.before_json, r.changed_at, r.reason, u.id AS operator_id, u.display_name
    FROM followup_revisions r JOIN users u ON u.id = r.changed_by
    WHERE r.followup_id = ? ORDER BY r.rowid DESC
  `).all(followupId);
  const chinaDay = row => row.occurred_precision === "DAY" || /^\d{4}-\d{2}-\d{2}$/.test(row.occurred_at)
    ? row.occurred_at : new Date(Date.parse(row.occurred_at) + 8 * 3_600_000).toISOString().slice(0, 10);
  let after = current;
  return entries.map(entry => {
    const before = JSON.parse(entry.before_json);
    const fields = [["occurredOn", chinaDay(before), chinaDay(after)], ["method", before.method, after.method], ["content", before.content, after.content]];
    const changes = fields.filter(([, old, next]) => old !== next).map(([field, old, next]) => ({ field, before: old, after: next }));
    after = before;
    return { id: entry.id, changedAt: entry.changed_at, changedBy: { id: entry.operator_id, displayName: entry.display_name }, reason: entry.reason, changes };
  });
}

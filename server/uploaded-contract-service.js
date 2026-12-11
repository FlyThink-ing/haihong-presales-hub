import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validateAttachmentFormat } from "./attachment-format.js";
import { audit } from "./audit.js";
import { requireContractLegacyOperator } from "./contract-legacy-operator-service.js";
import { nowIso } from "./database.js";
import { AppError, assert, ROLES } from "./domain.js";
import { removeManagedFile, resolveManagedPath, safeDownloadName, storeManagedBuffer } from "./file-service.js";
import { canApproveCustomerQuote, canReadAllCustomersAndQuotes } from "./permissions.js";
import { findCurrentQuoteManager } from "./quote-handoff-service.js";
import { sha256 } from "./security.js";

const WORKFLOW = Object.freeze(["MANAGER", "GENERAL_MANAGER", "VP"]);

function readVersion(db, versionId) {
  const row = db.prepare(`
    SELECT v.*, c.customer_id, c.current_version_id, c.project_id AS contract_project_id, customer.full_name AS customer_name,
      customer.owner_id, creator.display_name AS creator_name, submitter.display_name AS submitter_name
    FROM uploaded_contract_versions v
    JOIN uploaded_contracts c ON c.id = v.contract_id
    JOIN customers customer ON customer.id = c.customer_id
    JOIN users creator ON creator.id = v.created_by
    LEFT JOIN users submitter ON submitter.id = v.submitted_by
    WHERE v.id = ? AND customer.deleted_at IS NULL
  `).get(versionId);
  if (!row) throw new AppError(404, "UPLOADED_CONTRACT_NOT_FOUND", "合同不存在或当前账号无权访问");
  return row;
}

function requireRead(actor, row) {
  if (!canReadAllCustomersAndQuotes(actor) && !(actor.role === ROLES.PRESALES && row.owner_id === actor.id)) {
    throw new AppError(404, "UPLOADED_CONTRACT_NOT_FOUND", "合同不存在或当前账号无权访问");
  }
}

function requireWrite(db, actor, customerId) {
  const customer = db.prepare(`SELECT id, full_name, owner_id FROM customers WHERE id = ? AND deleted_at IS NULL`).get(customerId);
  assert(customer && (actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && customer.owner_id === actor.id)), 403, "UPLOADED_CONTRACT_WRITE_FORBIDDEN", "仅客户当前负责人或管理员可以上传和发送合同");
  return customer;
}

function requireProject(db, customerId, projectId) {
  assert(typeof projectId === "string" && projectId.trim(), 400, "UPLOADED_CONTRACT_PROJECT_REQUIRED", "请选择合同所属项目");
  const project = db.prepare("SELECT id, name FROM projects WHERE id = ? AND customer_id = ? AND is_active = 1").get(projectId, customerId);
  assert(project, 400, "UPLOADED_CONTRACT_PROJECT_INVALID", "项目与客户不匹配或已停用");
  return project;
}

function cleanNote(input) {
  assert(input == null || typeof input === "string", 400, "UPLOADED_CONTRACT_NOTE_INVALID", "备注必须是文字");
  const note = (input || "").trim();
  assert(note.length <= 2000, 400, "UPLOADED_CONTRACT_NOTE_INVALID", "备注不能超过 2000 字");
  return note;
}

async function checkedFormat(file) {
  const extension = path.extname(String(file?.originalname || "")).toLowerCase();
  assert([".pdf", ".docx"].includes(extension), 415, "UPLOADED_CONTRACT_FORMAT_INVALID", "合同文件仅支持 PDF 或 DOCX");
  return validateAttachmentFormat(file);
}

function checkedSnapshot(row) {
  assert(row.snapshot_json && sha256(row.snapshot_json) === row.snapshot_hash, 409, "UPLOADED_CONTRACT_SNAPSHOT_INVALID", "合同送审快照异常，请联系管理员");
  let snapshot;
  try { snapshot = JSON.parse(row.snapshot_json); } catch { throw new AppError(409, "UPLOADED_CONTRACT_SNAPSHOT_INVALID", "合同送审快照异常，请联系管理员"); }
  assert(snapshot?.versionId === row.id && snapshot.customerId === row.customer_id
    && snapshot.file?.sha256 === row.sha256 && snapshot.file?.sizeBytes === row.size_bytes
    && snapshot.file?.storageKey === row.storage_key && snapshot.file?.originalName === row.original_name
    && snapshot.file?.mimeType === row.mime_type && snapshot.note === row.note
    && (!snapshot.legacyQuoteReference || (!snapshot.quoteReference && snapshot.legacyQuoteReference.customerId === row.customer_id))
    && (!snapshot.project || snapshot.project.id === (snapshot.legacyQuoteReference || snapshot.quoteReference)?.projectId)
    && (!snapshot.legacyQuoteReference || snapshot.project?.id === snapshot.legacyQuoteReference.projectId)
    && JSON.stringify(snapshot.workflow) === JSON.stringify(WORKFLOW), 409, "UPLOADED_CONTRACT_SNAPSHOT_INVALID", "合同送审内容与快照不一致，请联系管理员");
  return snapshot;
}

function checkedFile(config, row) {
  const absolutePath = resolveManagedPath(config, row.storage_key);
  assert(fs.existsSync(absolutePath), 409, "UPLOADED_CONTRACT_FILE_MISSING", "合同文件缺失，请联系管理员");
  const buffer = fs.readFileSync(absolutePath);
  assert(buffer.length === row.size_bytes && sha256(buffer) === row.sha256, 409, "UPLOADED_CONTRACT_FILE_CHANGED", "合同文件与保存时不一致，请联系管理员");
  return { buffer, mimeType: row.mime_type, downloadName: row.original_name };
}

function approvalsByVersion(db, contractId) {
  const rows = db.prepare(`
    SELECT a.version_id, a.stage, a.decision, a.comment, a.created_at, u.id AS approver_id, u.display_name AS approver_name
    FROM uploaded_contract_approvals a JOIN users u ON u.id = a.approver_id
    JOIN uploaded_contract_versions v ON v.id = a.version_id
    WHERE v.contract_id = ? ORDER BY a.created_at, a.rowid
  `).all(contractId);
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.version_id)) grouped.set(row.version_id, []);
    grouped.get(row.version_id).push({ stage: row.stage, decision: row.decision, comment: row.comment,
      createdAt: row.created_at, approver: { id: row.approver_id, displayName: row.approver_name } });
  }
  return grouped;
}

export function getUploadedContract(db, actor, versionId) {
  const row = readVersion(db, versionId);
  requireRead(actor, row);
  const snapshot = row.status === "DRAFT" ? null : checkedSnapshot(row);
  const snapshotProject = snapshot?.quoteReference?.versionId ? db.prepare(`
    SELECT p.id, p.name FROM quote_versions v JOIN quotes q ON q.id = v.quote_id
    JOIN projects p ON p.id = COALESCE(json_extract(v.snapshot_json, '$.project.id'), q.project_id)
    WHERE v.id = ? AND q.customer_id = ?
  `).get(snapshot.quoteReference.versionId, row.customer_id) : null;
  const project = (snapshot?.legacyQuoteReference ? snapshot.project : snapshotProject) || (row.contract_project_id ? db.prepare("SELECT id, name FROM projects WHERE id = ? AND customer_id = ?").get(row.contract_project_id, row.customer_id) : null);
  const isCurrent = row.current_version_id === row.id;
  const canEdit = isCurrent && row.status !== "PENDING"
    && (actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && actor.id === row.owner_id));
  const pendingManager = row.status === "PENDING" && row.approval_stage === "MANAGER" ? findCurrentQuoteManager(db, row.customer_id) : null;
  const canApprove = isCurrent && row.status === "PENDING" && Boolean(row.approval_stage)
    && canApproveCustomerQuote(db, actor, row.customer_id, row.approval_stage)
    && (row.approval_stage !== "MANAGER" || Boolean(pendingManager));
  const approvals = approvalsByVersion(db, row.contract_id);
  const history = db.prepare(`SELECT id, revision, status, original_name, created_at, submitted_at, (SELECT display_name FROM users WHERE id = uploaded_contract_versions.submitted_by) AS submitter_name FROM uploaded_contract_versions WHERE contract_id = ? ORDER BY revision DESC`).all(row.contract_id)
    .map(item => ({ id: item.id, revision: item.revision, status: item.status, originalName: item.original_name, createdAt: item.created_at, submittedAt: item.submitted_at, submittedBy: item.submitted_at && item.submitter_name ? { displayName: item.submitter_name } : null, approvals: approvals.get(item.id) || [] }));
  return {
    id: row.id, contractId: row.contract_id, revision: row.revision, versionLabel: `V${row.revision}.0`,
    status: row.status, currentApprovalStage: row.approval_stage, isCurrent, canEdit, canApprove,
    customer: { id: row.customer_id, name: snapshot?.customerName || row.customer_name },
    project: project || null,
    projectSupplemented: Boolean(snapshot && project && !snapshotProject && !snapshot.project),
    note: row.note, file: { originalName: row.original_name, mimeType: row.mime_type, sizeBytes: row.size_bytes, sha256: row.sha256 },
    createdBy: { id: row.created_by, displayName: row.creator_name }, createdAt: row.created_at,
    submittedAt: row.submitted_at, submittedBy: row.submitted_by ? { id: row.submitted_by, displayName: row.submitter_name } : null,
    approvals: approvals.get(row.id) || [], history, pendingManager, quoteReference: snapshot?.quoteReference || null,
    legacyQuoteReference: snapshot?.legacyQuoteReference || null, legacyQuoteDraft: legacyDraftStatus(db, row, canEdit)
  };
}

export function listUploadedContracts(db, actor, customerId = null) {
  const rows = db.prepare(`
    SELECT v.id FROM uploaded_contracts c
    JOIN uploaded_contract_versions v ON v.id = c.current_version_id
    JOIN customers customer ON customer.id = c.customer_id
    WHERE customer.deleted_at IS NULL AND (@customerId IS NULL OR c.customer_id = @customerId)
      AND (@allCustomers = 1 OR customer.owner_id = @actorId)
    ORDER BY c.updated_at DESC, c.id
  `).all({ customerId: customerId || null, allCustomers: canReadAllCustomersAndQuotes(actor) ? 1 : 0, actorId: actor.id });
  return rows.map(row => getUploadedContract(db, actor, row.id));
}

export async function uploadContractVersion(db, config, actor, input, file, previousVersionId = null) {
  const previous = previousVersionId ? readVersion(db, previousVersionId) : null;
  if (previous) {
    requireRead(actor, previous);
    assert(previous.id === previous.current_version_id && previous.status !== "PENDING", 409, "UPLOADED_CONTRACT_VERSION_LOCKED", "当前合同版本正在审批或已过期，不能替换");
  }
  const customerId = previous?.customer_id || String(input.customerId || "");
  requireWrite(db, actor, customerId);
  const previousProject = previous ? getUploadedContract(db, actor, previousVersionId).project : null;
  const project = requireProject(db, customerId, String(input.projectId || previousProject?.id || previous?.contract_project_id || ""));
  assert(!previousProject || previousProject.id === project.id, 409, "UPLOADED_CONTRACT_PROJECT_LOCKED", "合同新版本须沿用原所属项目");
  const note = cleanNote(input.note);
  const format = await checkedFormat(file);
  requireWrite(db, actor, customerId);
  const stored = storeManagedBuffer(config, { directory: "uploaded-contracts", extension: format.extension, buffer: file.buffer });
  const versionId = randomUUID();
  const contractId = previous?.contract_id || randomUUID();
  const timestamp = nowIso();
  try {
    db.transaction(() => {
      requireWrite(db, actor, customerId);
      requireProject(db, customerId, project.id);
      if (previous) {
        const current = readVersion(db, previousVersionId);
        assert(current.id === current.current_version_id && current.status !== "PENDING", 409, "UPLOADED_CONTRACT_VERSION_LOCKED", "当前合同版本正在审批或已过期，不能替换");
        const currentProject = getUploadedContract(db, actor, previousVersionId).project;
        assert(!currentProject || currentProject.id === project.id, 409, "UPLOADED_CONTRACT_PROJECT_LOCKED", "合同新版本须沿用原所属项目");
        db.prepare("UPDATE uploaded_contracts SET project_id = COALESCE(project_id, ?) WHERE id = ?").run(project.id, contractId);
      } else {
        db.prepare(`INSERT INTO uploaded_contracts (id, customer_id, project_id, current_version_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(contractId, customerId, project.id, versionId, actor.id, timestamp, timestamp);
      }
      db.prepare(`INSERT INTO uploaded_contract_versions (id, contract_id, revision, status, note, original_name, storage_key, mime_type, size_bytes, sha256, created_by, created_at)
        VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(versionId, contractId, previous ? previous.revision + 1 : 1, note, safeDownloadName(file.originalname, `合同${format.extension}`), stored.storageKey, format.mimeType, stored.sizeBytes, stored.sha256, actor.id, timestamp);
      if (previous) db.prepare(`UPDATE uploaded_contracts SET current_version_id = ?, updated_at = ? WHERE id = ?`).run(versionId, timestamp, contractId);
      audit(db, { actorId: actor.id, action: "UPLOADED_CONTRACT_VERSION_CREATED", entityType: "UPLOADED_CONTRACT", entityId: contractId,
        summary: { versionId, revision: previous ? previous.revision + 1 : 1, previousVersionId: previous?.id || null, sha256: stored.sha256 } });
    })();
  } catch (error) {
    removeManagedFile(config, stored.storageKey);
    throw error;
  }
  return getUploadedContract(db, actor, versionId);
}

export function setUploadedContractProject(db, actor, versionId, input = {}) {
  return db.transaction(() => {
    const row = readVersion(db, versionId);
    requireRead(actor, row);
    requireWrite(db, actor, row.customer_id);
    assert(row.id === row.current_version_id, 409, "UPLOADED_CONTRACT_NOT_CURRENT", "请重新打开当前合同版本");
    const project = requireProject(db, row.customer_id, input.projectId);
    const previous = getUploadedContract(db, actor, versionId).project;
    if (previous?.id === project.id) return getUploadedContract(db, actor, versionId);
    assert(row.status === "DRAFT" || !previous, 409, "UPLOADED_CONTRACT_PROJECT_LOCKED", "已送审合同不能修改已确定的所属项目");
    const sent = db.prepare("SELECT id FROM uploaded_contract_versions WHERE contract_id = ? AND snapshot_json IS NOT NULL ORDER BY revision DESC LIMIT 1").get(row.contract_id);
    assert(!sent || !previous, 409, "UPLOADED_CONTRACT_PROJECT_LOCKED", "已送审合同须沿用原所属项目");
    const sentProject = sent ? getUploadedContract(db, actor, sent.id).project : null;
    assert(!sentProject || sentProject.id === project.id, 409, "UPLOADED_CONTRACT_PROJECT_LOCKED", "合同新版本须沿用最近一次送审的所属项目");
    db.prepare("UPDATE uploaded_contracts SET project_id = ?, updated_at = ? WHERE id = ?").run(project.id, nowIso(), row.contract_id);
    db.prepare("UPDATE contract_legacy_quote_requests SET invalidated_at = ? WHERE version_id = ? AND invalidated_at IS NULL").run(nowIso(), row.id);
    audit(db, { actorId: actor.id, action: "UPLOADED_CONTRACT_PROJECT_SET", entityType: "UPLOADED_CONTRACT", entityId: row.contract_id,
      summary: { versionId, previousProjectId: previous?.id || null, projectId: project.id } });
    return getUploadedContract(db, actor, versionId);
  }).immediate();
}

function approvedQuoteReferences(db, customerId) {
  return db.prepare(`SELECT v.id AS versionId, q.quote_number AS quoteNumber, v.revision,
      v.final_discount_cents AS amountCents, p.id AS projectId, p.name AS projectName,
      max(a.created_at) AS approvedAt, v.id <> approved.id AS priceAdjusted,
      CASE WHEN v.id <> approved.id THEN v.created_at ELSE max(a.created_at) END AS effectiveAt
    FROM quotes q JOIN quote_versions v ON v.quote_id = q.id
    JOIN projects p ON p.id = COALESCE(json_extract(v.snapshot_json, '$.project.id'), q.project_id)
    JOIN quote_versions approved ON approved.id = COALESCE(
      json_extract(v.snapshot_json, '$.priceAdjustment.approvedVersionId'), json_extract(v.snapshot_json, '$.commercialDiscount.approvedVersionId'), v.id)
      AND approved.quote_id = q.id AND approved.status = 'APPROVED'
    JOIN quote_approvals a ON a.quote_version_id = approved.id AND a.stage = 'VP' AND a.decision = 'APPROVED'
    WHERE q.customer_id = ? AND q.deleted_at IS NULL AND v.status = 'APPROVED'
    GROUP BY v.id ORDER BY effectiveAt DESC, v.revision DESC`).all(customerId)
    .map(quote => ({ ...quote, priceAdjusted: Boolean(quote.priceAdjusted), versionLabel: `V${quote.revision}.0` }));
}

const CONTRACT_LEGACY_ACCESS_TTL_MS = 24 * 60 * 60 * 1000;

function legacyAccess(db, customerId, now = Date.now()) {
  const row = db.prepare("SELECT * FROM contract_legacy_quote_access WHERE customer_id = ?").get(customerId);
  if (!row) return null;
  const expires = Date.parse(row.changed_at) + CONTRACT_LEGACY_ACCESS_TTL_MS;
  const expired = Boolean(row.enabled && (!Number.isFinite(expires) || now >= expires));
  return { ...row, enabled: Boolean(row.enabled && !expired), expired,
    expiresAt: row.enabled && Number.isFinite(expires) ? new Date(expires).toISOString() : null };
}

function suppliedLegacyText(value, label, max) {
  assert(typeof value === "string" && value.trim().length && value.trim().length <= max,
    400, "CONTRACT_LEGACY_TEXT_REQUIRED", label + "必填，且不能超过 " + max + " 字");
  return value.trim();
}

export function getContractLegacyAccess(db, actor, customerId, now = Date.now()) {
  const customer = requireContractLegacyOperator(db, actor, customerId);
  const access = legacyAccess(db, customerId, now);
  return { customerId, customerName: customer.full_name, enabled: Boolean(access?.enabled), reason: access?.reason || "", changedAt: access?.changed_at || null, expiresAt: access?.expiresAt || null, expired: Boolean(access?.expired) };
}

export function setContractLegacyAccess(db, actor, customerId, input) {
  assert(typeof input.enabled === "boolean", 400, "CONTRACT_LEGACY_ACCESS_INVALID", "请选择是否允许申请历史报价");
  const reason = input.reason == null || input.reason === "" ? "" : suppliedLegacyText(input.reason, "设置原因", 1000);
  return db.transaction(() => {
    requireContractLegacyOperator(db, actor, customerId);
    const existing = legacyAccess(db, customerId);
    // Only real transitions restart the clock and invalidate pending evidence.
    if (Boolean(existing?.enabled) === input.enabled) return getContractLegacyAccess(db, actor, customerId);
    const token = randomUUID();
    db.prepare("INSERT INTO contract_legacy_quote_access (customer_id, enabled, grant_token, reason, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(customer_id) DO UPDATE SET enabled=excluded.enabled, grant_token=excluded.grant_token, reason=excluded.reason, changed_by=excluded.changed_by, changed_at=excluded.changed_at")
      .run(customerId, Number(input.enabled), token, reason, actor.id, nowIso());
    audit(db, { actorId: actor.id, action: "CONTRACT_LEGACY_QUOTE_ACCESS_CHANGED", entityType: "CUSTOMER", entityId: customerId, summary: { enabled: input.enabled, reason } });
    return getContractLegacyAccess(db, actor, customerId);
  }).immediate();
}

function latestLegacyRequest(db, versionId) {
  return db.prepare("SELECT r.*, u.display_name AS decided_name FROM contract_legacy_quote_requests r LEFT JOIN users u ON u.id = r.decided_by WHERE r.version_id = ? ORDER BY r.rowid DESC LIMIT 1").get(versionId);
}

function legacyMatches(row, request, access) {
  return Boolean(access?.enabled && request && !request.invalidated_at && request.grant_token === access.grant_token
    && request.version_id === row.id && request.customer_id === row.customer_id && request.project_id === row.contract_project_id
    && request.contract_sha256 === row.sha256);
}

function legacyReference(request) {
  return {
    requestId: request.id, customerId: request.customer_id, projectId: request.project_id,
    quotedOn: request.quoted_on, amountCents: request.amount_cents, scopeNote: request.scope_note,
    originalName: request.original_name, sha256: request.sha256,
    decisionNote: request.decision_note, decidedAt: request.decided_at, decidedBy: request.decided_by,
    decidedByName: request.decided_name, requestedAt: request.requested_at
  };
}

function legacyDraftStatus(db, row, canEdit) {
  if (row.status !== "DRAFT") return null;
  const access = legacyAccess(db, row.customer_id);
  const request = access || canEdit ? latestLegacyRequest(db, row.id) : null;
  if (!access && !request) return null;
  const valid = legacyMatches(row, request, access);
  const canUse = row.current_version_id === row.id && Boolean(row.contract_project_id && access?.enabled);
  return {
    enabled: Boolean(access?.enabled),
    request: request ? { ...legacyReference(request), status: !valid ? "STALE" : request.decision === "REJECTED" ? "REJECTED" : "READY" } : null,
    canRequest: canEdit && canUse,
    canSubmit: canEdit && canUse && valid && request.decision !== "REJECTED"
  };
}

function requireLegacyDraft(db, actor, versionId) {
  const row = readVersion(db, versionId);
  requireWrite(db, actor, row.customer_id);
  assert(row.id === row.current_version_id && row.status === "DRAFT", 409, "UPLOADED_CONTRACT_NOT_DRAFT", "只能为当前合同草稿申请或确认历史报价");
  requireProject(db, row.customer_id, row.contract_project_id);
  const access = legacyAccess(db, row.customer_id);
  assert(access?.enabled, 403, "CONTRACT_LEGACY_ACCESS_DISABLED", "此客户的历史报价资格未开通或已到期，必须关联生效报价");
  assert(!approvedQuoteReferences(db, row.customer_id).some(quote => quote.projectId === row.contract_project_id),
    409, "CONTRACT_LEGACY_STANDARD_AVAILABLE", "该项目已有生效报价，请走正常关联流程");
  return { row, access };
}

export async function requestUploadedContractLegacyQuote(db, config, actor, versionId, input, file) {
  const initial = requireLegacyDraft(db, actor, versionId);
  assert(input.priorQuoteSent === true || input.priorQuoteSent === "true", 400, "CONTRACT_LEGACY_PRIOR_QUOTE_REQUIRED", "请确认是同一项目已审批并已发给客户的历史报价");
  const quotedOn = String(input.quotedOn || "");
  const date = new Date(quotedOn + "T00:00:00Z");
  const localToday = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  assert(/^\d{4}-\d{2}-\d{2}$/.test(quotedOn) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === quotedOn && quotedOn <= localToday,
    400, "CONTRACT_LEGACY_DATE_INVALID", "请输入真实的历史报价日期");
  const rawAmount = String(input.amountCents || "");
  const amount = Number(rawAmount);
  assert(/^\d{1,13}$/.test(rawAmount) && Number.isSafeInteger(amount) && amount > 0,
    400, "CONTRACT_LEGACY_AMOUNT_INVALID", "请填写本份合同的含税金额");
  const scopeNote = suppliedLegacyText(input.scopeNote, "历史报价与本合同的范围说明", 2000);
  const extension = path.extname(String(file?.originalname || "")).toLowerCase();
  assert([".pdf", ".docx", ".png", ".jpg", ".jpeg"].includes(extension), 415, "CONTRACT_LEGACY_PROOF_FORMAT", "历史报价凭据仅支持 PDF、DOCX、PNG 或 JPG");
  const format = await validateAttachmentFormat(file);
  const stored = storeManagedBuffer(config, { directory: "contract-legacy-quotes", extension: format.extension, buffer: file.buffer });
  try {
    db.transaction(() => {
      const { row, access } = requireLegacyDraft(db, actor, versionId);
      assert(row.contract_project_id === initial.row.contract_project_id && row.sha256 === initial.row.sha256
        && access.grant_token === initial.access.grant_token, 409, "CONTRACT_LEGACY_DRAFT_CHANGED", "合同项目或申请资格已变化，请重新打开合同");
      const id = randomUUID();
      db.prepare("INSERT INTO contract_legacy_quote_requests (id, version_id, customer_id, project_id, grant_token, contract_sha256, quoted_on, amount_cents, scope_note, original_name, storage_key, mime_type, size_bytes, sha256, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, versionId, row.customer_id, row.contract_project_id, access.grant_token, row.sha256, quotedOn, amount, scopeNote,
          safeDownloadName(file.originalname, "历史报价凭据" + format.extension), stored.storageKey, format.mimeType, stored.sizeBytes, stored.sha256, actor.id, nowIso());
      audit(db, { actorId: actor.id, action: "CONTRACT_LEGACY_QUOTE_REQUESTED", entityType: "UPLOADED_CONTRACT", entityId: row.contract_id,
        summary: { id, versionId, projectId: row.contract_project_id, amountCents: amount, quotedOn, priorQuoteSent: true } });
    }).immediate();
  } catch (error) {
    removeManagedFile(config, stored.storageKey);
    throw error;
  }
  return getUploadedContract(db, actor, versionId);
}

function checkedLegacyProof(db, config, row, reference) {
  const proof = db.prepare("SELECT * FROM contract_legacy_quote_requests WHERE id=? AND version_id=? AND customer_id=?").get(reference.requestId, row.id, row.customer_id);
  assert(proof && proof.sha256 === reference.sha256 && proof.contract_sha256 === row.sha256 && proof.project_id === reference.projectId
    && (reference.authorizationMode === "CUSTOMER_ACCESS"
      ? proof.decision !== "REJECTED" && Boolean(reference.authorizedBy && reference.authorizedAt)
        && proof.amount_cents === reference.amountCents && proof.quoted_on === reference.quotedOn && proof.scope_note === reference.scopeNote
      : proof.decision === "APPROVED"), 409, "CONTRACT_LEGACY_PROOF_INVALID", "历史报价凭据与送审记录不一致");
  return checkedFile(config, proof);
}

export function getUploadedContractLegacyQuoteFile(db, config, actor, versionId, requestId) {
  const row = readVersion(db, versionId);
  requireRead(actor, row);
  if (row.status !== "DRAFT") {
    const reference = checkedSnapshot(row).legacyQuoteReference;
    assert(reference?.requestId === requestId, 404, "CONTRACT_LEGACY_PROOF_NOT_FOUND", "该凭据不是合同送审依据");
    return checkedLegacyProof(db, config, row, reference);
  }
  const proof = latestLegacyRequest(db, versionId);
  assert(proof?.id === requestId, 404, "CONTRACT_LEGACY_PROOF_NOT_FOUND", "未找到当前申请的凭据");
  return checkedFile(config, proof);
}

export function listContractApprovedQuotes(db, actor, versionId) {
  const row = readVersion(db, versionId);
  requireWrite(db, actor, row.customer_id);
  const project = getUploadedContract(db, actor, versionId).project;
  assert(project, 422, "UPLOADED_CONTRACT_PROJECT_REQUIRED", "请先确认合同所属项目");
  return approvedQuoteReferences(db, row.customer_id).filter(quote => quote.projectId === project.id);
}

export function submitUploadedContract(db, config, actor, versionId, input = {}) {
  const row = readVersion(db, versionId);
  requireRead(actor, row);
  const customer = requireWrite(db, actor, row.customer_id);
  assert(row.id === row.current_version_id && row.status === "DRAFT", 409, "UPLOADED_CONTRACT_NOT_DRAFT", "只有当前未发送合同可以发送审批");
  assert(findCurrentQuoteManager(db, row.customer_id), 409, "UPLOADED_CONTRACT_MANAGER_REQUIRED", "待审合同需要配置唯一且已启用的研发部经理");
  assert(db.prepare(`SELECT 1 FROM users WHERE role = 'MANAGER' AND position_code = 'GENERAL_MANAGER' AND is_active = 1`).get(), 409, "UPLOADED_CONTRACT_GENERAL_MANAGER_REQUIRED", "请先配置启用的综合部经理");
  assert(db.prepare(`SELECT 1 FROM users WHERE role = 'VP' AND is_active = 1`).get(), 409, "UPLOADED_CONTRACT_VP_REQUIRED", "请先配置启用的副总经理");
  checkedFile(config, row);
  const timestamp = nowIso();
  db.transaction(() => {
    const current = readVersion(db, versionId);
    requireWrite(db, actor, current.customer_id);
    assert(current.id === current.current_version_id && current.status === "DRAFT", 409, "UPLOADED_CONTRACT_NOT_DRAFT", "当前合同状态已变化，请刷新后重试");
    const project = getUploadedContract(db, actor, versionId).project;
    assert(project, 422, "UPLOADED_CONTRACT_PROJECT_REQUIRED", "请先确认合同所属项目");
    let quoteReference = null;
    let legacyQuoteReference = null;
    if (input.source === "LEGACY_QUOTE") {
      assert(!input.quoteVersionId, 400, "CONTRACT_QUOTE_SOURCE_CONFLICT", "不能同时使用正常报价和历史报价");
      const { access } = requireLegacyDraft(db, actor, versionId);
      const request = latestLegacyRequest(db, versionId);
      assert(legacyMatches(current, request, access) && request.id === input.legacyRequestId && request.decision !== "REJECTED",
        422, "CONTRACT_LEGACY_PROOF_REQUIRED", "请为当前合同版本上传有效的历史报价凭据");
      legacyQuoteReference = { ...legacyReference(request), authorizationMode: "CUSTOMER_ACCESS", authorizedBy: access.changed_by, authorizedAt: access.changed_at,
        authorizedByName: db.prepare("SELECT display_name FROM users WHERE id = ?").get(access.changed_by)?.display_name || null };
      checkedLegacyProof(db, config, current, legacyQuoteReference);
    } else {
      assert(input.source == null || input.source === "SYSTEM_QUOTE", 400, "CONTRACT_QUOTE_SOURCE_INVALID", "送审依据无效");
      assert(typeof input.quoteVersionId === "string" && input.quoteVersionId.trim(), 422, "CONTRACT_APPROVED_QUOTE_REQUIRED", "请选择同一客户的生效报价版本");
      quoteReference = approvedQuoteReferences(db, current.customer_id).find(item => item.versionId === input.quoteVersionId);
      assert(quoteReference && quoteReference.projectId === project.id, 422, "CONTRACT_APPROVED_QUOTE_INVALID", "所选报价尚未生效或不属于合同项目");
    }
    const snapshot = JSON.stringify({ versionId: row.id, customerId: customer.id, customerName: customer.full_name, project, quoteReference,
      ...(legacyQuoteReference ? { legacyQuoteReference } : {}),
      file: { originalName: row.original_name, storageKey: row.storage_key, mimeType: row.mime_type, sizeBytes: row.size_bytes, sha256: row.sha256 },
      note: row.note, workflow: WORKFLOW, submittedBy: actor.id, submittedAt: timestamp });
    db.prepare(`UPDATE uploaded_contract_versions SET status = 'PENDING', approval_stage = 'MANAGER', snapshot_json = ?, snapshot_hash = ?, submitted_by = ?, submitted_at = ? WHERE id = ?`)
      .run(snapshot, sha256(snapshot), actor.id, timestamp, versionId);
    db.prepare(`UPDATE uploaded_contracts SET updated_at = ? WHERE id = ?`).run(timestamp, row.contract_id);
    audit(db, { actorId: actor.id, action: "UPLOADED_CONTRACT_SUBMITTED", entityType: "UPLOADED_CONTRACT", entityId: row.contract_id, summary: { versionId, snapshotHash: sha256(snapshot) } });
  }).immediate();
  return getUploadedContract(db, actor, versionId);
}

export function decideUploadedContract(db, config, actor, versionId, input = {}) {
  const row = readVersion(db, versionId);
  requireRead(actor, row);
  assert(["APPROVED", "REJECTED"].includes(input.decision), 400, "UPLOADED_CONTRACT_DECISION_INVALID", "请选择通过或退回");
  assert(input.comment == null || typeof input.comment === "string", 400, "UPLOADED_CONTRACT_COMMENT_INVALID", "审批意见必须是文字");
  const comment = (input.comment || "").trim();
  assert(comment.length <= 2000, 400, "UPLOADED_CONTRACT_COMMENT_INVALID", "审批意见不能超过 2000 字");
  assert(input.decision !== "REJECTED" || comment, 400, "UPLOADED_CONTRACT_COMMENT_REQUIRED", "退回时请填写原因");
  assert(row.id === row.current_version_id && row.status === "PENDING", 409, "UPLOADED_CONTRACT_NOT_PENDING", "当前合同不在待审批状态");
  assert(canApproveCustomerQuote(db, actor, row.customer_id, row.approval_stage), 403, "UPLOADED_CONTRACT_APPROVE_FORBIDDEN", "当前账号无权处理该级审批");
  if (row.approval_stage === "MANAGER") assert(findCurrentQuoteManager(db, row.customer_id), 409, "UPLOADED_CONTRACT_MANAGER_REQUIRED", "待审合同需要配置唯一且已启用的研发部经理");
  const snapshot = checkedSnapshot(row);
  checkedFile(config, row);
  if (snapshot.legacyQuoteReference) checkedLegacyProof(db, config, row, snapshot.legacyQuoteReference);
  const stageIndex = WORKFLOW.indexOf(row.approval_stage);
  assert(stageIndex >= 0, 409, "UPLOADED_CONTRACT_STAGE_INVALID", "合同审批阶段无效");
  const timestamp = nowIso();
  db.transaction(() => {
    const current = readVersion(db, versionId);
    assert(current.id === current.current_version_id && current.status === "PENDING" && current.approval_stage === row.approval_stage, 409, "UPLOADED_CONTRACT_NOT_PENDING", "合同审批状态已变化，请刷新后重试");
    assert(canApproveCustomerQuote(db, actor, current.customer_id, current.approval_stage), 403, "UPLOADED_CONTRACT_APPROVE_FORBIDDEN", "当前账号无权处理该级审批");
    db.prepare(`INSERT INTO uploaded_contract_approvals (id, version_id, stage, decision, approver_id, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), versionId, row.approval_stage, input.decision, actor.id, comment || "通过", timestamp);
    const nextStage = input.decision === "APPROVED" ? WORKFLOW[stageIndex + 1] || null : null;
    const nextStatus = input.decision === "REJECTED" ? "RETURNED" : nextStage ? "PENDING" : "APPROVED";
    db.prepare(`UPDATE uploaded_contract_versions SET status = ?, approval_stage = ? WHERE id = ?`).run(nextStatus, nextStage, versionId);
    db.prepare(`UPDATE uploaded_contracts SET updated_at = ? WHERE id = ?`).run(timestamp, row.contract_id);
    audit(db, { actorId: actor.id, action: `UPLOADED_CONTRACT_${row.approval_stage}_${input.decision}`, entityType: "UPLOADED_CONTRACT", entityId: row.contract_id,
      summary: { versionId, stage: row.approval_stage, decision: input.decision, comment: comment || "通过" } });
  })();
  return getUploadedContract(db, actor, versionId);
}

export function getUploadedContractFile(db, config, actor, versionId) {
  const row = readVersion(db, versionId);
  requireRead(actor, row);
  if (row.status !== "DRAFT") checkedSnapshot(row);
  return checkedFile(config, row);
}

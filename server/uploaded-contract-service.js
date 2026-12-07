import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validateAttachmentFormat } from "./attachment-format.js";
import { audit } from "./audit.js";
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
    && (!snapshot.project || snapshot.project.id === snapshot.quoteReference?.projectId)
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
    JOIN projects p ON p.id = q.project_id WHERE v.id = ? AND q.customer_id = ?
  `).get(snapshot.quoteReference.versionId, row.customer_id) : null;
  const project = snapshotProject || (row.contract_project_id ? db.prepare("SELECT id, name FROM projects WHERE id = ? AND customer_id = ?").get(row.contract_project_id, row.customer_id) : null);
  const isCurrent = row.current_version_id === row.id;
  const canEdit = isCurrent && row.status !== "PENDING"
    && (actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && actor.id === row.owner_id));
  const pendingManager = row.status === "PENDING" && row.approval_stage === "MANAGER" ? findCurrentQuoteManager(db, row.customer_id) : null;
  const canApprove = isCurrent && row.status === "PENDING" && Boolean(row.approval_stage)
    && canApproveCustomerQuote(db, actor, row.customer_id, row.approval_stage)
    && (row.approval_stage !== "MANAGER" || Boolean(pendingManager));
  const approvals = approvalsByVersion(db, row.contract_id);
  const history = db.prepare(`SELECT id, revision, status, original_name, created_at, submitted_at FROM uploaded_contract_versions WHERE contract_id = ? ORDER BY revision DESC`).all(row.contract_id)
    .map(item => ({ id: item.id, revision: item.revision, status: item.status, originalName: item.original_name, createdAt: item.created_at, submittedAt: item.submitted_at, approvals: approvals.get(item.id) || [] }));
  return {
    id: row.id, contractId: row.contract_id, revision: row.revision, versionLabel: `V${row.revision}.0`,
    status: row.status, currentApprovalStage: row.approval_stage, isCurrent, canEdit, canApprove,
    customer: { id: row.customer_id, name: snapshot?.customerName || row.customer_name },
    project: project || null,
    projectSupplemented: Boolean(snapshot && project && !snapshotProject && !snapshot.project),
    note: row.note, file: { originalName: row.original_name, mimeType: row.mime_type, sizeBytes: row.size_bytes, sha256: row.sha256 },
    createdBy: { id: row.created_by, displayName: row.creator_name }, createdAt: row.created_at,
    submittedAt: row.submitted_at, submittedBy: row.submitted_by ? { id: row.submitted_by, displayName: row.submitter_name } : null,
    approvals: approvals.get(row.id) || [], history, pendingManager, quoteReference: snapshot?.quoteReference || null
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
    audit(db, { actorId: actor.id, action: "UPLOADED_CONTRACT_PROJECT_SET", entityType: "UPLOADED_CONTRACT", entityId: row.contract_id,
      summary: { versionId, previousProjectId: previous?.id || null, projectId: project.id } });
    return getUploadedContract(db, actor, versionId);
  }).immediate();
}

function approvedQuoteReferences(db, customerId) {
  return db.prepare(`SELECT v.id AS versionId, q.quote_number AS quoteNumber, v.revision,
      v.final_discount_cents AS amountCents, q.project_id AS projectId, p.name AS projectName,
      max(a.created_at) AS approvedAt, v.id <> approved.id AS priceAdjusted,
      CASE WHEN v.id <> approved.id THEN v.created_at ELSE max(a.created_at) END AS effectiveAt
    FROM quotes q JOIN quote_versions v ON v.quote_id = q.id
    JOIN projects p ON p.id = q.project_id
    JOIN quote_versions approved ON approved.id = COALESCE(
      json_extract(v.snapshot_json, '$.priceAdjustment.approvedVersionId'), json_extract(v.snapshot_json, '$.commercialDiscount.approvedVersionId'), v.id)
      AND approved.quote_id = q.id AND approved.status = 'APPROVED'
    JOIN quote_approvals a ON a.quote_version_id = approved.id AND a.stage = 'VP' AND a.decision = 'APPROVED'
    WHERE q.customer_id = ? AND q.deleted_at IS NULL AND v.status = 'APPROVED'
    GROUP BY v.id ORDER BY effectiveAt DESC, v.revision DESC`).all(customerId)
    .map(quote => ({ ...quote, priceAdjusted: Boolean(quote.priceAdjusted), versionLabel: `V${quote.revision}.0` }));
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
    assert(typeof input.quoteVersionId === "string" && input.quoteVersionId.trim(), 422, "CONTRACT_APPROVED_QUOTE_REQUIRED", "请选择同一客户的生效报价版本");
    const quoteReference = approvedQuoteReferences(db, current.customer_id).find(item => item.versionId === input.quoteVersionId);
    assert(quoteReference && quoteReference.projectId === project.id, 422, "CONTRACT_APPROVED_QUOTE_INVALID", "所选报价尚未生效或不属于合同项目");
    const snapshot = JSON.stringify({ versionId: row.id, customerId: customer.id, customerName: customer.full_name, project, quoteReference,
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
  checkedSnapshot(row);
  checkedFile(config, row);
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

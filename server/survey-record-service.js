import { randomUUID } from "node:crypto";
import { insertAttachmentVersion, listAttachments, validateSurveyRecordAttachment } from "./attachment-service.js";
import { audit } from "./audit.js";
import { requireCustomerWrite } from "./customer-activity-service.js";
import { nowIso } from "./database.js";
import { assert, ROLES } from "./domain.js";
import { removeManagedFile, safeDownloadName, storeManagedBuffer } from "./file-service.js";
import { validCalendarDay } from "./historical-followup-parser.js";
import { canDecideSurveyReview, customerReadScope, requireCustomerAccess } from "./permissions.js";
import { sha256 } from "./security.js";

export const SURVEY_RECORD_UPLOAD_LIMITS = Object.freeze({ files: 5, totalBytes: 20 * 1024 * 1024 });

const recordQuery = `
  SELECT r.*, customers.full_name AS customer_name, customers.owner_id, p.name AS project_name,
    u.display_name AS creator_name, (SELECT count(*) FROM business_attachments a
      WHERE a.target_type = 'SURVEY_RECORD' AND a.target_id = r.id AND a.target_key = '' AND a.is_deleted = 0) AS attachment_count,
    (SELECT id FROM survey_feasibility_reviews WHERE survey_record_id = r.id AND result IS NULL) AS pending_review_id,
    latest_review.result AS latest_review_result, latest_review.submitted_at AS review_submitted_at
  FROM survey_records r
  JOIN customers ON customers.id = r.customer_id
  LEFT JOIN projects p ON p.id = r.project_id
  JOIN users u ON u.id = r.created_by
  LEFT JOIN survey_feasibility_reviews latest_review ON latest_review.id = (
    SELECT id FROM survey_feasibility_reviews WHERE survey_record_id = r.id
    ORDER BY submitted_at DESC, id DESC LIMIT 1
  )
`;

function recordView(row) {
  return {
    id: row.id,
    customer: { id: row.customer_id, name: row.customer_name },
    project: row.project_id ? { id: row.project_id, name: row.project_name } : null,
    title: row.title,
    surveyedOn: row.surveyed_on,
    conclusion: row.conclusion,
    pendingItems: row.pending_items,
    createdBy: { id: row.created_by, displayName: row.creator_name },
    attachmentCount: row.attachment_count,
    pendingReviewId: row.pending_review_id,
    reviewSubmittedAt: row.review_submitted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision
  };
}

function readRecord(db, actor, id) {
  const row = db.prepare(`${recordQuery} WHERE r.id = ? AND customers.deleted_at IS NULL`).get(id);
  assert(row, 404, "SURVEY_RECORD_NOT_FOUND", "调研记录不存在或当前账号无权访问");
  requireCustomerAccess(db, actor, row.customer_id);
  return row;
}

function text(value, max, label, required = false) {
  const result = typeof value === "string" ? value.trim() : "";
  assert((!required || result) && result.length <= max, 400, "SURVEY_RECORD_INPUT_INVALID", `${label}${required ? "必填，" : ""}最多 ${max} 字`);
  return result;
}

function surveyDate(value) {
  assert(typeof value === "string" && validCalendarDay(value), 400, "SURVEY_RECORD_DATE_INVALID", "请填写有效的调研日期");
  return value;
}

function recordInput(input, { projectId = null, title = "调研记录" } = {}) {
  return {
    projectId: input.projectId === undefined ? projectId : text(input.projectId, 100, "项目标识") || null,
    surveyedOn: surveyDate(input.surveyedOn),
    title: input.title === undefined ? title : text(input.title, 200, "调研主题") || "调研记录",
    conclusion: text(input.conclusion, 5000, "调研结论", true),
    pendingItems: text(input.pendingItems, 5000, "待确认事项")
  };
}

function requireProject(db, customerId, projectId, currentProjectId = null) {
  if (!projectId || projectId === currentProjectId) return;
  assert(db.prepare("SELECT 1 FROM projects WHERE id = ? AND customer_id = ? AND is_active = 1").get(projectId, customerId),
    400, "SURVEY_RECORD_PROJECT_INVALID", "项目与客户不匹配或已停用");
}

export function listSurveyRecords(db, actor, { customerId = "", query = "", from = "", to = "" } = {}) {
  if (customerId) requireCustomerAccess(db, actor, customerId);
  if (from) surveyDate(from);
  if (to) surveyDate(to);
  assert(!from || !to || from <= to, 400, "SURVEY_RECORD_DATE_RANGE_INVALID", "开始日期不能晚于结束日期");
  const scope = customerReadScope(actor);
  const keyword = text(query, 200, "搜索关键词").toLowerCase();
  const rows = db.prepare(`${recordQuery}
    WHERE customers.deleted_at IS NULL AND (${scope.condition})
      AND (@customerId = '' OR r.customer_id = @customerId)
      AND (@from = '' OR r.surveyed_on >= @from) AND (@to = '' OR r.surveyed_on <= @to)
      AND (@keyword = '' OR instr(lower(r.title), @keyword) > 0 OR instr(lower(customers.full_name), @keyword) > 0
        OR instr(lower(COALESCE(customers.short_name, '')), @keyword) > 0)
    ORDER BY r.surveyed_on DESC, r.created_at DESC, r.id DESC
  `).all({ ...scope.params, customerId, from, to, keyword });
  return rows.map(row => {
    const item = recordView(row);
    item.canEdit = actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && actor.id === row.owner_id);
    item.canReview = Boolean(item.pendingReviewId && canDecideSurveyReview(db, actor, { customer_id: row.customer_id, result: null }));
    item.reviewStatus = item.pendingReviewId ? "PENDING" : row.latest_review_result || "UNSUBMITTED";
    delete item.pendingItems;
    item.conclusion = item.conclusion.length > 120 ? `${item.conclusion.slice(0, 120)}…` : item.conclusion;
    return item;
  });
}

export function getSurveyRecord(db, actor, id) {
  const row = readRecord(db, actor, id);
  return {
    ...recordView(row),
    canEdit: actor.role === ROLES.ADMIN || (actor.role === ROLES.PRESALES && actor.id === row.owner_id),
    attachments: listAttachments(db, actor, { targetType: "SURVEY_RECORD", targetId: id })
  };
}

export async function createSurveyRecord(db, config, actor, input, files = []) {
  const customerId = text(input.customerId, 100, "客户", true);
  requireCustomerWrite(db, actor, customerId);
  const data = recordInput(input);
  const requestKey = text(input.requestKey, 100, "请求标识") || null;
  assert(files.length <= SURVEY_RECORD_UPLOAD_LIMITS.files && files.reduce((size, file) => size + file.buffer.length, 0) <= SURVEY_RECORD_UPLOAD_LIMITS.totalBytes,
    413, "SURVEY_RECORD_ATTACHMENT_LIMIT", "新建时最多上传 5 份附件，合计不超过 20 MB");
  const requestDigest = requestKey ? sha256(JSON.stringify([customerId, data, files.map(file => [safeDownloadName(file.originalname), sha256(file.buffer)])])) : null;
  const existingId = () => {
    if (!requestKey) return null;
    const row = db.prepare("SELECT id, request_digest FROM survey_records WHERE created_by = ? AND request_key = ?").get(actor.id, requestKey);
    if (!row) return null;
    assert(row.request_digest === requestDigest, 409, "SURVEY_RECORD_REQUEST_CONFLICT", "该记录已保存，请从列表打开后编辑");
    return row.id;
  };
  const savedId = existingId();
  if (savedId) return getSurveyRecord(db, actor, savedId);
  assert(data.projectId, 400, "SURVEY_RECORD_PROJECT_REQUIRED", "请选择该调研所属项目");
  requireProject(db, customerId, data.projectId);

  const prepared = [];
  for (const file of files) prepared.push({ file, format: await validateSurveyRecordAttachment(file) });
  const stored = [];
  let id;
  try {
    id = db.transaction(() => {
      requireCustomerWrite(db, actor, customerId);
      const duplicateId = existingId();
      if (duplicateId) return duplicateId;
      requireProject(db, customerId, data.projectId);
      const newId = randomUUID();
      const timestamp = nowIso();
      db.prepare(`INSERT INTO survey_records (id, customer_id, project_id, surveyed_on, title, conclusion, pending_items, created_by, created_at, updated_at, request_key, request_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(newId, customerId, data.projectId, data.surveyedOn, data.title, data.conclusion, data.pendingItems, actor.id, timestamp, timestamp, requestKey, requestDigest);
      for (const { file, format } of prepared) {
        const archived = storeManagedBuffer(config, { directory: "attachments", extension: format.extension, buffer: file.buffer });
        stored.push(archived);
        insertAttachmentVersion(db, actor, { customerId, targetType: "SURVEY_RECORD", targetId: newId, file, format, stored: archived });
      }
      audit(db, { actorId: actor.id, action: "SURVEY_RECORD_CREATED", entityType: "SURVEY_RECORD", entityId: newId, summary: { customerId, projectId: data.projectId, attachmentCount: prepared.length } });
      return newId;
    }).immediate();
  } catch (error) {
    for (const file of stored) removeManagedFile(config, file.storageKey);
    throw error;
  }
  return getSurveyRecord(db, actor, id);
}

export function updateSurveyRecord(db, actor, id, input) {
  const expectedRevision = input.expectedRevision;
  assert(Number.isSafeInteger(expectedRevision) && expectedRevision > 0, 400, "SURVEY_RECORD_REVISION_REQUIRED", "请重新打开调研记录后编辑");
  db.transaction(() => {
    const row = readRecord(db, actor, id);
    requireCustomerWrite(db, actor, row.customer_id);
    assert(row.revision === expectedRevision, 409, "SURVEY_RECORD_CHANGED", "调研记录已被更新，请重新打开后编辑");
    const data = recordInput(input, { projectId: row.project_id, title: row.title });
    requireProject(db, row.customer_id, data.projectId, row.project_id);
    assert(data.projectId || !row.project_id, 400, "SURVEY_RECORD_PROJECT_REQUIRED", "已关联项目的调研不能清空项目");
    if (data.projectId !== row.project_id) {
      assert(!row.pending_review_id, 409, "SURVEY_RECORD_REVIEW_PENDING", "调研正在评审，暂不能修改所属项目");
    }
    const before = { projectId: row.project_id, surveyedOn: row.surveyed_on, title: row.title, conclusion: row.conclusion, pendingItems: row.pending_items };
    const changedFields = Object.keys(data).filter(key => data[key] !== before[key]);
    if (!changedFields.length) return;
    db.prepare(`UPDATE survey_records SET project_id = ?, surveyed_on = ?, title = ?, conclusion = ?, pending_items = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`)
      .run(data.projectId, data.surveyedOn, data.title, data.conclusion, data.pendingItems, nowIso(), id);
    audit(db, { actorId: actor.id, action: "SURVEY_RECORD_UPDATED", entityType: "SURVEY_RECORD", entityId: id, summary: { customerId: row.customer_id, changedFields, ...(data.projectId !== row.project_id ? { projectBefore: row.project_id, projectAfter: data.projectId } : {}) } });
  }).immediate();
  return getSurveyRecord(db, actor, id);
}

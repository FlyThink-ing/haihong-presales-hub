import { randomUUID } from "node:crypto";
import { freezeAttachments, listAttachmentSnapshot } from "./attachment-service.js";
import { audit } from "./audit.js";
import { nowIso } from "./database.js";
import { assert, ROLES } from "./domain.js";
import { canDecideSurveyReview, canReadCustomer, requireCustomerAccess, requireSurveyReviewAccess } from "./permissions.js";
import { findCurrentQuoteManager } from "./quote-handoff-service.js";
import { getSurveyRecord, listSurveyRecords } from "./survey-record-service.js";

const SNAPSHOT_KIND = "SURVEY_FEASIBILITY";
const RESULTS = ["FEASIBLE", "NOT_FEASIBLE"];

function reviewText(value, label, required = false) {
  const cleaned = typeof value === "string" ? value.trim() : "";
  assert(!required || cleaned, 400, "SURVEY_REVIEW_INPUT_INVALID", `请填写${label}`);
  assert(cleaned.length <= 2000, 400, "SURVEY_REVIEW_INPUT_INVALID", `${label}最多 2000 字`);
  return cleaned;
}

function reviewView(db, row) {
  const user = db.prepare("SELECT id, display_name AS displayName FROM users WHERE id = ?");
  const assignedReviewer = user.get(row.assigned_reviewer_id);
  const reviewer = row.decided_by ? user.get(row.decided_by) : findCurrentQuoteManager(db, row.customer_id);
  return {
    id: row.id,
    recordId: row.survey_record_id,
    record: JSON.parse(row.record_snapshot_json),
    requestedScope: row.requested_scope,
    submittedBy: user.get(row.submitted_by),
    submittedAt: row.submitted_at,
    assignedReviewer,
    reviewer,
    result: row.result,
    reason: row.reason,
    conditions: row.conditions,
    risks: row.risks,
    personDaysHundredths: row.person_days_hundredths,
    decidedAt: row.decided_at
  };
}

export function listSurveyReviews(db, actor, recordId) {
  const record = getSurveyRecord(db, actor, recordId);
  return db.prepare(`SELECT *, ? AS customer_id FROM survey_feasibility_reviews WHERE survey_record_id = ? ORDER BY submitted_at DESC, rowid DESC`)
    .all(record.customer.id, recordId).map(row => reviewView(db, row));
}

export function listPendingSurveyReviews(db, actor) {
  if (actor.role !== ROLES.MANAGER) return [];
  return db.prepare(`
    SELECT review.*, r.customer_id FROM survey_feasibility_reviews review
    JOIN survey_records r ON r.id = review.survey_record_id
    JOIN customers c ON c.id = r.customer_id AND c.deleted_at IS NULL
    WHERE review.result IS NULL ORDER BY review.submitted_at DESC, review.id DESC
  `).all().filter(row => canDecideSurveyReview(db, actor, row)).map(row => reviewView(db, row));
}

export function listSurveyApprovalRecords(db, actor, filters) {
  const records = listSurveyRecords(db, actor, filters);
  if (filters.customerId || actor.role !== ROLES.MANAGER) return records;

  const keyword = filters.query.trim().toLowerCase();
  const countAttachments = db.prepare(`SELECT count(*) AS total FROM business_attachment_snapshots WHERE snapshot_kind = ? AND snapshot_owner_id = ?`);
  const assigned = listPendingSurveyReviews(db, actor).flatMap(review => {
    const { customer, project = null, surveyedOn, conclusion } = review.record;
    if (canReadCustomer(db, actor, customer.id) || (keyword && !customer.name.toLowerCase().includes(keyword))
      || (filters.from && surveyedOn < filters.from) || (filters.to && surveyedOn > filters.to)) return [];
    return [{
      id: review.recordId, customer, project, surveyedOn, conclusion: conclusion.length > 120 ? `${conclusion.slice(0, 120)}…` : conclusion,
      submittedBy: review.submittedBy, createdAt: review.submittedAt, attachmentCount: countAttachments.get(SNAPSHOT_KIND, review.id).total,
      pendingReviewId: review.id, reviewSubmittedAt: review.submittedAt, reviewStatus: "PENDING", canReview: true, canEdit: false, reviewOnly: true
    }];
  });
  if (!assigned.length) return records;
  return [...records, ...assigned].sort((left, right) => right.surveyedOn.localeCompare(left.surveyedOn)
    || right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
}

export function getSurveyReview(db, actor, id) {
  const review = requireSurveyReviewAccess(db, actor, id);
  return {
    ...reviewView(db, review),
    submissionNumber: db.prepare(`SELECT COUNT(*) AS n FROM survey_feasibility_reviews
      WHERE survey_record_id = ? AND (submitted_at < ? OR (submitted_at = ? AND rowid <= (SELECT rowid FROM survey_feasibility_reviews WHERE id = ?)))`)
      .get(review.survey_record_id, review.submitted_at, review.submitted_at, id).n,
    canDecide: canDecideSurveyReview(db, actor, review),
    attachments: listAttachmentSnapshot(db, actor, SNAPSHOT_KIND, id)
  };
}

export function listQuoteSurveyReviews(db, actor, customerId, projectId = "") {
  requireCustomerAccess(db, actor, customerId);
  if (projectId) assert(db.prepare("SELECT 1 FROM projects WHERE id = ? AND customer_id = ?").get(projectId, customerId), 400, "PROJECT_INVALID", "项目与客户不匹配");
  return db.prepare(`SELECT review.id, review.survey_record_id AS recordId, review.requested_scope AS requestedScope,
      review.result, review.conditions, review.decided_at AS decidedAt, u.display_name AS reviewerName,
      r.project_id AS projectId, json_extract(review.record_snapshot_json, '$.project.id') AS reviewedProjectId
    FROM survey_feasibility_reviews review JOIN survey_records r ON r.id = review.survey_record_id
    JOIN users u ON u.id = review.decided_by
    WHERE r.customer_id = ? AND review.result IN ('FEASIBLE', 'CONDITIONAL')
    ORDER BY review.decided_at DESC, review.id DESC`).all(customerId)
    .filter(item => !projectId || (item.projectId === projectId && (!item.reviewedProjectId || item.reviewedProjectId === projectId)))
    .map(item => ({ ...item, legacyProjectConfirmationRequired: !item.reviewedProjectId }));
}

export function requireQuoteSurveyReview(db, actor, customerId, projectId, input) {
  assert(typeof input.surveyReviewId === "string" && input.surveyReviewId.trim(), 422, "QUOTE_SURVEY_REVIEW_REQUIRED", "请关联本次报价范围已通过的技术评审");
  const item = listQuoteSurveyReviews(db, actor, customerId, projectId).find(review => review.id === input.surveyReviewId);
  assert(item, 422, "QUOTE_SURVEY_REVIEW_INVALID", "请选择同一项目已确认可行或有条件可行的技术评审");
  assert(item.result !== "CONDITIONAL" || input.surveyConditionsConfirmed === true, 422, "QUOTE_SURVEY_CONDITIONS_REQUIRED", "请确认影响报价的技术前置条件已落实");
  assert(!item.legacyProjectConfirmationRequired || input.legacyProjectConfirmed === true, 422, "QUOTE_SURVEY_PROJECT_CONFIRMATION_REQUIRED", "历史评审送评时未记录项目，请确认该评审覆盖本项目报价范围");
  return { ...item, conditionsConfirmed: item.result === "CONDITIONAL", ...(item.legacyProjectConfirmationRequired ? { legacyProjectConfirmed: true, confirmedProjectId: projectId, confirmedBy: actor.id } : {}) };
}

export function submitSurveyReview(db, actor, recordId, input) {
  const requestedScope = reviewText(input.requestedScope, "评审范围", true);
  const id = db.transaction(() => {
    const record = getSurveyRecord(db, actor, recordId);
    assert(record.canEdit, 403, "SURVEY_REVIEW_SUBMIT_FORBIDDEN", "仅客户当前售前负责人或管理员可以发起技术评审");
    assert(record.project, 422, "SURVEY_RECORD_PROJECT_REQUIRED", "请先编辑调研记录并确认所属项目");
    const versionIds = record.attachments.items.map(item => item.currentVersionId).sort();
    assert(versionIds.length > 0, 422, "SURVEY_REVIEW_ATTACHMENT_REQUIRED", "发起技术评审前，请先上传至少一份调研附件");
    const unchanged = input.expectedRevision === record.revision && Array.isArray(input.attachmentVersionIds)
      && JSON.stringify(input.attachmentVersionIds.slice().sort()) === JSON.stringify(versionIds);
    assert(unchanged, 409, "SURVEY_REVIEW_SOURCE_CHANGED", "调研结论或附件已更新，请重新打开记录后提交");
    assert(!db.prepare("SELECT 1 FROM survey_feasibility_reviews WHERE survey_record_id = ? AND result IS NULL").get(recordId),
      409, "SURVEY_REVIEW_ALREADY_PENDING", "已有一条待评审，请等研发完成后再发起");
    const reviewer = findCurrentQuoteManager(db, record.customer.id);
    assert(reviewer, 409, "SURVEY_REVIEW_MANAGER_REQUIRED", "请先为该客户配置可用的研发部经理");
    const snapshot = { customer: record.customer, project: record.project, surveyedOn: record.surveyedOn, conclusion: record.conclusion, pendingItems: record.pendingItems, revision: record.revision };
    const reviewId = randomUUID();
    db.prepare(`INSERT INTO survey_feasibility_reviews (id, survey_record_id, requested_scope, record_snapshot_json, submitted_by, assigned_reviewer_id, submitted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(reviewId, recordId, requestedScope, JSON.stringify(snapshot), actor.id, reviewer.id, nowIso());
    const attachments = freezeAttachments(db, { snapshotKind: SNAPSHOT_KIND, snapshotOwnerId: reviewId, customerId: record.customer.id, targets: [{ targetType: "SURVEY_RECORD", targetId: recordId }] });
    assert(attachments.length === versionIds.length, 409, "SURVEY_REVIEW_SOURCE_CHANGED", "调研附件已更新，请重新打开记录后提交");
    audit(db, { actorId: actor.id, action: "SURVEY_REVIEW_SUBMITTED", entityType: SNAPSHOT_KIND, entityId: reviewId, summary: { recordId, customerId: record.customer.id, reviewerId: reviewer.id, revision: record.revision, attachmentCount: attachments.length } });
    return reviewId;
  }).immediate();
  return getSurveyReview(db, actor, id);
}

export function decideSurveyReview(db, actor, id, input) {
  db.transaction(() => {
    const row = requireSurveyReviewAccess(db, actor, id);
    assert(!row.result, 409, "SURVEY_REVIEW_DECIDED", "本次技术评审已确认，请刷新查看结果");
    assert(canDecideSurveyReview(db, actor, row), 403, "SURVEY_REVIEW_DECISION_FORBIDDEN", "仅当前负责本次评审的研发部经理可以确认结论");
    const { result } = input;
    assert(RESULTS.includes(result), 400, "SURVEY_REVIEW_RESULT_INVALID", "请选择可行性结论");
    const reason = reviewText(input.reason, "评审说明", true);
    const conditions = reviewText(input.conditions, "前置条件");
    const risks = reviewText(input.risks, "主要风险");
    const personDays = input.personDaysHundredths ?? null;
    assert(personDays === null || (Number.isSafeInteger(personDays) && personDays >= 0),
      400, "SURVEY_REVIEW_DAYS_INVALID", "请填写有效的预计研发人天");
    db.prepare(`UPDATE survey_feasibility_reviews SET result = ?, reason = ?, conditions = ?, risks = ?, person_days_hundredths = ?, decided_by = ?, decided_at = ? WHERE id = ?`)
      .run(result, reason, conditions, risks, personDays, actor.id, nowIso(), id);
    audit(db, { actorId: actor.id, action: "SURVEY_REVIEW_DECIDED", entityType: SNAPSHOT_KIND, entityId: id, summary: { recordId: row.survey_record_id, customerId: row.customer_id, result, personDaysHundredths: personDays } });
  }).immediate();
  return getSurveyReview(db, actor, id);
}

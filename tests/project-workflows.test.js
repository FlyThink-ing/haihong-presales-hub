import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createDatabase } from "../server/database.js";
import { sha256 } from "../server/security.js";
import { createProject } from "../server/customer-activity-service.js";
import { createQuote, decideQuote, getQuoteVersion, submitQuote } from "../server/quote-service.js";
import { listQuoteSurveyReviews } from "../server/survey-feasibility-service.js";
import { createSurveyRecord, updateSurveyRecord } from "../server/survey-record-service.js";
import { getUploadedContract, listContractApprovedQuotes, setUploadedContractProject, submitUploadedContract, uploadContractVersion } from "../server/uploaded-contract-service.js";
import { seedDemoSurveyReview, submitDemoQuote } from "../scripts/demo-survey-review.js";
import { quotePdfFixture } from "./pdf-fixtures.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase } from "./test-utils.js";

function setup(t) {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-project-unification-"));
  t.after(() => { f.db.close(); fs.rmSync(storagePath, { recursive: true, force: true }); });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "项目归属");
  const other = createProject(f.db, f.salesA, customer.id, { name: "虚构二期", stage: "方案&报价" });
  return { ...f, config: { storagePath }, customer, project, other };
}

test("调研和报价按项目校验，历史评审需明确确认，实际送审人从版本记录恢复", async t => {
  const f = setup(t);
  const input = { customerId: f.customer.id, surveyedOn: "2026-11-30", conclusion: "虚构调研结论" };
  await assert.rejects(createSurveyRecord(f.db, f.config, f.salesA, input), error => error.code === "SURVEY_RECORD_PROJECT_REQUIRED");
  const outside = addCustomerAndProject(f.db, f.salesA, "其他客户");
  await assert.rejects(createSurveyRecord(f.db, f.config, f.salesA, { ...input, projectId: outside.project.id }), error => error.code === "SURVEY_RECORD_PROJECT_INVALID");
  const record = await createSurveyRecord(f.db, f.config, f.salesA, { ...input, projectId: f.project.id });
  assert.equal(record.project.id, f.project.id);

  const firstReview = seedDemoSurveyReview(f.db, f.salesA, f.customer.id, f.config, f.project.id);
  const secondReview = seedDemoSurveyReview(f.db, f.salesA, f.customer.id, f.config, f.other.id);
  assert.deepEqual(listQuoteSurveyReviews(f.db, f.salesA, f.customer.id, f.project.id).map(item => item.id), [firstReview]);
  assert.deepEqual(listQuoteSurveyReviews(f.db, f.salesA, f.customer.id, f.other.id).map(item => item.id), [secondReview]);
  const q = createQuote(f.db, f.salesA, sampleQuoteInput(f.customer.id, f.project.id));
  assert.equal(getQuoteVersion(f.db, f.salesA, q.id).submittedBy, null);
  assert.throws(() => submitQuote(f.db, f.salesA, q.id, { surveyReviewId: secondReview }), error => error.code === "QUOTE_SURVEY_REVIEW_INVALID");

  const previous = f.db.prepare("SELECT record_snapshot_json FROM survey_feasibility_reviews WHERE id = ?").get(firstReview).record_snapshot_json;
  const legacy = JSON.parse(previous);
  delete legacy.project;
  const legacySnapshot = JSON.stringify(legacy);
  f.db.prepare("UPDATE survey_feasibility_reviews SET record_snapshot_json = ? WHERE id = ?").run(legacySnapshot, firstReview);
  assert.equal(listQuoteSurveyReviews(f.db, f.salesA, f.customer.id, f.project.id)[0].legacyProjectConfirmationRequired, true);
  assert.throws(() => submitQuote(f.db, f.salesA, q.id, { surveyReviewId: firstReview }), error => error.code === "QUOTE_SURVEY_PROJECT_CONFIRMATION_REQUIRED");
  const sent = submitQuote(f.db, f.admin, q.id, { surveyReviewId: firstReview, legacyProjectConfirmed: true });
  assert.equal(sent.submittedBy.id, f.admin.id);
  assert.equal(sent.surveyReview.confirmedProjectId, f.project.id);
  assert.equal(sent.surveyReview.legacyProjectConfirmed, true);
  assert.equal(f.db.prepare("SELECT record_snapshot_json FROM survey_feasibility_reviews WHERE id = ?").get(firstReview).record_snapshot_json, legacySnapshot);
  f.db.prepare("UPDATE quote_versions SET submitted_by = NULL WHERE id = ?").run(q.id);
  assert.equal(getQuoteVersion(f.db, f.salesA, q.id).submittedBy.id, f.admin.id, "历史版本从对应送审审计取实际操作者");
  f.db.prepare("DELETE FROM audit_logs WHERE entity_type = 'QUOTE_VERSION' AND entity_id = ? AND action = 'QUOTE_SUBMITTED'").run(q.id);
  assert.equal(getQuoteVersion(f.db, f.salesA, q.id).submittedBy, null, "无明确证据时不假定是创建人");

  const reviewRecord = f.db.prepare("SELECT survey_record_id AS id FROM survey_feasibility_reviews WHERE id = ?").get(secondReview).id;
  const current = f.db.prepare("SELECT revision, surveyed_on, conclusion FROM survey_records WHERE id = ?").get(reviewRecord);
  updateSurveyRecord(f.db, f.salesA, reviewRecord, { expectedRevision: current.revision, surveyedOn: current.surveyed_on, conclusion: current.conclusion, projectId: f.project.id });
  assert.ok(!listQuoteSurveyReviews(f.db, f.salesA, f.customer.id, f.project.id).some(item => item.id === secondReview), "新评审快照属于二期，事后调整记录不能使其变为一期评审");
});

test("合同草稿直接关联项目，送审仅接受同项目报价并保留每版快照和实际送审人", async t => {
  const f = setup(t);
  const first = createQuote(f.db, f.salesA, sampleQuoteInput(f.customer.id, f.project.id, "P1"));
  const other = createQuote(f.db, f.salesA, sampleQuoteInput(f.customer.id, f.other.id, "P2"));
  for (const quote of [first, other]) {
    submitDemoQuote(f.db, f.salesA, quote.id, {}, f.config);
    for (const reviewer of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, reviewer, quote.id, { decision: "APPROVED" });
  }
  const file = { originalname: "虚构合同.pdf", buffer: quotePdfFixture(["虚构合同"]) };
  await assert.rejects(uploadContractVersion(f.db, f.config, f.salesA, { customerId: f.customer.id }, file), error => error.code === "UPLOADED_CONTRACT_PROJECT_REQUIRED");
  const contract = await uploadContractVersion(f.db, f.config, f.salesA, { customerId: f.customer.id, projectId: f.project.id }, file);
  assert.equal(contract.project.id, f.project.id);
  assert.equal(contract.submittedBy, null);
  assert.equal(setUploadedContractProject(f.db, f.salesA, contract.id, { projectId: f.other.id }).project.id, f.other.id);
  assert.deepEqual(listContractApprovedQuotes(f.db, f.salesA, contract.id).map(item => item.versionId), [other.id]);
  setUploadedContractProject(f.db, f.salesA, contract.id, { projectId: f.project.id });
  assert.deepEqual(listContractApprovedQuotes(f.db, f.salesA, contract.id).map(item => item.versionId), [first.id]);
  assert.throws(() => submitUploadedContract(f.db, f.config, f.salesA, contract.id, { quoteVersionId: other.id }), error => error.code === "CONTRACT_APPROVED_QUOTE_INVALID");
  const sent = submitUploadedContract(f.db, f.config, f.admin, contract.id, { quoteVersionId: first.id });
  assert.equal(sent.submittedBy.id, f.admin.id);
  assert.equal(sent.project.id, f.project.id);
  const snap = f.db.prepare("SELECT snapshot_json, snapshot_hash FROM uploaded_contract_versions WHERE id = ?").get(contract.id);
  assert.equal(JSON.parse(snap.snapshot_json).project.id, f.project.id);
  assert.equal(sha256(snap.snapshot_json), snap.snapshot_hash);
  assert.throws(() => setUploadedContractProject(f.db, f.salesA, contract.id, { projectId: f.other.id }), error => error.code === "UPLOADED_CONTRACT_PROJECT_LOCKED");
  assert.equal(f.db.prepare("SELECT snapshot_json FROM uploaded_contract_versions WHERE id = ?").get(contract.id).snapshot_json, snap.snapshot_json);

  const historical = await uploadContractVersion(f.db, f.config, f.salesA, { customerId: f.customer.id, projectId: f.other.id }, file);
  f.db.prepare("UPDATE uploaded_contracts SET project_id = NULL WHERE id = ?").run(historical.contractId);
  assert.equal(getUploadedContract(f.db, f.salesA, historical.id).project, null);
  assert.throws(() => setUploadedContractProject(f.db, f.salesB, historical.id, { projectId: f.other.id }), error => error.status === 404);
  assert.equal(setUploadedContractProject(f.db, f.salesA, historical.id, { projectId: f.other.id }).project.id, f.other.id);
  assert.deepEqual(listContractApprovedQuotes(f.db, f.salesA, historical.id).map(item => item.versionId), [other.id]);

  const oldSent = await uploadContractVersion(f.db, f.config, f.salesA, { customerId: f.customer.id, projectId: f.other.id }, file);
  submitUploadedContract(f.db, f.config, f.salesA, oldSent.id, { quoteVersionId: other.id });
  const oldSnapshot = JSON.parse(f.db.prepare("SELECT snapshot_json FROM uploaded_contract_versions WHERE id = ?").get(oldSent.id).snapshot_json);
  delete oldSnapshot.project;
  delete oldSnapshot.quoteReference;
  const oldJson = JSON.stringify(oldSnapshot);
  f.db.prepare("UPDATE uploaded_contract_versions SET snapshot_json = ?, snapshot_hash = ? WHERE id = ?").run(oldJson, sha256(oldJson), oldSent.id);
  f.db.prepare("UPDATE uploaded_contracts SET project_id = NULL WHERE id = ?").run(oldSent.contractId);
  assert.equal(getUploadedContract(f.db, f.salesA, oldSent.id).project, null);
  const supplemented = setUploadedContractProject(f.db, f.salesA, oldSent.id, { projectId: f.other.id });
  assert.equal(supplemented.projectSupplemented, true);
  assert.equal(f.db.prepare("SELECT snapshot_json FROM uploaded_contract_versions WHERE id = ?").get(oldSent.id).snapshot_json, oldJson);
  assert.throws(() => setUploadedContractProject(f.db, f.salesA, oldSent.id, { projectId: f.project.id }), error => error.code === "UPLOADED_CONTRACT_PROJECT_LOCKED");
});

test("旧数据库升级保留审批快照，并可从送审审计记录恢复提交人", async t => {
  const f = setup(t);
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(f.customer.id, f.project.id));
  submitDemoQuote(f.db, f.admin, quote.id, {}, f.config);
  for (const reviewer of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, reviewer, quote.id, { decision: "APPROVED" });
  const contract = await uploadContractVersion(f.db, f.config, f.salesA, { customerId: f.customer.id, projectId: f.project.id },
    { originalname: "旧库合同.pdf", buffer: quotePdfFixture(["虚构旧库合同"]) });
  submitUploadedContract(f.db, f.config, f.admin, contract.id, { quoteVersionId: quote.id });
  const quoteSnapshot = f.db.prepare("SELECT snapshot_json FROM quote_versions WHERE id = ?").get(quote.id).snapshot_json;
  const contractSnapshot = f.db.prepare("SELECT snapshot_json, snapshot_hash FROM uploaded_contract_versions WHERE id = ?").get(contract.id);
  const filename = path.join(f.config.storagePath, "legacy.sqlite");
  await f.db.backup(filename);
  const legacy = new Database(filename);
  legacy.exec("ALTER TABLE quote_versions DROP COLUMN submitted_by; ALTER TABLE uploaded_contracts DROP COLUMN project_id");
  legacy.close();
  const upgraded = createDatabase(filename);
  try {
    assert.equal(upgraded.prepare("SELECT snapshot_json FROM quote_versions WHERE id = ?").get(quote.id).snapshot_json, quoteSnapshot);
    assert.deepEqual(upgraded.prepare("SELECT snapshot_json, snapshot_hash FROM uploaded_contract_versions WHERE id = ?").get(contract.id), contractSnapshot);
    assert.equal(getQuoteVersion(upgraded, f.salesA, quote.id).submittedBy.id, f.admin.id);
    assert.equal(getUploadedContract(upgraded, f.salesA, contract.id).project.id, f.project.id);
    assert.equal(upgraded.pragma("quick_check", { simple: true }), "ok");
    assert.deepEqual(upgraded.pragma("foreign_key_check"), []);
  } finally { upgraded.close(); }
  const reopened = createDatabase(filename);
  try { assert.deepEqual(reopened.prepare("SELECT snapshot_json, snapshot_hash FROM uploaded_contract_versions WHERE id = ?").get(contract.id), contractSnapshot); }
  finally { reopened.close(); }
});

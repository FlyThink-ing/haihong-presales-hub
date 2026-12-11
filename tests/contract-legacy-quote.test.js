import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createBackup, verifyBackupBatch } from "../server/backup-service.js";
import { createQuote, decideQuote } from "../server/quote-service.js";
import { createProject } from "../server/customer-activity-service.js";
import { getContractLegacyAccess, uploadContractVersion } from "../server/uploaded-contract-service.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { quotePdfFixture } from "./pdf-fixtures.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";

test("管理员开通后凭据可直接送三级审批，保留客户和合同版本校验", async t => {
  const f = setupBase();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-legacy-quote-test-"));
  const config = { storagePath: path.join(root, "storage"), backupPath: path.join(root, "backups"), dataMode: "TEST", launchProfile: "CORE" };
  const pdf = quotePdfFixture(["SCENARIO CONTRACT"]);
  const file = { originalname: "synthetic-contract.pdf", mimetype: "application/pdf", buffer: pdf };
  const proof = quotePdfFixture(["SYNTHETIC QUOTE BEFORE MIGRATION"]);
  const a = addCustomerAndProject(f.db, f.salesA, "历史报价");
  const b = addCustomerAndProject(f.db, f.salesA, "正常报价");
  const c = addCustomerAndProject(f.db, f.salesA, "未申请");
  const newDraft = ({ customer, project }) => uploadContractVersion(f.db, config, f.salesA, { customerId: customer.id, projectId: project.id }, file);
  const draft = await newDraft(a), other = await newDraft(a), normal = await newDraft(b), denied = await newDraft(c);
  const service = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.manager, f.generalManager, f.vp], config);
  t.after(async () => { await service.close(); f.db.close(); });
  const call = (actor, version, endpoint, method, data) => service.request(actor, "/api/uploaded-contracts/" + version.id + endpoint, method, data);
  const grantUrl = "/api/customers/" + a.customer.id + "/contract-legacy-access";
  const grant = enabled => service.request(f.admin, grantUrl, "PUT", { enabled });
  const applyBody = cents => {
    const data = new FormData();
    data.set("quotedOn", "2025-06-20"); data.set("amountCents", cents || "1234500"); data.set("scopeNote", "虚构范围：同项目");
    data.set("priorQuoteSent", "true");
    data.set("file", new Blob([proof], { type: "application/pdf" }), "legacy-proof.pdf");
    return data;
  };
  const submit = (version, id) => call(f.salesA, version, "/submit", "POST", { source: "LEGACY_QUOTE", legacyRequestId: id });
  const evidenceUrl = id => "/legacy-quote/" + id + "/download";

  assert.equal((await service.request(f.admin, grantUrl)).body.enabled, false);
  assert.equal((await service.request(f.salesA, grantUrl, "PUT", { enabled: true, reason: "不应通过" })).status, 403);
  assert.equal((await submit(denied, "fabricated")).status, 403);
  assert.equal((await call(f.salesA, draft, "/legacy-quote", "POST", applyBody())).status, 403);
  assert.equal((await grant(true)).status, 200);
  assert.equal((await grant(true)).body.enabled, true);
  assert.equal((await call(f.salesB, draft, "/legacy-quote", "POST", applyBody())).status, 403);
  const unconfirmed = applyBody(); unconfirmed.delete("priorQuoteSent");
  assert.equal((await call(f.salesA, draft, "/legacy-quote", "POST", unconfirmed)).body.error.code, "CONTRACT_LEGACY_PRIOR_QUOTE_REQUIRED");
  assert.equal((await submit(draft, "fake")).status, 422);
  for (const name of ["proof.doc", "proof.docx", "proof.png", "proof.jpg"]) {
    const nonPdf = applyBody();
    nonPdf.set("file", new Blob(["not a PDF"]), name);
    const rejected = await call(f.salesA, draft, "/legacy-quote", "POST", nonPdf);
    assert.equal(rejected.status, 415);
    assert.equal(rejected.body.error.code, "CONTRACT_LEGACY_PROOF_FORMAT");
    assert.match(rejected.body.error.message, /仅支持 PDF/);
  }
  const renamed = applyBody();
  renamed.set("file", new Blob(["not a PDF"], { type: "application/pdf" }), "renamed.pdf");
  assert.equal((await call(f.salesA, draft, "/legacy-quote", "POST", renamed)).body.error.code, "ATTACHMENT_SIGNATURE_INVALID");
  const request = await call(f.salesA, draft, "/legacy-quote", "POST", applyBody());
  assert.equal(request.status, 201);
  const firstId = request.body.legacyQuoteDraft.request.requestId;
  assert.equal(request.body.legacyQuoteDraft.canSubmit, true);
  assert.equal((await call(f.salesB, draft, evidenceUrl(firstId))).status, 404);
  assert.deepEqual((await call(f.admin, draft, evidenceUrl(firstId))).body, proof);
  const request2 = await call(f.salesA, draft, "/legacy-quote", "POST", applyBody("1500000"));
  const secondId = request2.body.legacyQuoteDraft.request.requestId;
  assert.equal((await submit(draft, firstId)).status, 422);
  assert.equal((await submit(other, secondId)).status, 422);

  const initialGrant = (await service.request(f.admin, grantUrl)).body;
  assert.equal((await grant(true)).body.changedAt, initialGrant.changedAt, "重复保存开启不重置计时");
  const opened = Date.parse(initialGrant.changedAt);
  assert.equal(getContractLegacyAccess(f.db, f.admin, a.customer.id, opened + 86_399_999).enabled, true);
  assert.equal(getContractLegacyAccess(f.db, f.admin, a.customer.id, opened + 86_400_000).enabled, false);
  assert.equal(Date.parse(initialGrant.expiresAt), opened + 86_400_000);

  const anotherProject = b.project.id;
  assert.equal((await call(f.salesA, draft, "/project", "PATCH", { projectId: anotherProject })).status, 400);
  const localProject = createProject(f.db, f.salesA, a.customer.id, { name: "同客户的新项目" });
  assert.equal((await call(f.salesA, draft, "/project", "PATCH", { projectId: localProject.id })).status, 200);
  assert.equal((await call(f.salesA, draft, "/project", "PATCH", { projectId: a.project.id })).status, 200);
  assert.equal((await submit(draft, secondId)).status, 422);
  const replacement = await call(f.salesA, draft, "/legacy-quote", "POST", applyBody());
  const replacementId = replacement.body.legacyQuoteDraft.request.requestId;
  f.db.prepare("UPDATE contract_legacy_quote_access SET changed_at=? WHERE customer_id=?")
    .run(new Date(Date.now() - 25 * 3600000).toISOString(), a.customer.id);
  const expired = (await service.request(f.admin, grantUrl)).body;
  assert.equal(expired.enabled, false);
  assert.equal(expired.expired, true);
  assert.equal((await submit(draft, replacementId)).status, 403);
  assert.equal((await call(f.salesA, draft, "/legacy-quote", "POST", applyBody())).status, 403);
  assert.equal((await grant(true)).status, 200);
  assert.equal((await submit(draft, replacementId)).status, 422);
  const request3 = await call(f.salesA, draft, "/legacy-quote", "POST", applyBody());
  const thirdId = request3.body.legacyQuoteDraft.request.requestId;
  const nextVersion = await call(f.salesA, other, "/versions", "POST", (() => {
    const form = new FormData(); form.set("file", new Blob([pdf], { type: "application/pdf" }), "new-version.pdf"); return form;
  })());
  assert.equal(nextVersion.status, 201);
  assert.equal((await submit(nextVersion.body, thirdId)).status, 422);

  const sent = await submit(draft, thirdId);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.currentApprovalStage, "MANAGER");
  assert.equal(sent.body.quoteReference, null);
  assert.equal(sent.body.legacyQuoteReference.requestId, thirdId);
  assert.equal(sent.body.legacyQuoteReference.amountCents, 1234500);
  assert.equal(sent.body.legacyQuoteReference.authorizationMode, "CUSTOMER_ACCESS");
  assert.equal(sent.body.legacyQuoteReference.authorizedBy, f.admin.id);
  assert.equal(sent.body.legacyQuoteReference.decidedAt, null);
  assert.equal((await call(f.salesA, draft, "/legacy-quote", "POST", applyBody())).status, 409);
  f.db.prepare("UPDATE contract_legacy_quote_access SET changed_at=? WHERE customer_id=?")
    .run(new Date(Date.now() - 25 * 3600000).toISOString(), a.customer.id);
  for (const approver of [f.manager, f.generalManager, f.vp]) assert.equal((await call(approver, draft, "/decision", "POST", { decision: "APPROVED" })).status, 200);
  const finished = (await call(f.salesA, draft, "")).body;
  assert.equal(finished.status, "APPROVED");
  assert.equal(finished.approvals.length, 3);
  assert.deepEqual((await call(f.vp, draft, evidenceUrl(thirdId))).body, proof);

  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(b.customer.id, b.project.id));
  submitDemoQuote(f.db, f.salesA, quote.id, {}, config);
  for (const approver of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, approver, quote.id, { decision: "APPROVED" });
  await service.request(f.admin, "/api/customers/" + b.customer.id + "/contract-legacy-access", "PUT", { enabled: true, reason: "测试优先使用已有报价" });
  assert.equal((await call(f.salesA, normal, "/legacy-quote", "POST", applyBody())).body.error.code, "CONTRACT_LEGACY_STANDARD_AVAILABLE");
  assert.equal((await call(f.salesA, normal, "/submit", "POST", { quoteVersionId: quote.id })).body.quoteReference.versionId, quote.id);
  const databasePath = path.join(root, "data", "source.sqlite3");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  await f.db.backup(databasePath);
  const diskDb = new Database(databasePath);
  try {
    const result = await createBackup({ db: diskDb, ...config, databasePath, reason: "历史报价凭据备份" });
    const verified = await verifyBackupBatch(result.batchPath);
    assert.equal(verified.validation.foreignKeyErrors, 0);
    assert.ok(result.manifest.files.some(item => item.referenceTypes.includes("contract_legacy_quote_requests")));
  } finally { diskDb.close(); }
});

import assert from "node:assert/strict";
import { seedDemoSurveyReview } from "../scripts/demo-survey-review.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID, webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";
import { sha256 } from "../server/security.js";
import { approvedQuoteSnapshot } from "../server/contract-service.js";
import { uploadAttachment } from "../server/attachment-service.js";
import { createProject } from "../server/customer-activity-service.js";
import { quotePdfFixture, quoteBindingPdfFixture } from "./pdf-fixtures.js";
import { createClientId } from "../web/core-use-ui.js";

test("上传原报价与人工总额共同送三级审批，退回修改保留原件及历史", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-uploaded-quote-"));
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.manager, f.generalManager, f.vp], { storagePath, dataMode: "TEST", allowUnapprovedQuoteExport: true, launchProfile: "CORE" });
  t.after(async () => {
    await api.close(); f.db.close();
    assert.ok(path.resolve(storagePath).startsWith(path.join(path.resolve(os.tmpdir()), "hh-uploaded-quote-")));
    fs.rmSync(storagePath, { recursive: true, force: true });
  });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "上传报价");
  const destination = createProject(f.db, f.salesA, customer.id, { name: "虚构变更目标项目" });
  const unrelated = addCustomerAndProject(f.db, f.salesA, "其他客户").project;
  const input = { customerId: customer.id, projectId: project.id, amountCents: 12345678, researchContact: "虚构研发对接人", researchCostCents: 500000, researchPersonDaysHundredths: 1250 };
  assert.equal((await api.request(f.salesB, "/api/uploaded-quotes", "POST", input)).status, 404);
  const created = await api.request(f.salesA, "/api/uploaded-quotes", "POST", input);
  assert.equal(created.status, 201);
  const quote = created.body;
  assert.equal(quote.sourceKind, "UPLOADED");
  assert.equal(quote.subtotalUntaxedCents, null);
  assert.deepEqual(quote.items, []);
  assert.equal(quote.finalDiscountCents, input.amountCents);
  const submit = `/api/quote-versions/${quote.id}/submit`;
  assert.equal((await api.request(f.salesA, submit, "POST", {})).body.error.code, "UPLOADED_QUOTE_SOURCE_REQUIRED");
  assert.equal((await api.request(f.salesA, submit, "POST", { amountConfirmed: true })).body.error.code, "UPLOADED_QUOTE_SOURCE_REQUIRED");
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${quote.id}`, "PATCH", {})).body.error.code, "UPLOADED_QUOTE_EDITOR_REQUIRED");
  assert.equal((await api.request(f.salesB, `/api/uploaded-quotes/${quote.id}`, "PATCH", { amountCents: 1, expectedDraftEtag: 0 })).status, 404);
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${quote.id}/preview-docx`, "POST")).body.error.code, "QUOTE_PREVIEW_DISABLED");

  const sourceWithFooter = text => new Document({ sections: [{ children: [new Paragraph(text), new Paragraph("交期：按约定"), new Paragraph("付款方式：按约定"), new Paragraph("报价人：测试售前甲"), new Paragraph("手机：13000000000"), new Paragraph("邮箱：sales@example.invalid")]}] });
  const original = quoteBindingPdfFixture({ customer: customer.fullName, gross: "123,456.78" });
  const replacement = quoteBindingPdfFixture({ customer: customer.fullName, gross: "120,000.00" });
  const wordSource = await Packer.toBuffer(sourceWithFooter("虚构可编辑源文件"));
  const upload = async (versionId, bytes, name, previous = null, targetKey = "", amount = null, etag = null, personDays = undefined, projectId = undefined, requestKey = randomUUID()) => {
    const form = new FormData();
    form.set("targetType", "QUOTE_VERSION"); form.set("targetId", versionId); form.set("requestKey", requestKey);
    form.set("bindingReviewConfirmed", "true");
    if (targetKey) form.set("targetKey", targetKey);
    if (previous) { form.set("attachmentId", previous.id); form.set("expectedCurrentVersionId", previous.currentVersionId); }
    if (amount !== null) { form.set("amountCents", String(amount)); form.set("expectedDraftEtag", String(etag)); }
    if (personDays !== undefined) form.set("researchPersonDaysHundredths", String(personDays));
    if (projectId !== undefined) form.set("projectId", projectId);
    form.set("file", new Blob([bytes]), name);
    return api.request(f.salesA, "/api/attachments/upload", "POST", form);
  };
  const attached = await upload(quote.id, original, "虚构原报价.pdf");
  assert.equal(attached.status, 201);
  const vpDraft = await api.request(f.vp, `/api/quote-versions/${quote.id}`);
  assert.equal(vpDraft.status, 200);
  assert.equal(vpDraft.body.attachments.mode, "CURRENT");
  const vpPreview = await api.request(f.vp, `/api/attachments/${attached.body.id}/preview`);
  assert.equal(vpPreview.status, 200);
  assert.ok(vpPreview.body.equals(original));
  assert.equal((await api.request(f.salesB, `/api/attachments/${attached.body.id}/preview`)).status, 404);
  const deniedWord = await upload(quote.id, wordSource, "可编辑源文件.docx", null, "QUOTE_WORD");
  assert.equal(deniedWord.status, 415);
  assert.equal(deniedWord.body.error.code, "QUOTE_WORD_SOURCE_DISABLED");
  // 在隔离测试库中模拟升级前已存在的 Word 源文件，不通过被关闭的入口新增。
  const legacyWord = await uploadAttachment(f.db, { storagePath }, f.salesA, { targetType: "CUSTOMER", targetId: customer.id }, {
    originalname: "历史源文件.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: wordSource
  });
  f.db.prepare(`UPDATE business_attachments SET target_type='QUOTE_VERSION', target_id=?, target_key='QUOTE_WORD' WHERE id=?`).run(quote.id, legacyWord.id);
  const deniedReplacement = await upload(quote.id, wordSource, "更新源文件.docx", legacyWord, "QUOTE_WORD");
  assert.equal(deniedReplacement.status, 415);
  assert.equal(deniedReplacement.body.error.code, "QUOTE_WORD_SOURCE_DISABLED");
  assert.ok((await api.request(f.salesA, `/api/attachments/${legacyWord.id}/download`)).body.equals(wordSource));
  const surveyReviewId = seedDemoSurveyReview(f.db, f.salesA, customer.id, null, project.id);
  assert.equal((await api.request(f.salesA, submit, "POST", { surveyReviewId })).status, 200);
  const content = JSON.parse(f.db.prepare(`SELECT snapshot_json FROM quote_versions WHERE id = ?`).get(quote.id).snapshot_json);
  assert.equal(content.sourceKind, "UPLOADED");
  assert.equal(content.metadata.researchContact, input.researchContact);
  assert.equal(content.metadata.researchCostCents, input.researchCostCents);
  assert.equal(content.metadata.researchPersonDaysHundredths, 1250);
  assert.equal(content.subtotalUntaxedCents, null);
  assert.deepEqual(content.items, []);
  assert.equal(content.uploadedSource.sha256, sha256(original));
  assert.equal(content.uploadedSource.recordedAmountCents, input.amountCents);
  assert.equal(content.uploadedSource.confirmedAmountCents, null);
  assert.equal(content.uploadedSource.amountVerification, "NOT_CHECKED");
  assert.equal(content.uploadedSource.confirmedBy, null);
  assert.equal(content.documentReview.inspectionMode, "AUTO_FIXED_FIELDS");
  assert.equal(content.documentReview.manualConfirmed, false);
  assert.equal((await upload(quote.id, replacement, "不可覆盖.pdf", attached.body)).status, 409);
  const pending = await api.request(f.manager, `/api/quote-versions/${quote.id}`);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.attachments.mode, "SNAPSHOT");
  const originalSnapshot = pending.body.attachments.items.find(item => !item.targetKey);
  const wordSnapshot = pending.body.attachments.items.find(item => item.targetKey === "QUOTE_WORD");
  assert.ok(wordSnapshot);
  assert.ok((await api.request(f.manager, `/api/attachment-snapshots/${wordSnapshot.id}/download`)).body.equals(wordSource));
  const downloaded = await api.request(f.manager, `/api/attachment-snapshots/${originalSnapshot.id}/download`);
  assert.ok(downloaded.body.equals(original));
  assert.equal((await api.request(f.salesB, `/api/attachment-snapshots/${originalSnapshot.id}/download`)).status, 404);

  const missingReason = await api.request(f.manager, `/api/quote-versions/${quote.id}/decision`, "POST", { decision: "REJECTED", comment: "  " });
  assert.equal(missingReason.status, 400);
  assert.equal(missingReason.body.error.code, "APPROVAL_COMMENT_REQUIRED");
  assert.equal((await api.request(f.manager, `/api/quote-versions/${quote.id}`)).body.approvals.length, 0);
  const rejected = await api.request(f.manager, `/api/quote-versions/${quote.id}/decision`, "POST", { decision: "REJECTED", comment: "请重新报价" });
  assert.equal(rejected.status, 200);
  const nextId = rejected.body.successorVersionId;
  const next = (await api.request(f.salesA, `/api/quote-versions/${nextId}`)).body;
  assert.equal(next.sourceKind, "UPLOADED");
  assert.equal(next.metadata.researchContact, input.researchContact);
  assert.equal(next.metadata.researchCostCents, input.researchCostCents);
  assert.equal(next.metadata.researchPersonDaysHundredths, 1250);
  assert.equal(next.versionHistory[0].id, quote.id);
  assert.equal(next.versionHistory[0].canView, true);
  assert.equal(next.versionHistory[0].approvals[0].comment, "请重新报价");
  const priorVersion = (await api.request(f.salesA, `/api/quote-versions/${quote.id}`)).body;
  assert.equal(priorVersion.attachments.mode, "SNAPSHOT");
  assert.ok((await api.request(f.salesA, `/api/attachment-snapshots/${priorVersion.attachments.items.find(item => !item.targetKey).id}/download`)).body.equals(original));
  const nextPrimary = next.attachments.items.find(item => !item.targetKey);
  assert.equal(nextPrimary.currentVersion.sha256, sha256(original));
  const replace = (projectId, requestKey) => upload(nextId, replacement, "虚构调整报价.pdf", nextPrimary, "", 12000000, next.draftEtag, 1500, projectId, requestKey);
  assert.equal((await replace(unrelated.id)).body.error.code, "PROJECT_INVALID");
  const unchanged = (await api.request(f.salesA, `/api/quote-versions/${nextId}`)).body;
  assert.equal(unchanged.project.id, project.id);
  assert.equal(unchanged.draftEtag, next.draftEtag);
  assert.equal(unchanged.attachments.items.find(item => !item.targetKey).currentVersionId, nextPrimary.currentVersionId);
  const requestKey = randomUUID();
  const moved = await replace(destination.id, requestKey);
  assert.equal(moved.status, 201);
  assert.equal((await replace(destination.id, requestKey)).body.currentVersionId, moved.body.currentVersionId);
  assert.equal((await replace(project.id, requestKey)).body.error.code, "ATTACHMENT_REQUEST_CONFLICT");
  const currentDraft = (await api.request(f.salesA, `/api/quote-versions/${nextId}`)).body;
  assert.equal(currentDraft.project.id, destination.id);
  assert.equal(currentDraft.metadata.researchPersonDaysHundredths, 1500);
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${quote.id}`)).body.project.id, project.id);
  assert.equal((await api.request(f.salesA, "/api/quotes")).body.items[0].project.id, destination.id);
  assert.equal(JSON.parse(f.db.prepare("SELECT snapshot_json FROM quote_versions WHERE id = ?").get(quote.id).snapshot_json).metadata.researchPersonDaysHundredths, 1250);
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${nextId}/submit`, "POST", { surveyReviewId, expectedDraftEtag: next.draftEtag })).body.error.code, "DRAFT_VERSION_CHANGED");
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${nextId}/submit`, "POST", { surveyReviewId })).body.error.code, "QUOTE_SURVEY_REVIEW_INVALID");
  const destinationReviewId = seedDemoSurveyReview(f.db, f.salesA, customer.id, null, destination.id);
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${nextId}/submit`, "POST", { surveyReviewId: destinationReviewId })).status, 200);
  assert.equal((await api.request(f.salesA, `/api/uploaded-quotes/${nextId}`, "PATCH", { projectId: project.id, amountCents: 12000000, expectedDraftEtag: currentDraft.draftEtag })).body.error.code, "QUOTE_NOT_DRAFT");
  assert.equal((await api.request(f.manager, `/api/quote-versions/${nextId}/decision`, "POST", { decision: "APPROVED", comment: "" })).status, 200);
  assert.equal((await api.request(f.generalManager, `/api/quote-versions/${nextId}/decision`, "POST", { decision: "APPROVED", comment: "核对原文件通过" })).status, 200);
  const vpPending = await api.request(f.vp, `/api/quote-versions/${nextId}`);
  assert.equal(vpPending.status, 200);
  assert.equal(vpPending.body.versionHistory[0].canView, true);
  assert.equal((await api.request(f.vp, `/api/quote-versions/${quote.id}`)).status, 200);
  assert.ok((await api.request(f.vp, `/api/attachment-snapshots/${originalSnapshot.id}/download`)).body.equals(original));
  assert.equal((await api.request(f.vp, `/api/quote-versions/${nextId}/decision`, "POST", { decision: "APPROVED" })).status, 200);
  const approved = (await api.request(f.salesA, `/api/quote-versions/${nextId}`)).body;
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.approvals.length, 3);
  assert.deepEqual(approved.approvals.map(item => item.comment), ["通过", "核对原文件通过", "通过"]);
  assert.equal(approved.attachments.items.find(item => !item.targetKey).sha256, sha256(replacement));
  assert.ok((await api.request(f.salesA, `/api/attachment-snapshots/${originalSnapshot.id}/download`)).body.equals(original));
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${nextId}/export-docx`, "POST")).body.error.code, "QUOTE_EXPORT_DISABLED");
  assert.throws(() => approvedQuoteSnapshot(f.db, nextId), error => error.code === "UPLOADED_QUOTE_CONTRACT_UNAVAILABLE");
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${nextId}/revise`, "POST", { reason: "再次调整" })).status, 201);

  const excelQuote = (await api.request(f.salesA, "/api/uploaded-quotes", "POST", input)).body;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("原报价");
  sheet.addRow(["虚构报价", 123456.78]);
  for (const value of ["交期：按约定", "付款方式：按约定", "报价人：测试售前甲", "手机：13000000000", "邮箱：sales@example.invalid"]) sheet.addRow([value]);
  const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
  const rejectedExcel = await upload(excelQuote.id, xlsx, "虚构原报价.xlsx");
  assert.equal(rejectedExcel.status, 415);
  assert.equal(rejectedExcel.body.error.code, "QUOTE_ATTACHMENT_FORMAT_INVALID");
  // 合成升级前已有的 Excel 报价，验证其原文件和历史审批仍可读取。
  const legacyUpload = await uploadAttachment(f.db, { storagePath }, f.salesA, { targetType: "CUSTOMER", targetId: customer.id }, {
    originalname: "虚构原报价.xlsx", mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: xlsx
  });
  f.db.prepare(`UPDATE business_attachments SET target_type = 'QUOTE_VERSION', target_id = ? WHERE id = ?`).run(excelQuote.id, legacyUpload.id);
  assert.ok((await api.request(f.salesA, `/api/attachments/${legacyUpload.id}/download`)).body.equals(xlsx));
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${excelQuote.id}/document-review/boundary`)).body.error.code, "UPLOADED_QUOTE_SOURCE_REQUIRED");
});

test("终审报价涨价和降价都直接生效，保留原审批并可被合同引用", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-quote-price-adjust-"));
  const config = { storagePath, launchProfile: "CORE", dataMode: "TEST" };
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.manager, f.generalManager, f.vp], config);
  t.after(async () => {
    await api.close();
    f.db.close();
    assert.ok(path.resolve(storagePath).startsWith(path.join(path.resolve(os.tmpdir()), "hh-quote-price-adjust-")));
    fs.rmSync(storagePath, { recursive: true, force: true });
  });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "报价调价");
  const { body: quote } = await api.request(f.salesA, "/api/uploaded-quotes", "POST", {
    customerId: customer.id, projectId: project.id, amountCents: 10_000_000,
    researchContact: "虚构研发", researchCostCents: 500_000, researchPersonDaysHundredths: 1000
  });
  const route = versionId => `/api/quote-versions/${versionId}`;
  const originalPdf = quoteBindingPdfFixture({ customer: customer.fullName });
  const newPdf = quoteBindingPdfFixture({ customer: customer.fullName, gross: "90,100.00" });
  const upload = new FormData();
  upload.set("targetType", "QUOTE_VERSION");
  upload.set("targetId", quote.id);
  upload.set("file", new Blob([originalPdf]), "原报价.pdf");
  assert.equal((await api.request(f.salesA, "/api/attachments/upload", "POST", upload)).status, 201);

  const adjust = (versionId, { actor = f.salesA, reason = "虚构商务优惠", amountCents = 9_000_000, pdf = newPdf } = {}) => {
    const form = new FormData();
    form.set("reason", reason);
    form.set("amountCents", String(amountCents));
    if (pdf) form.set("file", new Blob([pdf]), "调价报价.pdf");
    return api.request(actor, `${route(versionId)}/price-adjustment`, "POST", form);
  };
  assert.equal((await adjust(quote.id)).body.error.code, "QUOTE_PRICE_ADJUSTMENT_SOURCE_INVALID");
  const surveyReviewId = seedDemoSurveyReview(f.db, f.salesA, customer.id, config);
  assert.equal((await api.request(f.salesA, `${route(quote.id)}/submit`, "POST", { surveyReviewId })).status, 200);
  for (const actor of [f.manager, f.generalManager, f.vp]) {
    assert.equal((await api.request(actor, `${route(quote.id)}/decision`, "POST", { decision: "APPROVED" })).status, 200);
  }

  const before = (await api.request(f.salesA, route(quote.id))).body;
  const contractUpload = async () => {
    const form = new FormData();
    form.set("customerId", customer.id);
    form.set("projectId", project.id);
    form.set("file", new Blob([quotePdfFixture(["虚构合同原件"])]), "虚构合同.pdf");
    const result = await api.request(f.salesA, "/api/uploaded-contracts", "POST", form);
    assert.equal(result.status, 201);
    return `/api/uploaded-contracts/${result.body.id}`;
  };
  const existingContract = await contractUpload();
  assert.equal((await api.request(f.salesA, `${existingContract}/submit`, "POST", { quoteVersionId: quote.id })).status, 200);

  for (const [input, code] of [
    [{ reason: " " }, "QUOTE_PRICE_ADJUSTMENT_REASON_REQUIRED"],
    [{ amountCents: "" }, "QUOTE_AMOUNT_INVALID"],
    [{ amountCents: 0 }, "QUOTE_AMOUNT_INVALID"],
    [{ amountCents: 10_000_000 }, "QUOTE_PRICE_UNCHANGED"],
    [{ pdf: null }, "QUOTE_PRICE_ADJUSTMENT_PDF_REQUIRED"],
    [{ pdf: originalPdf }, "QUOTE_PRICE_ADJUSTMENT_PDF_UNCHANGED"],
    [{ pdf: quoteBindingPdfFixture({ customer: "其他虚构客户" }) }, "QUOTE_BINDING_MISMATCH"],
    [{ actor: f.salesB }, "QUOTE_VERSION_NOT_FOUND"],
    [{ actor: f.manager }, "QUOTE_REVISION_FORBIDDEN"]
  ]) {
    assert.equal((await adjust(quote.id, input)).body.error.code, code);
  }
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM quote_versions WHERE quote_id = ?").get(quote.quoteId).n, 1);

  const outcomes = await Promise.all([adjust(quote.id), adjust(quote.id)]);
  assert.deepEqual(outcomes.map(item => item.status).sort(), [201, 409]);
  const discounted = outcomes.find(item => item.status === 201).body;
  const current = (await api.request(f.salesA, "/api/quotes")).body.items[0];
  assert.equal(current.id, discounted.id);
  assert.equal(current.finalDiscountCents, 9_000_000);
  assert.equal(current.versionLabel, "V2.0");
  assert.equal(current.priceAdjustment.reason, "虚构商务优惠");
  assert.equal(current.priceAdjustment.operator.id, f.salesA.id);
  assert.equal(current.priceAdjustment.previousAmountCents, before.finalDiscountCents);
  assert.equal(current.priceAdjustment.approvedVersionId, before.id);
  assert.equal(current.lockedAt, current.priceAdjustment.effectiveAt);
  assert.equal(current.submittedAt, null);
  assert.deepEqual(current.approvalWorkflow, []);
  assert.deepEqual(current.approvals, []);
  assert.deepEqual(current.surveyReview, before.surveyReview);
  assert.equal(current.attachments.mode, "SNAPSHOT");
  const after = (await api.request(f.salesA, route(quote.id))).body;
  assert.equal(after.snapshotHash, before.snapshotHash);
  assert.deepEqual(after.approvals, before.approvals);
  assert.equal(after.finalDiscountCents, 10_000_000);
  for (const [item, bytes] of [[after, originalPdf], [current, newPdf]]) {
    const { body } = await api.request(f.salesA, `/api/attachment-snapshots/${item.attachments.items[0].id}/download`);
    assert.deepEqual(body, bytes);
  }
  assert.equal((await api.request(f.vp, `${route(current.id)}/decision`, "POST", { decision: "APPROVED" })).body.error.code, "QUOTE_NOT_PENDING");

  // Pre-existing discount snapshots remain readable after the field name changes.
  const oldSnapshot = JSON.parse(f.db.prepare("SELECT snapshot_json FROM quote_versions WHERE id = ?").get(current.id).snapshot_json);
  oldSnapshot.commercialDiscount = oldSnapshot.priceAdjustment;
  delete oldSnapshot.priceAdjustment;
  const oldJson = JSON.stringify(oldSnapshot);
  f.db.prepare("UPDATE quote_versions SET snapshot_json = ?, snapshot_hash = ? WHERE id = ?").run(oldJson, sha256(oldJson), current.id);
  assert.deepEqual((await api.request(f.salesA, route(current.id))).body.priceAdjustment, current.priceAdjustment);

  const newContract = await contractUpload();
  const choices = await api.request(f.salesA, `${newContract}/approved-quotes`);
  assert.equal(choices.body.items[0].versionId, current.id);
  assert.equal(choices.body.items[0].priceAdjusted, true);
  const referenced = await api.request(f.salesA, `${newContract}/submit`, "POST", { quoteVersionId: current.id });
  assert.equal(referenced.status, 200);
  assert.equal(referenced.body.quoteReference.amountCents, 9_000_000);
  assert.equal((await api.request(f.salesA, existingContract)).body.quoteReference.amountCents, 10_000_000);

  const raisedPdf = quoteBindingPdfFixture({ customer: customer.fullName, gross: "110,000.00" });
  const next = await adjust(current.id, {
    reason: "虚构商务涨价", amountCents: 11_000_000, pdf: raisedPdf
  });
  assert.equal(next.status, 201);
  assert.equal(next.body.finalDiscountCents, 11_000_000);
  assert.equal(next.body.priceAdjustment.previousVersionId, current.id);
  assert.equal(next.body.priceAdjustment.approvedVersionId, quote.id);
  const adjustmentHistory = next.body.versionHistory.find(item => item.id === current.id);
  assert.deepEqual(adjustmentHistory.priceAdjustment, current.priceAdjustment);
  assert.equal(adjustmentHistory.priceAdjustment.operator.displayName, f.salesA.displayName);
  assert.equal(adjustmentHistory.priceAdjustment.effectiveAt, current.lockedAt);
  assert.deepEqual(adjustmentHistory.approvals, []);
  assert.deepEqual(next.body.versionHistory.find(item => item.id === quote.id).approvals, before.approvals);
  assert.deepEqual(next.body.approvals, []);
  assert.deepEqual((await api.request(f.salesA, `/api/attachment-snapshots/${next.body.attachments.items[0].id}/download`)).body, raisedPdf);
  assert.equal((await api.request(f.salesA, `${newContract}/approved-quotes`)).body.items[0].versionId, next.body.id);
  assert.equal((await api.request(f.salesA, `${route(next.body.id)}/revise`, "POST", { reason: "虚构范围调整" })).body.status, "DRAFT");

  const legacyCreated = await api.request(f.salesA, "/api/quotes", "POST", sampleQuoteInput(customer.id, project.id));
  assert.equal(legacyCreated.status, 201);
  const legacy = legacyCreated.body;
  assert.equal(legacy.sourceKind, "SYSTEM");
  assert.equal((await api.request(f.salesA, `${route(legacy.id)}/submit`, "POST", { surveyReviewId })).status, 200);
  for (const actor of [f.manager, f.generalManager, f.vp]) {
    assert.equal((await api.request(actor, `${route(legacy.id)}/decision`, "POST", { decision: "APPROVED" })).status, 200);
  }
  const legacyBefore = (await api.request(f.salesA, route(legacy.id))).body;
  const legacyAdjusted = await adjust(legacy.id, { amountCents: 13_000_000 });
  assert.equal(legacyAdjusted.status, 201);
  assert.equal(legacyAdjusted.body.sourceKind, "UPLOADED");
  assert.equal(legacyAdjusted.body.finalDiscountCents, 13_000_000);
  assert.deepEqual(legacyAdjusted.body.approvals, []);
  const legacyAfter = (await api.request(f.salesA, route(legacy.id))).body;
  assert.equal(legacyAfter.snapshotHash, legacyBefore.snapshotHash);
  assert.deepEqual(legacyAfter.items, legacyBefore.items);
});

test("报价仅接受真实 PDF，新建和替换 Word 源文件均被拒绝", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-pdf-only-"));
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA], { storagePath, launchProfile: "CORE", dataMode: "TEST" });
  t.after(async () => { await api.close(); f.db.close(); fs.rmSync(storagePath, { recursive: true, force: true }); });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "PDF格式");
  const quote = (await api.request(f.salesA, "/api/uploaded-quotes", "POST", { customerId: customer.id, projectId: project.id, amountCents: 100000, researchContact: "虚构研发对接人", researchCostCents: 500000, researchPersonDaysHundredths: 1000 })).body;
  const pdf = quoteBindingPdfFixture({ customer: customer.fullName, gross: "1,000.00" });
  const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("虚构 Word 源文件")] }] }));
  const send = (name, bytes, targetKey = "", previous = null) => {
    const form = new FormData(); form.set("targetType", "QUOTE_VERSION"); form.set("targetId", quote.id); form.set("requestKey", randomUUID());
    form.set("bindingReviewConfirmed", "true");
    if (targetKey) form.set("targetKey", targetKey);
    if (previous) { form.set("attachmentId", previous.id); form.set("expectedCurrentVersionId", previous.currentVersionId); }
    form.set("file", new Blob([bytes]), name);
    return api.request(f.salesA, "/api/attachments/upload", "POST", form);
  };
  assert.equal((await send("报价.docx", docx)).status, 415);
  assert.equal((await send("伪装.pdf", docx)).status, 415);
  assert.notEqual((await send("损坏.pdf", Buffer.from("%PDF-1.4\n%%EOF\n"))).status, 201);
  assert.equal((await send("源文件.pdf", pdf, "QUOTE_WORD")).status, 415);
  const attached = await send("报价.pdf", pdf);
  assert.equal(attached.status, 201);
  assert.equal((await send("重复.pdf", pdf)).status, 409);
  const word = await send("源文件.docx", docx, "QUOTE_WORD");
  assert.equal(word.status, 415);
  assert.equal(word.body.error.code, "QUOTE_WORD_SOURCE_DISABLED");
  const preview = await api.request(f.salesA, `/api/attachments/${attached.body.id}/preview`);
  assert.match(preview.headers.get("content-type"), /application\/pdf/);
  assert.ok(preview.body.equals(pdf));
  const items = (await api.request(f.salesA, `/api/attachments?targetType=QUOTE_VERSION&targetId=${quote.id}`)).body.items;
  assert.equal(items.length, 1);
});

test("缺少 randomUUID 时上传表单仍能打开，上传失败重试复用请求标识", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const match = source.match(/async function openUploadedQuoteEditor\([\s\S]*?\n\}/);
  assert.ok(match);
  const projectHelpers = ["quoteProjectFields", "bindQuoteProjectFields", "resolveQuoteProject"].map(name => source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join("\n");
  const customer = { id: "customer", fullName: "虚构客户" };
  const version = { id: "quote", customer: { id: "customer" }, draftEtag: 0, attachments: { items: [] } };
  const fields = {
    "#uploaded-quote-project": { value: "project", addEventListener() {} },
    "#uploaded-quote-project-new": { hidden: true },
    "#uploaded-quote-research-days": { value: "12.5" },
    "#uploaded-quote-research-contact": { value: "虚构研发对接人" }, "#uploaded-quote-research-cost": { value: "5000.00" }, "#uploaded-quote-customer": { value: "customer", addEventListener() {} },
    "#uploaded-quote-amount": { value: "123,456.78" },
    "#uploaded-quote-file": { files: [new File(["虚构文件"], "报价.pdf")] }
  };
  const calls = [];
  let dialog;
  let failed = false;
  const context = vm.createContext({
    api: async (route, options = {}) => {
      calls.push({ route, options });
      if (route === "/api/customers") return { items: [customer] };
      if (route === "/api/projects") return { items: [{ id: "project", customerId: "customer" }] };
      if (route === "/api/uploaded-quotes/preflight") return { hasMismatch: false, needsReview: false };
      if (route === "/api/uploaded-quotes") return version;
      if (route === "/api/uploaded-quotes/quote") return version;
      if (route === "/api/quote-versions/quote") return version;
      if (route === "/api/attachments/upload") { if (!failed) { failed = true; throw new Error("模拟网络失败"); } return {}; }
      throw new Error(`意外请求 ${route}`);
    },
    document: { querySelector: selector => fields[selector] },
    openDialog: (title, html, options) => { dialog = { title, html, options }; },
    parseScaledDecimal: value => Math.round(Number(value.replaceAll(",", "")) * 100),
    escapeHtml: value => String(value), quoteBindingPanel: () => "", crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }, FormData,
    closeDialog() {}, showToast() {}, refreshQuoteContext: async () => {}
  });
  vm.runInContext(`${createClientId.toString()}\n${projectHelpers}\n${match[0]}`, context);
  await vm.runInContext("openUploadedQuoteEditor()", context);
  assert.match(dialog.html, /报价单含税总额/);
  assert.ok(dialog.html.indexOf('for="uploaded-quote-research-contact"') < dialog.html.indexOf('for="uploaded-quote-research-days"'));
  assert.ok(dialog.html.indexOf('for="uploaded-quote-research-days"') < dialog.html.indexOf('for="uploaded-quote-research-cost"'));
  assert.match(dialog.html, /id="uploaded-quote-research-cost"[^>]*aria-required="true"/);
  fields["#uploaded-quote-research-cost"].value = "  ";
  await assert.rejects(() => dialog.options.onSubmit(), /请填写研发成本/);
  assert.equal(calls.filter(call => call.route === "/api/uploaded-quotes/preflight").length, 0);
  fields["#uploaded-quote-research-cost"].value = "5000.00";
  assert.match(dialog.html, /id="uploaded-quote-research-days"[^>]*aria-required="true"/);
  fields["#uploaded-quote-research-days"].value = "  ";
  await assert.rejects(() => dialog.options.onSubmit(), /请填写研发人天/);
  assert.equal(calls.filter(call => call.route === "/api/uploaded-quotes/preflight").length, 0);
  fields["#uploaded-quote-research-days"].value = "12.5";
  assert.match(dialog.html, /accept="\.pdf,application\/pdf"/);
  assert.doesNotMatch(dialog.html, /accept="\.docx"|uploaded-quote-word|Word 源文件|Excel|XLSX/);
  for (const name of ["报价.xlsx", "报价.docx", "报价.doc"]) {
    fields["#uploaded-quote-file"].files = [new File(["虚构文件"], name)];
    await assert.rejects(() => dialog.options.onSubmit(), /请上传 PDF 报价单/);
  }
  assert.equal(calls.filter(call => call.route === "/api/uploaded-quotes").length, 0);
  fields["#uploaded-quote-file"].files = [new File(["虚构文件"], "报价.pdf")];
  await assert.rejects(() => dialog.options.onSubmit(), /模拟网络失败/);
  await dialog.options.onSubmit();
  assert.equal(calls.filter(call => call.route === "/api/uploaded-quotes").length, 1);
  assert.equal(calls.filter(call => call.route === "/api/attachments/upload").length, 2);
  const requestKeys = calls.filter(call => call.route === "/api/attachments/upload").map(call => call.options.body.get("requestKey"));
  assert.match(requestKeys[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(requestKeys[0], requestKeys[1]);
  const creates = calls.find(call => call.route === "/api/uploaded-quotes");
  assert.equal(JSON.parse(creates.options.body).amountCents, 12345678);
  assert.equal(JSON.parse(creates.options.body).researchPersonDaysHundredths, 1250);
  assert.equal(calls.find(call => call.route === "/api/attachments/upload").options.body.get("researchPersonDaysHundredths"), "1250");
});

test("价格状态不拦截上传，成功后不再提示金额校验", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const match = source.match(/async function openUploadedQuoteEditor\([\s\S]*?\n\}/);
  assert.ok(match);
  const projectHelpers = ["quoteProjectFields", "bindQuoteProjectFields", "resolveQuoteProject"].map(name => source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join("\n");
  const fields = {
    "#uploaded-quote-project": { value: "project", addEventListener() {} },
    "#uploaded-quote-project-new": { hidden: true },
    "#uploaded-quote-research-days": { value: "1.00" },
    "#uploaded-quote-research-contact": { value: "虚构研发对接人" }, "#uploaded-quote-research-cost": { value: "5000.00" }, "#uploaded-quote-customer": { value: "customer", addEventListener() {} }, "#uploaded-quote-amount": { value: "100.00" },
    "#uploaded-quote-file": { files: [new File(["虚构文件"], "报价.pdf")] },
    "#uploaded-binding-result": { innerHTML: "" }, "#uploaded-binding-confirm": { checked: false }
  };
  let dialog, created = 0, toast = "", amountStatus;
  const version = { id: "quote", customer: { id: "customer" }, draftEtag: 0, attachments: { items: [] } };
  const context = vm.createContext({
    api: async route => {
      if (route === "/api/customers") return { items: [{ id: "customer", fullName: "虚构客户" }] };
      if (route === "/api/projects") return { items: [{ id: "project", customerId: "customer" }] };
      if (route === "/api/uploaded-quotes/preflight") return { hasMismatch: amountStatus === "MISMATCH", needsReview: amountStatus === "UNRECOGNIZED", customer: { status: "MATCH" }, amount: { status: amountStatus }, fixedFields: { errorCount: 0 } };
      if (route === "/api/uploaded-quotes") { created++; return version; }
      if (route === "/api/attachments/upload") return {};
      if (route === "/api/quote-versions/quote") return version;
      throw new Error(`意外请求 ${route}`);
    },
    document: { querySelector: selector => fields[selector] }, openDialog: (_title, _html, options) => { dialog = options; },
    quoteBindingPanel: () => "", parseScaledDecimal: value => Math.round(Number(value) * 100), escapeHtml: String,
    createClientId, FormData, closeDialog() {}, showToast(value) { toast = value; }, refreshQuoteContext: async () => {}
  });
  vm.runInContext(projectHelpers + "\n" + match[0], context);
  for (const status of ["MISMATCH", "UNRECOGNIZED", "NOT_CHECKED"]) {
    amountStatus = status;
    await vm.runInContext("openUploadedQuoteEditor()", context);
    await dialog.onSubmit();
    assert.equal(toast, "报价已上传，可发送审批");
  }
  assert.equal(created, 3);
});

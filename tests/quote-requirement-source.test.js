import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";
import { quoteBindingPdfFixture, quotePdfFixture } from "./pdf-fixtures.js";
import { createQuote } from "../server/quote-service.js";
import { createProject } from "../server/customer-activity-service.js";
import { sha256 } from "../server/security.js";

test("简单新增需求使用报价单送完整三级审批，无需调研，调价和合同引用保留需求依据", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-quote-requirements-"));
  const api = await startTestApi(f.db, f.admin, [f.salesA, f.salesB, f.manager, f.generalManager, f.vp],
    { storagePath, dataMode: "TEST", launchProfile: "CORE" });
  t.after(async () => {
    await api.close(); f.db.close();
    assert.ok(path.resolve(storagePath).startsWith(path.join(path.resolve(os.tmpdir()), "hh-quote-requirements-")));
    fs.rmSync(storagePath, { recursive: true, force: true });
  });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "简单需求");
  const destination = createProject(f.db, f.salesA, customer.id, { name: "虚构新增需求项目" });
  const created = await api.request(f.salesA, "/api/uploaded-quotes", "POST", {
    customerId: customer.id, projectId: project.id, amountCents: 1_200_000,
    researchContact: "虚构研发", researchCostCents: 100_000, researchPersonDaysHundredths: 100
  });
  assert.equal(created.status, 201);
  const quote = created.body;
  const route = `/api/quote-versions/${quote.id}`;
  const simple = { requirementSource: "QUOTE_DOCUMENT" };
  assert.equal((await api.request(f.salesA, `${route}/submit`, "POST", simple)).body.error.code, "UPLOADED_QUOTE_SOURCE_REQUIRED");
  const pdf = quotePdfFixture([
    "软件报价单", `客户：${customer.fullName}`, "日期：2026-12-05",
    "新增需求：生产记录列表增加设备筛选和导出。", "需求明细：支持按设备筛选，导出字段与列表一致。",
    "含税总额：12,000.00", "开户行：虚构银行", "账号：100000000000",
    "报价人：测试售前", "手机：13000000000", "邮箱：sales@example.invalid"
  ]);
  const upload = async bytes => {
    const form = new FormData();
    form.set("targetType", "QUOTE_VERSION"); form.set("targetId", quote.id);
    form.set("file", new Blob([bytes]), "简单新增需求.pdf");
    return api.request(f.salesA, "/api/attachments/upload", "POST", form);
  };
  assert.equal((await upload(quoteBindingPdfFixture({ customer: "其他客户" }))).body.error.code, "QUOTE_BINDING_MISMATCH");
  assert.equal((await upload(quoteBindingPdfFixture({ customer: customer.fullName, omit: ["开户行"] }))).body.error.code, "QUOTE_FIXED_FIELDS_REQUIRED");
  assert.equal((await upload(pdf)).status, 201);
  assert.equal((await api.request(f.salesA, `${route}/submit`, "POST", {})).body.error.code, "QUOTE_SURVEY_REVIEW_REQUIRED");
  for (const requirementSource of ["", null, "OTHER"]) {
    assert.equal((await api.request(f.salesA, `${route}/submit`, "POST", { requirementSource })).body.error.code, "QUOTE_REQUIREMENT_SOURCE_INVALID");
  }
  assert.equal((await api.request(f.salesB, `${route}/submit`, "POST", simple)).status, 404);
  assert.equal((await api.request(f.salesA, route)).body.status, "DRAFT");
  const legacy = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${legacy.id}/submit`, "POST", simple)).body.error.code, "QUOTE_REQUIREMENT_SOURCE_INVALID");

  const beforeMove = (await api.request(f.salesA, route)).body;
  const moved = await api.request(f.salesA, `/api/uploaded-quotes/${quote.id}`, "PATCH", {
    projectId: destination.id, amountCents: beforeMove.finalDiscountCents, expectedDraftEtag: beforeMove.draftEtag
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.project.id, destination.id);
  assert.deepEqual(moved.body.attachments, beforeMove.attachments);
  const sent = await api.request(f.salesA, `${route}/submit`, "POST", simple);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.status, "PENDING_MANAGER");
  assert.equal(sent.body.requirementSource, "QUOTE_DOCUMENT");
  assert.equal(sent.body.surveyReview, null);
  const locked = f.db.prepare("SELECT snapshot_json, snapshot_hash FROM quote_versions WHERE id = ?").get(quote.id);
  const snapshot = JSON.parse(locked.snapshot_json);
  assert.equal(snapshot.project.id, destination.id);
  assert.equal(snapshot.requirementSource, "QUOTE_DOCUMENT");
  assert.equal(snapshot.surveyReview, null);
  assert.equal(snapshot.uploadedSource.sha256, sha256(pdf));
  assert.equal(sha256(locked.snapshot_json), locked.snapshot_hash);
  assert.equal((await api.request(f.vp, `${route}/decision`, "POST", { decision: "APPROVED" })).status, 403);
  for (const actor of [f.manager, f.generalManager, f.vp]) {
    const pending = await api.request(actor, route);
    assert.equal(pending.body.requirementSource, "QUOTE_DOCUMENT");
    const decision = await api.request(actor, `${route}/decision`, "POST", { decision: "APPROVED" });
    assert.equal(decision.status, 200, JSON.stringify(decision.body));
  }
  const approved = (await api.request(f.salesA, route)).body;
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.approvals.length, 3);
  const form = new FormData();
  form.set("reason", "虚构商务调价"); form.set("amountCents", "1100000");
  form.set("file", new Blob([quoteBindingPdfFixture({ customer: customer.fullName, gross: "11,000.00" })]), "调价.pdf");
  const adjusted = await api.request(f.salesA, `${route}/price-adjustment`, "POST", form);
  assert.equal(adjusted.status, 201, JSON.stringify(adjusted.body));
  assert.equal(adjusted.body.status, "APPROVED");
  assert.equal(adjusted.body.requirementSource, "QUOTE_DOCUMENT");
  assert.equal(adjusted.body.surveyReview, null);
  assert.deepEqual(adjusted.body.approvals, []);
  assert.equal((await api.request(f.salesA, route)).body.snapshotHash, locked.snapshot_hash);
  const contractFile = new FormData();
  contractFile.set("customerId", customer.id); contractFile.set("projectId", destination.id);
  contractFile.set("file", new Blob([quotePdfFixture(["虚构合同原件"])]), "虚构合同.pdf");
  const contract = await api.request(f.salesA, "/api/uploaded-contracts", "POST", contractFile);
  assert.equal(contract.status, 201, JSON.stringify(contract.body));
  const contractSent = await api.request(f.salesA, `/api/uploaded-contracts/${contract.body.id}/submit`, "POST", { quoteVersionId: adjusted.body.id });
  assert.equal(contractSent.status, 200, JSON.stringify(contractSent.body));
  assert.equal(contractSent.body.quoteReference.versionId, adjusted.body.id);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM survey_records").get().n, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM survey_feasibility_reviews").get().n, 0);
});

const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const functions = names => names.map(name => {
  const fn = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))?.[0];
  assert.ok(fn, name);
  return fn;
}).join("\n");

test("无调研时提交窗口可以选择报价单需求，切回调研时仍校验评审及前置条件", async () => {
  const elements = Object.fromEntries(["quote-requirement-source", "quote-survey-fields", "quote-document-requirements", "quote-survey-review",
    "quote-survey-conditions", "quote-survey-condition-text", "quote-survey-conditions-confirmed", "quote-survey-legacy-project", "quote-survey-legacy-confirmed"]
    .map(id => [id, { value: "", hidden: false, checked: false, addEventListener(_event, handler) { this.change = handler; } }]));
  elements["quote-requirement-source"].value = "SURVEY_REVIEW";
  let dialog;
  const requests = [];
  const context = vm.createContext({
    document: { querySelector: selector => elements[selector.slice(1)] || null },
    api: async (route, init) => { if (init) requests.push({ route, body: JSON.parse(init.body) }); return { binding: null }; },
    openDialog: (_title, html, options) => { dialog = { html, options }; },
    quotePaperContent: () => "PDF原件", quoteBindingPanel: () => "", quoteHandoffSection: () => "", quoteApprovalTimeline: () => "", quotePreviewOptions: () => ({ maximizable: true }),
    closeDialog() {}, showToast() {}, refreshQuoteContext: async () => {},
    formatTime: () => "测试时间", surveyReviewLabels: { CONDITIONAL: "有条件可行" }
  });
  vm.runInContext(functions(["escapeHtml", "quoteSurveyReviewSelector", "bindQuoteSurveyReviewSelector", "selectedQuoteSurveyReview", "openUploadedQuoteSubmitDialog"]), context);
  await vm.runInContext('openUploadedQuoteSubmitDialog({id:"quote"}, [])', context);
  assert.match(dialog.html, /新增需求，详细需求已在报价单中说明/);
  assert.doesNotMatch(dialog.html, /简单新增需求/);
  assert.equal(typeof dialog.options.onSubmit, "function");
  await assert.rejects(dialog.options.onSubmit(), /请选择覆盖本次报价范围的技术评审/);
  elements["quote-requirement-source"].value = "QUOTE_DOCUMENT";
  elements["quote-requirement-source"].change();
  assert.equal(elements["quote-survey-fields"].hidden, true);
  assert.equal(elements["quote-document-requirements"].hidden, false);
  await dialog.options.onSubmit();
  assert.deepEqual(requests[0], { route: "/api/quote-versions/quote/submit", body: { requirementSource: "QUOTE_DOCUMENT" } });

  context.reviews = [{ id: "review", result: "CONDITIONAL", conditions: "接口文档已提供" }];
  vm.runInContext("bindQuoteSurveyReviewSelector(reviews)", context);
  elements["quote-requirement-source"].value = "SURVEY_REVIEW";
  elements["quote-requirement-source"].change();
  assert.equal(elements["quote-survey-fields"].hidden, false);
  assert.equal(elements["quote-document-requirements"].hidden, true);
  elements["quote-survey-review"].value = "review";
  elements["quote-survey-review"].change();
  assert.throws(() => vm.runInContext("selectedQuoteSurveyReview(reviews)", context), /前置条件已落实/);
  elements["quote-survey-conditions-confirmed"].checked = true;
  assert.equal(vm.runInContext("selectedQuoteSurveyReview(reviews).surveyReviewId", context), "review");
});

test("合同查看展示锁定报价的需求依据，不把其他调研当成这次报价的评审", async () => {
  const routes = [];
  const context = vm.createContext({
    api: async route => { routes.push(route); return { id: "quoted-version", customer: { id: "customer" }, requirementSource: "QUOTE_DOCUMENT", surveyReview: null }; },
    formatMoney: () => "¥12,000.00"
  });
  vm.runInContext(functions(["escapeHtml", "contractReferencePanel", "uploadedContractReferences"]), context);
  const html = await vm.runInContext('uploadedContractReferences({customer:{id:"customer"},quoteReference:{versionId:"quoted-version",quoteNumber:"BJ-TEST",versionLabel:"V1.0"}})', context);
  assert.match(html, /需求依据[\s\S]*新增需求/);
  assert.match(html, /data-quote-view="quoted-version"/);
  assert.doesNotMatch(html, /未记录关联调研|data-survey-review-open/);
  assert.deepEqual(routes, ["/api/quote-versions/quoted-version"]);
});

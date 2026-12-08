import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import ExcelJS from "exceljs";
import { Document, Packer, Paragraph } from "docx";
import { createApp } from "../server/app.js";
import { createUser, resetUserPassword } from "../server/auth-service.js";
import { uploadContractTemplate, publishContractTemplate } from "../server/contract-template-service.js";
import { createContact, createFollowup } from "../server/customer-activity-service.js";
import { createQuote, createUploadedQuote, decideQuote } from "../server/quote-service.js";
import { uploadAttachment } from "../server/attachment-service.js";
import { uploadContractVersion } from "../server/uploaded-contract-service.js";
import { createTemplate } from "../server/template-center-service.js";
import { createTemplateCategory } from "../server/template-category-service.js";
import { createSurveyRecord } from "../server/survey-record-service.js";
import { initializeBackupStatusStore } from "../server/backup-status-service.js";
import { createReminder } from "../server/reminder-service.js";
import { createSurveyTemplateDraft } from "../server/survey-template-service.js";
import { runAutomaticQuoteReview } from "../server/quote-review-service.js";
import { MUNICH_VISIT_FIELDS } from "../server/visit-import-parser.js";
import { seedDemoData } from "./seed-demo-data.js";
import { seedDemoSurveyReview, submitDemoQuote } from "./demo-survey-review.js";
import { setupBase, addCustomerAndProject, completeResetLogin, sampleQuoteInput } from "../tests/test-utils.js";
import { quoteBindingPdfFixture } from "../tests/pdf-fixtures.js";
import { syntheticProductionTemplateBuffer } from "../tests/contract-template-fixture.js";

// Every write is confined to a fresh in-memory database and temporary attachment directory.
// The test-only module instrumentation is served by this process; web/app.js is never rewritten.
const repository = fileURLToPath(new URL("..", import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hh-ui-workflows-"));
const config = { storagePath: path.join(temp, "storage"), dataMode: "TEST", secureCookie: false, sessionHours: 1, mail: { enabled: false } };
const f = setupBase();
initializeBackupStatusStore(f.db);
const servers = [];
const results = [], runtimeErrors = [], httpErrors = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const password = () => `${randomUUID()}Aa1!`;
let chrome, socket, currentCase = "bootstrap", callId = 0, completed = false;
const callbacks = new Map();
const appSource = fs.readFileSync(path.join(repository, "web", "app.js"), "utf8");
const functionNames = [...appSource.matchAll(/^(?:async )?function (\w+)\(/gm)].map(match => match[1]);
const instrumentation = `
const originalDialogForTest = openDialog;
globalThis.__ui = { functions: {${functionNames.join(",")}}, state, pending: 0, apiPending: 0, outcomes: [] };
const originalApiForTest = api;
api = async function(...args) { __ui.apiPending++; try { return await originalApiForTest(...args); } finally { __ui.apiPending--; } };
openDialog = function(title, body, options = {}) {
  const submit = options.onSubmit;
  const wrapped = !submit ? options : { ...options, onSubmit: async (...args) => {
    __ui.pending++;
    try { const result = await submit(...args); __ui.outcomes.push({ title, ok: true }); return result; }
    catch (error) { __ui.outcomes.push({ title, ok: false, name: error.name, message: error.message }); throw error; }
    finally { __ui.pending--; }
  }};
  return originalDialogForTest(title, body, wrapped);
};
`;
const technical = /Cannot (?:read|set)|is not (?:a function|iterable)|is not defined|Invalid time value|Unexpected token|Failed to fetch/i;
const sessionFor = actor => {
  const temporary = password();
  resetUserPassword(f.db, f.admin, actor.id, temporary);
  return completeResetLogin(f.db, actor.username, temporary);
};

function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++callId;
    const timer = setTimeout(() => { callbacks.delete(id); reject(new Error(`浏览器命令超时: ${method}`)); }, 20000);
    callbacks.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
async function wait(expression, label = "页面状态", timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await evaluate(expression)) return; await pause(60); }
  throw new Error(`${label}等待超时`);
}
const invoke = (name, ...args) => evaluate(`__ui.functions[${JSON.stringify(name)}](...${JSON.stringify(args)})`);
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const set = (selector, value) => evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); if (!field) throw new Error('缺少字段: ' + ${JSON.stringify(selector)}); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const textOf = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent || ''`);
async function attach(selector, filename, buffer) {
  const target = path.join(temp, filename);
  fs.writeFileSync(target, buffer);
  const { root } = await cdp("DOM.getDocument");
  const input = await cdp("DOM.querySelector", { nodeId: root.nodeId, selector });
  assert.ok(input.nodeId, `缺少文件输入: ${selector}`);
  await cdp("DOM.setFileInputFiles", { nodeId: input.nodeId, files: [target] });
}
async function assertHealthy() {
  const issues = await evaluate(`__ui.outcomes.filter(item => !item.ok && (${technical}.test(item.message) || ['TypeError','ReferenceError','RangeError','SyntaxError'].includes(item.name)))`);
  assert.deepEqual(issues, [], "表单出现程序异常");
  const duplicates = await evaluate(`(() => {const ids = [...document.querySelectorAll('[id]')].map(el=>el.id); return [...new Set(ids.filter((id, index)=>ids.indexOf(id)!==index))];})()`);
  assert.deepEqual(duplicates, [], "页面存在重复 ID");
  assert.equal(runtimeErrors.filter(item => item.case === currentCase).length, 0, "页面出现未处理异常");
  assert.equal(httpErrors.filter(item => item.case === currentCase).length, 0, "页面接口返回服务器错误");
}
async function check(label, operation, details = {}) {
  currentCase = label;
  try {
    await evaluate("__ui.outcomes = []");
    await operation();
    await assertHealthy();
    results.push({ label, ...details, ok: true });
  } catch (error) {
    results.push({ label, ...details, ok: false, error: error.message });
    process.stdout.write(`FAIL ${label}: ${error.message.split("\n")[0]}\n`);
  } finally {
    await invoke("closeAllDialogs").catch(() => {});
  }
}
async function openForm(name, ...args) {
  await invoke(name, ...args);
  await wait("Boolean(document.querySelector('[role=dialog]'))", name);
  await assertHealthy();
}
async function submit(expect = null) {
  const start = await evaluate("__ui.outcomes.length");
  assert.equal(await evaluate("Boolean(document.querySelector('#dialog-submit'))"), true, `没有提交按钮: ${await textOf('.dialog-head h2')}`);
  await click("#dialog-submit");
  await wait(`__ui.pending === 0 && __ui.outcomes.length > ${start}`, "表单提交");
  await assertHealthy();
  const result = await evaluate("__ui.outcomes.at(-1)");
  if (expect === true) assert.equal(result.ok, true, result.message);
  else if (expect instanceof RegExp) { assert.equal(result.ok, false, "必填校验未阻止提交"); assert.match(result.message, expect); }
  return result;
}
async function login(base, actor, session) {
  await cdp("Network.setCookie", { name: "hh_session", value: session.token, url: base });
  await cdp("Page.navigate", { url: base });
  await wait(`Boolean(globalThis.__ui && __ui.state.user?.id === ${JSON.stringify(actor.id)} && document.querySelector('#nav'))`, "切换测试账号");
  await wait("!document.querySelector('#content > .empty')?.textContent.includes('正在加载')", "初始页面");
}
async function navigation(base, actor, session, profile, dataset) {
  await login(base, actor, session);
  const pages = await evaluate("[...document.querySelectorAll('#nav [data-page]')].map(button=>button.dataset.page)");
  for (const page of pages) {
    await check(`${profile}/${dataset}/${actor.role}-${actor.positionCode || ''}/${page}`, async () => {
      await invoke("go", page);
      assert.equal(await evaluate("__ui.state.page"), page);
      const filterSelectors = await evaluate(`['search-customers','reset-customer-filters','apply-quote-filters','reset-quote-filters','apply-uploaded-contract-filters','reset-uploaded-contract-filters','search-sop','reset-sop'].filter(action=>document.querySelector('[data-action="'+action+'"]')).map(action=>'[data-action="'+action+'"]')`);
      if (await evaluate("Boolean(document.querySelector('[data-tc=filter]'))")) filterSelectors.push('[data-tc="filter"]','[data-tc="reset-filter"]');
      for (const selector of filterSelectors) { await click(selector); await wait('__ui.apiPending === 0','页面查询/重置'); }
      if (await evaluate("Boolean(document.querySelector('[data-survey-record-filters]'))")) {
        await evaluate("document.querySelector('[data-survey-record-filters]').requestSubmit()"); await wait('__ui.apiPending === 0','调研筛选');
      }
      const error = await textOf("#content .notice.danger");
      assert.equal(error, "", error);
      assert.equal(await evaluate("document.querySelector('#content').textContent.trim().length > 0"), true);
    }, { type: "navigation", profile, page, role: actor.role, dataset });
  }
}

try {
  for (const profile of ["CORE", "FULL"]) {
    const app = express();
    app.get("/app.js", (_req, res) => res.type("text/javascript").send(appSource + instrumentation));
    app.use(createApp({ db: f.db, config: { ...config, launchProfile: profile } }));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    servers.push({ server, profile, url: `http://127.0.0.1:${server.address().port}` });
  }
  const candidates = [process.env.UI_TEST_BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].filter(Boolean);
  const executable = candidates.find(candidate => fs.existsSync(candidate));
  assert.ok(executable, "未找到 Chrome/Edge；通过 UI_TEST_BROWSER 指定浏览器可执行文件");
  const profile = path.join(temp, "browser");
  chrome = spawn(executable, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let count = 0; count < 100 && !fs.existsSync(portFile); count++) await pause(100);
  assert.ok(fs.existsSync(portFile), "隔离浏览器未启动");
  const port = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]);
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(pages.find(item => item.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") runtimeErrors.push({ case: currentCase, text: message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text });
    if (message.method === "Network.responseReceived" && message.params.response.status >= 500) httpErrors.push({ case: currentCase, status: message.params.response.status, path: new URL(message.params.response.url).pathname });
    const entry = callbacks.get(message.id);
    if (!entry) return;
    clearTimeout(entry.timer); callbacks.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
  };
  await cdp("Page.enable"); await cdp("Runtime.enable"); await cdp("Network.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const adminSession = sessionFor(f.admin), ownerSession = sessionFor(f.salesA), managerSession = sessionFor(f.manager), gmSession = sessionFor(f.generalManager), vpSession = sessionFor(f.vp);
  for (const endpoint of servers) for (const [actor, session] of [[f.admin, adminSession], [f.salesA, ownerSession], [f.manager, managerSession], [f.generalManager, gmSession], [f.vp, vpSession]]) await navigation(endpoint.url, actor, session, endpoint.profile, "empty");

  const template = await uploadContractTemplate(f.db, config, f.admin, { originalname: "虚构合同模板.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: await syntheticProductionTemplateBuffer() }, "UI-AUDIT-1");
  await publishContractTemplate(f.db, config, f.admin, template.id);
  await seedDemoData({ db: f.db, config, admin: f.admin });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "页面检查");
  const contact = createContact(f.db, f.salesA, customer.id, { name: "虚构检查联系人" });
  const followup = createFollowup(f.db, f.salesA, customer.id, { method: "MEETING", occurredAt: new Date().toISOString(), content: "虚构沟通内容", nextAction: "虚构下一步" }).followup;
  const record = await createSurveyRecord(f.db, config, f.salesA, { customerId: customer.id, projectId: project.id, surveyedOn: "2026-12-08", conclusion: "虚构调研结论" }, [{ originalname: "虚构调研.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("虚构调研附件")] }] })) }]);
  const reviewId = seedDemoSurveyReview(f.db, f.salesA, customer.id, config, project.id);
  const approved = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
  submitDemoQuote(f.db, f.salesA, approved.id, {}, config);
  for (const reviewer of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, reviewer, approved.id, { decision: "APPROVED", comment: "虚构审批" });
  const pdf = quoteBindingPdfFixture({ customer: customer.fullName });
  const uploaded = createUploadedQuote(f.db, f.salesA, { customerId: customer.id, projectId: project.id, amountCents: 10000000, researchContact: "虚构研发", researchCostCents: 0, researchPersonDaysHundredths: 0 });
  await uploadAttachment(f.db, config, f.salesA, { targetType: "QUOTE_VERSION", targetId: uploaded.id }, { originalname: "虚构报价.pdf", mimetype: "application/pdf", buffer: pdf });
  const uploadedApproved = createUploadedQuote(f.db, f.salesA, { customerId: customer.id, projectId: project.id, amountCents: 10000000, researchContact: "虚构研发", researchCostCents: 0, researchPersonDaysHundredths: 0 });
  await uploadAttachment(f.db, config, f.salesA, { targetType: "QUOTE_VERSION", targetId: uploadedApproved.id }, { originalname: "虚构已批准报价.pdf", mimetype: "application/pdf", buffer: pdf });
  const automaticReview = await runAutomaticQuoteReview(f.db, config, f.salesA, uploadedApproved.id);
  submitDemoQuote(f.db, f.salesA, uploadedApproved.id, { amountConfirmed: true, reviewId: automaticReview.id, reviewConfirmed: false }, config);
  for (const reviewer of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, reviewer, uploadedApproved.id, { decision: "APPROVED", comment: "虚构审批" });
  const legacyDraft = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
  const contract = await uploadContractVersion(f.db, config, f.salesA, { customerId: customer.id, projectId: project.id }, { originalname: "虚构合同.pdf", mimetype: "application/pdf", buffer: pdf });
  const reminder = createReminder(f.db, f.salesA, { customerId: customer.id, title: "虚构待办", remindAt: new Date(Date.now() + 86400000).toISOString(), priority: "MEDIUM" });
  const firstSurveyTemplate = f.db.prepare("SELECT id FROM survey_templates WHERE is_active = 1 LIMIT 1").get();
  const draftTemplate = createSurveyTemplateDraft(f.db, f.admin, { code: "UI-AUDIT-SURVEY", version: "1.0", name: "虚构调研模板", baseTemplateId: firstSurveyTemplate.id });
  createTemplateCategory(f.db, f.admin, { value: "页面测试" });
  const centerTemplate = await createTemplate(f.db, config, f.admin, { name: "虚构测试模板", category: "页面测试", description: "页面检查", publishMode: "DIRECT" }, { originalname: "虚构模板.pdf", mimetype: "application/pdf", buffer: pdf });
  for (const endpoint of servers) for (const [actor, session] of [[f.admin, adminSession], [f.salesA, ownerSession], [f.manager, managerSession], [f.generalManager, gmSession], [f.vp, vpSession]]) await navigation(endpoint.url, actor, session, endpoint.profile, "populated");
  process.stdout.write(`页面导航检查完成: ${results.length} 项\n`);

  // Dialog and workflow cases are appended below; they use the real DOM and submission handlers.
  const core = servers.find(item => item.profile === "CORE").url;
  const full = servers.find(item => item.profile === "FULL").url;
  await login(core, f.salesA, ownerSession);
  await check("CORE/客户新增必填与保存", async () => {
    await openForm("openCustomerDialog"); await submit(/客户全称/);
    for (const [id, value] of Object.entries({ name: "虚构页面新增客户", "registered-on": "2026-12-08", relationship: "POTENTIAL", source: "演示-销售推荐", type: "演示-新客户", province: "广东省", city: "广州市", need: "虚构需求" })) await set(`#customer-new-${id}`, value);
    await click('input[name="customer-new-industry"][value="通讯线缆"]');
    await submit(true);
  }, { type: "workflow" });
  await check("CORE/客户编辑", async () => { await openForm("openCustomerEditDialog", customer.id); await submit(true); }, { type: "form" });
  await check("CORE/联系人新增编辑", async () => {
    await openForm("openContactDialog", customer.id); await submit();
    await set("#contact-name", "虚构新增联系人"); await submit(true);
    await openForm("openContactDialog", customer.id, contact.id); await submit(true);
  }, { type: "workflow" });
  await check("CORE/项目新增编辑", async () => {
    await openForm("openProjectDialog", customer.id); await submit(/项目名称/);
    await set("#project-name", "虚构新增项目"); await submit(true);
    await openForm("openProjectDialog", customer.id, project.id); await submit(true);
  }, { type: "workflow" });
  await check("CORE/跟进新增", async () => {
    await openForm("openCoreFollowupDialog", customer.id); await submit(/沟通方式/);
    await click('input[name="followup-method"][value="ONLINE"]'); await submit(/沟通要点/);
    await set("#followup-content", "虚构跟进内容"); await submit(true);
  }, { type: "workflow" });
  await check("CORE/调研新增编辑", async () => {
    await evaluate(`__ui.functions.openSurveyRecordForm(document.querySelector('#content'), {customerId:${JSON.stringify(customer.id)}})`);
    assert.equal(await evaluate("Boolean(document.querySelector('#dialog-submit'))"), true, "新建调研表单缺少提交按钮");
    await submit();
    await set("#survey-record-project", project.id); await set("#survey-record-date", "2026-12-08"); await set("#survey-record-conclusion", "虚构新增调研结论"); await submit(true);
    await evaluate(`__ui.functions.openSurveyRecordForm(document.querySelector('#content'), {id:${JSON.stringify(record.id)}})`);
    assert.equal(await evaluate("Boolean(document.querySelector('#dialog-submit'))"), true, "编辑调研表单缺少提交按钮");
    await submit(true);
  }, { type: "workflow" });
  await check("CORE/报价上传必填与重传", async () => { await openForm("openUploadedQuoteEditor", null, customer.id); await submit(/报价单含税总额/); await set('#uploaded-quote-amount', '100000'); await submit(/研发对接人/); await invoke("closeAllDialogs"); await openForm("openUploadedQuoteEditor", uploaded.id); await submit(/PDF 报价单/); }, { type: "form" });
  await check("CORE/报价查看和送审", async () => { await openForm("openQuoteView", uploaded.id); await invoke("closeAllDialogs"); await openForm("openQuoteSubmitDialog", uploaded.id); }, { type: "form" });
  await check("CORE/历史报价检查入口", async () => { await openForm('openQuoteDocumentReview',uploaded.id); await submit(); }, {type:'form'});
  await check("CORE/合同上传与重传", async () => { await openForm("openUploadedContractEditor", customer.id); await submit(/合同文件/); await invoke("closeAllDialogs"); await openForm("openUploadedContractEditor", null, contract.id); await submit(/合同文件/); }, { type: "form" });
  await check("CORE/合同归属送审查看", async () => { await openForm("openUploadedContractProject", contract.id); await submit(true); await openForm("openUploadedContractSubmit", contract.id); await invoke("closeAllDialogs"); await openForm("openUploadedContractView", contract.id); }, { type: "form" });
  await check("CORE/个人资料", async () => { await openForm("openProfileDialog"); await submit(); await set("#profile-phone", "13000000000"); await set("#profile-email", "ui@example.invalid"); await submit(true); }, { type: "form" });

  // More cases are kept in this file so that the coverage remains repeatable after field changes.
  await login(full, f.salesA, ownerSession);
  await check("FULL/新增跟进日期与下一步", async () => { await openForm("openFollowupDialog", customer.id); await set("#followup-time", ""); await submit(); }, { type: "form" });
  await check("FULL/纠正跟进空时间", async () => { await openForm("openFollowupDialog", customer.id, followup.id); await set("#followup-time", ""); await submit(); }, { type: "form" });
  await check("FULL/提醒必填与保存", async () => { await openForm("openReminderDialog", customer.id); await submit(); }, { type: "form" });
  await check("FULL/旧报价编辑", async () => { await openForm("openQuoteEditor", legacyDraft.id); await submit(true); }, { type: "form" });
  await check("FULL/跟进填写保存和纠正", async () => {
    await openForm("openFollowupDialog", customer.id); await set('#followup-content', '虚构完整沟通'); await set('#followup-next', '虚构下一步'); await submit(true);
    await openForm("openFollowupDialog", customer.id, followup.id); await set('#followup-change-reason', '虚构纠正原因'); await submit(true);
  }, { type: "workflow" });
  await check("FULL/提醒填写保存与延期", async () => {
    await openForm("openReminderDialog", customer.id); await set('#reminder-title', '虚构新增提醒'); await set('#reminder-time', '2030-01-01T10:00'); await submit(true);
    await openForm("openPostponeDialog", reminder.id, 'SELF'); await submit(); await set('#postpone-time', '2030-01-02T10:00'); await submit(true);
  }, { type: "workflow" });
  await check("FULL/提醒处理和历史", async () => {
    await openForm("openReminderHistory", reminder.id); await invoke('closeAllDialogs');
    await openForm("openReminderResolutionDialog", reminder.id, 'CANCEL', customer.id); await submit(/处理原因/); await set('#reminder-resolution-reason', '虚构取消原因'); await submit(true);
  }, { type: "workflow" });
  await check("FULL/软件调研新增填写历史和完成", async () => {
    await openForm('openNewSurveyDialog', customer.id); await set('#survey-title', '虚构新增软件调研'); await set('#survey-project', project.id); await submit(true);
    const surveyId = f.db.prepare("SELECT id FROM surveys WHERE title = '虚构新增软件调研'").get().id;
    await invoke('closeAllDialogs'); await openForm('openSurveyEditor', surveyId); await submit(true);
    await invoke('closeAllDialogs'); await openForm('openSurveyHistory', surveyId); await invoke('closeAllDialogs');
    await openForm('openSurveyCompleteDialog', surveyId); await submit(/必填/);
  }, { type: "workflow" });

  await login(core, f.salesA, ownerSession);
  await check("CORE/客户档案全部标签及阶段下拉", async () => {
    await openForm('openCustomerDetail', customer.id);
    const tabs = await evaluate("[...document.querySelectorAll('[role=tab][data-customer-tab]')].map(el=>el.dataset.customerTab)");
    for (const key of tabs) { await invoke('activateCustomerTab', key); await assertHealthy(); }
    await invoke('activateCustomerTab', 'projects');
    await set(`[data-project-id="${project.id}"] [data-project-stage-select]`, '现场调研');
    await wait(`document.querySelector('[data-project-id="${project.id}"] [data-project-stage-select]').dataset.currentStage === '现场调研'`);
  }, { type: 'workflow' });
  await check("CORE/跟进汇总筛选", async () => {
    await invoke('go', 'customers'); await click('[data-customer-management-tab="followups"]'); await wait("Boolean(document.querySelector('#followup-summary-results'))");
    await assertHealthy();
  }, { type: 'navigation', page: 'followup-summary' });
  await check("CORE/上传报价完整保存", async () => {
    await openForm('openUploadedQuoteEditor', null, customer.id); await set('#uploaded-quote-project', project.id); await set('#uploaded-quote-amount', '100000');
    await set('#uploaded-quote-research-contact', '虚构研发'); await set('#uploaded-quote-research-days', '0'); await set('#uploaded-quote-research-cost', '0');
    await attach('#uploaded-quote-file', 'upload.pdf', pdf); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/调价必填与完整保存", async () => {
    await openForm('openApprovedQuoteRevisionDialog', uploadedApproved.id); await submit(/调价原因/);
    await set('#quote-revision-reason', '虚构调价原因'); await set('#quote-adjustment-amount', '90000');
    await attach('#quote-adjustment-pdf', 'adjustment.pdf', quoteBindingPdfFixture({ customer: customer.fullName, gross: '90,000.00' })); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/报价选择需求依据送审", async () => {
    await openForm('openQuoteSubmitDialog', uploaded.id); await submit(); await set('#quote-requirement-source', 'QUOTE_DOCUMENT'); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/合同文件完整上传和送审", async () => {
    await openForm('openUploadedContractEditor', customer.id); await set('#uploaded-contract-project', project.id); await attach('#uploaded-contract-file', 'contract.pdf', pdf); await submit(true);
    await openForm('openUploadedContractSubmit', contract.id); await set('#contract-approved-quote', approved.id); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/技术评审提交", async () => {
    await evaluate(`(() => {const trigger=document.querySelector('#content'); trigger.dataset.surveyReviewSubmit=${JSON.stringify(record.id)}; return __ui.functions.openSurveyReviewSubmission(trigger);})()`);
    await submit(/评审范围/); await set('#survey-review-scope', '虚构本次范围'); await submit(true);
  }, { type: 'workflow' });
  const pendingReview = f.db.prepare("SELECT id FROM survey_feasibility_reviews WHERE survey_record_id = ? LIMIT 1").get(record.id);
  await login(core, f.manager, managerSession);
  await check("CORE/调研审批查看与处理", async () => { await openForm('openSurveyReview', pendingReview.id); await invoke('closeAllDialogs'); await openForm('openSurveyReview', pendingReview.id, {deciding:true}); await submit(); }, { type: 'form' });
  await check("CORE/报价审批退回原因与处理", async () => {
    await openForm('openQuoteDecisionDialog', uploaded.id); await click('input[name="quote-decision"][value="REJECTED"]'); await set('#quote-comment', ''); await submit(/原因/); await set('#quote-comment', '虚构退回原因'); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/合同审批退回原因与处理", async () => {
    await openForm('openUploadedContractView', contract.id, true); await click('input[name="uploaded-contract-decision"][value="REJECTED"]'); await submit(/原因/); await set('#uploaded-contract-comment', '虚构合同退回原因'); await submit(true);
  }, { type: 'workflow' });

  await login(core, f.admin, adminSession); await invoke("go", "settings");
  for (const [label, name, args] of [
    ["新建账号", "openUserDialog", []], ["重置密码", "openPasswordResetDialog", [f.salesB.id]],
    ["变更直属经理", "openManagerChangeDialog", [f.salesA.id]], ["新建字典", "openDictionaryDialog", []],
    ["新增模板分类", "openTemplateCategoryDialog", []]
  ]) await check(`CORE/系统管理/${label}`, async () => { await openForm(name, ...args); await submit(); }, { type: "form" });
  await check("CORE/模板上传与维护人", async () => {
    await invoke("go", "templates"); await click('[data-tc="create"]'); await wait("Boolean(document.querySelector('#tc-file'))"); await submit(/模板文件/);
    await invoke("closeAllDialogs"); await click('[data-tc="maintainers"]'); await wait("Boolean(document.querySelector('[data-tc-maintainer]'))");
  }, { type: "form" });
  await check("CORE/模板上传版本和资料保存", async () => {
    await invoke('go', 'templates'); await click('[data-tc="create"]'); await wait("Boolean(document.querySelector('#tc-file'))");
    await set('#tc-name', '虚构页面新模板'); await set('#tc-upload-category', '页面测试'); await attach('#tc-file', 'template.pdf', pdf); await submit(true);
    await wait("Boolean(document.querySelector('[data-tc=upload-version]'))"); await click('[data-tc="upload-version"]'); await wait("Boolean(document.querySelector('#tc-note'))");
    await attach('#tc-file', 'template-v2.pdf', pdf); await submit(/更新说明/); await set('#tc-note', '虚构版本说明'); await submit(true);
    await click('[data-tc="edit"]'); await wait("Boolean(document.querySelector('#tc-description'))"); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/账号创建密码校验与保存", async () => {
    await invoke('go', 'settings'); await openForm('openUserDialog'); await set('#user-username', 'ui-' + randomUUID()); await set('#user-name', '虚构新账号'); await set('#user-manager', f.generalManager.id);
    await submit(/密码长度/); await set('#user-password', password()); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/字典和分类新增维护", async () => {
    await openForm('openDictionaryDialog'); await set('#dictionary-value', '虚构页面新来源'); await submit(true);
    const dictionary = f.db.prepare("SELECT id FROM customer_dictionary_options WHERE value = '虚构页面新来源'").get();
    await openForm('openDictionaryDialog', dictionary.id); await submit(true);
    await openForm('openTemplateCategoryDialog'); await set('#template-category-value', '虚构页面新分类'); await submit(true);
    const category = f.db.prepare("SELECT id FROM template_center_categories WHERE value = '虚构页面新分类'").get();
    await openForm('openTemplateCategoryDialog', category.id); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/账号启停密码重置与负责人历史", async () => {
    await invoke('go', 'settings');
    await openForm('openManagerHistory', f.salesA.id); await invoke('closeAllDialogs');
    await openForm('openUserStatusDialog', f.salesB.id, false); await submit(true);
    await openForm('openUserStatusDialog', f.salesB.id, true); await submit(true);
    await openForm('openPasswordResetDialog', f.salesB.id); const secret = password(); await set('#reset-password', secret); await set('#reset-password-confirm', secret); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/补录登记时间", async () => {
    const legacy = addCustomerAndProject(f.db, f.salesA, '日期未知').customer;
    f.db.prepare('UPDATE customers SET registered_on = NULL WHERE id = ?').run(legacy.id);
    await openForm('openRegisteredOnDialog', legacy.id); await submit(); await set('#customer-date-value', '2026-12-08'); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/删除确认取消与执行", async () => {
    const remove = addCustomerAndProject(f.db, f.salesA, '删除演练').customer;
    const start = evaluate(`__ui.functions.deleteBusinessRecord('customers',${JSON.stringify(remove.id)},'虚构删除演练')`);
    await wait("Boolean(document.querySelector('[data-confirm-cancel]'))"); await click('[data-confirm-cancel]'); await start;
    assert.equal(f.db.prepare('SELECT deleted_at FROM customers WHERE id = ?').get(remove.id).deleted_at, null);
    const accept = evaluate(`__ui.functions.deleteBusinessRecord('customers',${JSON.stringify(remove.id)},'虚构删除演练')`);
    await wait("Boolean(document.querySelector('[data-confirm-accept]'))"); await click('[data-confirm-accept]'); await accept;
    assert.ok(f.db.prepare('SELECT deleted_at FROM customers WHERE id = ?').get(remove.id).deleted_at);
  }, { type: 'workflow' });
  await login(full, f.admin, adminSession); await invoke("go", "settings");
  await check("FULL/调研模板新建", async () => { await openForm("openSurveyTemplateCreateDialog"); await submit(); }, { type: "form" });
  await check("FULL/SOP新建", async () => { await openForm("openSopEditor"); await submit(); }, { type: "form" });
  await check("FULL/旧合同草稿", async () => { await openForm("openContractCreateDialog"); await submit(); }, { type: "form" });
  await check("FULL/合同模板上传", async () => { await openForm("openContractTemplateUploadDialog"); await submit(); }, { type: "form" });
  await check("FULL/调研模板编辑预览发布", async () => {
    await openForm('openSurveyTemplateEditor', draftTemplate.id); await submit(true); await openForm('openSurveyTemplatePreview', draftTemplate.id); await invoke('closeAllDialogs');
    await openForm('openSurveyTemplatePublishDialog', draftTemplate.id); await submit(true);
  }, { type: 'workflow' });
  await check("FULL/SOP详情历史与发布", async () => {
    const sop = f.db.prepare('SELECT id FROM sop_documents LIMIT 1').get();
    await openForm('openSopDetail', sop.id); await invoke('closeAllDialogs'); await openForm('openSopHistory', sop.id); await invoke('closeAllDialogs');
    await openForm('openSopEditor'); for (const [id, value] of Object.entries({version:'1.0',title:'虚构新SOP',roles:'PRESALES',stages:'初期接洽',keywords:'虚构',summary:'虚构版本',body:'虚构岗位说明'})) await set('#sop-' + id, value); await submit(true);
  }, { type: 'workflow' });
  await check("FULL/旧合同编辑备注和归档", async () => {
    const old = f.db.prepare("SELECT id FROM contracts WHERE status='DRAFT' LIMIT 1").get();
    await openForm('openContractDetail', old.id); await invoke('closeAllDialogs'); await openForm('openContractEditDialog', old.id); await submit();
    await invoke('closeAllDialogs'); await openForm('openContractNotesDialog', old.id); await submit(true);
    await openForm('openContractArchiveDialog', old.id); await submit(/文件/);
    await invoke('closeAllDialogs');
    const signed = f.db.prepare("SELECT id FROM contracts WHERE status='SIGNED' LIMIT 1").get();
    await openForm('openContractStatusConfirmation', signed.id, '虚构签约客户'); await submit(/明确确认/);
  }, { type: 'form' });
  await check("FULL/导入页面", async () => { await evaluate("__ui.state.page='imports'"); await evaluate("__ui.functions.renderImports(document.querySelector('#content'))"); }, { type: "navigation", page: "imports" });
  await check("FULL/Excel上传映射及三种历史预览", async () => {
    await evaluate("__ui.state.page='imports'"); await evaluate("__ui.functions.renderImports(document.querySelector('#content'))");
    const workbook = new ExcelJS.Workbook();
    const information = workbook.addWorksheet('信息收集'); information.addRow(['虚构页面检查']);
    information.addRow(['序号','客户来源','客户名称','客户类型','登记时间','状态','客户需求','客户情况总结','备注']);
    information.addRow([1,'演示-销售推荐',customer.fullName,'演示-新客户','2026-12-08','初期接洽','虚构需求','2026-12-08 电话：虚构跟进','虚构备注']);
    const visits = workbook.addWorksheet('慕尼黑客户拜访记录'); visits.addRow(['虚构页面检查']); visits.addRow(MUNICH_VISIT_FIELDS.map(item=>item.label));
    visits.addRow([1,customer.fullName,'A','通讯线缆','虚构需求','虚构接洽人','2026-12-08','虚构售前','虚构备注','2026-12-09','未沟通']);
    const weekly = workbook.addWorksheet('周汇报'); weekly.addRow(['虚构页面检查']); weekly.addRow([]); weekly.addRow([]); weekly.addRow(['序号','日期','客户名称','内容','金额（未税）']); weekly.addRow([1,'2026-12-08',customer.fullName,'虚构汇报',0]);
    await attach('#import-file','history.xlsx',Buffer.from(await workbook.xlsx.writeBuffer()));
    await evaluate("document.querySelector('#import-upload-form').requestSubmit()");
    await wait("Boolean(__ui.state.importJob?.id && document.querySelector('#history-preview'))",'Excel上传预览');
    const jobId = await evaluate('__ui.state.importJob.id');
    await invoke('renderHistoricalFollowupPreview',jobId,true);
    await invoke('renderMunichVisitPreview',jobId,true,[f.salesA,f.salesB]);
    await invoke('renderWeeklyReportPreview',jobId,true);
    assert.ok((await textOf('#history-preview-panel')).length);
    assert.ok((await textOf('#visit-preview-panel')).length);
    assert.ok((await textOf('#weekly-preview-panel')).length);
  }, { type: 'workflow' });
  await check("FULL/地图未配置时的人工选点提示", async () => {
    await openForm('confirmMapPoint',customer.id,{xPercent:50,yPercent:50},'0'.repeat(64)); await submit(/地图|原图|资源/);
  }, { type: 'form' });
  for (const [base, actor, session, label] of [[core,f.admin,adminSession,'CORE'],[full,f.salesA,ownerSession,'FULL']]) {
    await login(base,actor,session);
    await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});
    const keys=await evaluate("[...document.querySelectorAll('#nav [data-page]')].map(el=>el.dataset.page)");
    for(const key of keys) await check(`${label}/390px/${key}`,async()=>{await invoke('go',key);assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),true,'页面横向溢出');},{type:'responsive',page:key});
  }
  await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  const loginSecret=password(), freshSecret=password();
  const loginActor=createUser(f.db,{username:'ui-login-'+randomUUID(),displayName:'虚构登录用户',password:loginSecret,role:'PRESALES',managerId:f.generalManager.id},f.admin.id);
  resetUserPassword(f.db,f.admin,loginActor.id,loginSecret);
  await cdp('Network.clearBrowserCookies'); await cdp('Page.navigate',{url:core}); await wait("Boolean(document.querySelector('#login-form'))",'登录页面');
  await check('登录错误提示及强制改密',async()=>{
    await set('#username',loginActor.username); await set('#password',password()); await evaluate("document.querySelector('#login-form').requestSubmit()");
    await wait("document.querySelector('#login-error')?.textContent.includes('用户名或密码错误')",'登录错误提示');
    await set('#password',loginSecret); await evaluate("document.querySelector('#login-form').requestSubmit()"); await wait("Boolean(document.querySelector('#change-password-form'))",'强制改密页面');
    await set('#current-password',loginSecret); await set('#new-password',freshSecret); await set('#confirm-password',password()); await evaluate("document.querySelector('#change-password-form').requestSubmit()");
    await wait("document.querySelector('#password-change-error')?.textContent.includes('不一致')",'密码不一致提示');
    await set('#confirm-password',freshSecret); await evaluate("document.querySelector('#change-password-form').requestSubmit()"); await wait("Boolean(document.querySelector('#nav'))",'改密后进入业务页面');
  },{type:'workflow'});
  const imageDirectory=path.join(repository,'outputs','ui-check','screenshots'); fs.mkdirSync(imageDirectory,{recursive:true});
  for(const [label, width, height, actor, session, page, dialog] of [
    ['customers-desktop',1440,1000,f.salesA,ownerSession,'customers',null],
    ['settings-mobile',390,844,f.admin,adminSession,'settings',null],
    ['quote-desktop',1440,1000,f.salesA,ownerSession,'quotes',['openQuoteView',uploadedApproved.id]],
    ['templates-mobile',390,844,f.admin,adminSession,'templates',null]
  ]) await check(`截图核验/${label}`,async()=>{
    await login(core,actor,session); await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false}); await invoke('go',page);
    if(dialog) await openForm(dialog[0],...dialog.slice(1));
    await evaluate('window.scrollTo(0,0)');
    await pause(350); const screenshot=await cdp('Page.captureScreenshot',{format:'png'}); fs.writeFileSync(path.join(imageDirectory,label+'.png'),Buffer.from(screenshot.data,'base64'));
  },{type:'visual',page});
  completed = true;
} catch (error) {
  results.push({ label: "检查基础设施或测试样例", ok: false, error: error.message });
  process.stdout.write(`检查中断: ${error.message}\n`);
} finally {
  const report = { generatedAt: new Date().toISOString(), isolated: true, completed, counts: { total: results.length, passed: results.filter(item => item.ok).length, failed: results.filter(item => !item.ok).length }, results, runtimeErrors, httpErrors };
  const reportDirectory = path.join(repository, "outputs", "ui-check");
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(path.join(reportDirectory, "report.json"), JSON.stringify(report, null, 2) + "\n");
  const groups = [...new Set(results.map(item=>item.type || 'setup'))].map(type=>({type,total:results.filter(item=>(item.type || 'setup')===type).length,passed:results.filter(item=>(item.type || 'setup')===type && item.ok).length}));
  const markdown = ['# 页面浏览器检查记录','',`生成时间：${report.generatedAt}`,'','使用独立内存数据库、虚构账号和临时文件，关闭邮件。CORE 与 FULL 均通过临时测试服务访问，未连接业务数据。','',`完成：${completed ? '是' : '否'}；通过 ${report.counts.passed}/${report.counts.total}；未处理异常 ${runtimeErrors.length}；服务端错误 ${httpErrors.length}。`,'','| 类型 | 通过 | 总数 |','| --- | ---: | ---: |',...groups.map(row=>`| ${row.type} | ${row.passed} | ${row.total} |`),'','## 逐项结果','',...results.map(item=>`- ${item.ok ? '通过' : '失败'}：${item.label}${item.ok ? '' : ' — '+item.error.replace(/\n/g,' ')}`),'','## 验证边界','','- 浏览器为桌面无界面的 Chrome/Edge，390px 用于窄屏回归，不能代替手机微信实机验收。','- 真实 SMTP、外部 Office 在线预览和合规地图资源未接入本次隔离环境；地图仅验证资源缺失提示。','- 历史 Excel 验证上传、字段映射及三类预览，复杂迁移冲突由独立 API/解析器测试覆盖。',''];
  fs.writeFileSync(path.join(reportDirectory,'report.md'),markdown.join('\n'));
  process.stdout.write(`浏览器检查: ${report.counts.passed}/${report.counts.total} 通过，${report.counts.failed} 失败\n`);
  if (!completed || report.counts.failed || runtimeErrors.length || httpErrors.length) process.exitCode = 1;
  socket?.close();
  if (chrome && chrome.exitCode === null) { chrome.kill(); await Promise.race([once(chrome, "exit").catch(() => {}), pause(3000)]); }
  for (const { server } of servers) await new Promise(resolve => server.close(resolve));
  f.db.close();
  const safe = path.resolve(temp);
  assert.ok(safe.startsWith(path.join(path.resolve(os.tmpdir()), "hh-ui-workflows-")));
  await pause(1500);
  fs.rmSync(safe, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

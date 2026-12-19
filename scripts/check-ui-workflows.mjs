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
import { resetUserPassword } from "../server/auth-service.js";
import { uploadContractTemplate, publishContractTemplate } from "../server/contract-template-service.js";
import { createContact, createFollowup, createProject } from "../server/customer-activity-service.js";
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
let pageLoadCount = 0;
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
async function approvalTimelineStages() {
  const result = await evaluate(`(() => {
    const table = document.querySelector(".dialog .quote-approval-records:has(.quote-record-submission)");
    return {
      columns: [...table.querySelectorAll("th")].map(th => th.textContent),
      stages: [...table.querySelectorAll('tbody td[data-label="处理环节"]')].map(td => td.textContent)
    };
  })()`);
  assert.deepEqual(result.columns, ["版本", "处理环节", "处理人", "结果", "时间", "备注", "操作"]);
  return result.stages;
}
async function assertPlainSubmissionTime(selector = 'td[data-label="发起时间"]') {
  assert.match(await textOf(selector), /\d/);
  assert.equal(await evaluate(`(() => {
    const cell = document.querySelector(${JSON.stringify(selector)});
    if (!cell) return false;
    const css = getComputedStyle(cell);
    return css.backgroundColor === 'rgba(0, 0, 0, 0)' && css.color === getComputedStyle(cell.parentElement).color;
  })()`), true, "发起时间不应单独用颜色或底色突出");
}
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
async function auditPageLayout() {
  const issues = [];
  try {
    for (const width of [1440, 1024, 768, 390, 320]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const failures = await evaluate(`(() => {
        const found = [];
        if (document.documentElement.scrollWidth > innerWidth + 1) found.push("页面横向溢出 " + (document.documentElement.scrollWidth - innerWidth) + "px");
        for (const th of document.querySelectorAll("#content th")) {
          const box = th.getBoundingClientRect();
          if (!box.height || !th.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(th);
          if ([...range.getClientRects()].some(r => r.width > 0 && (r.left < box.left - 1 || r.right > box.right + 1))) {
            found.push("表头越界 " + th.textContent.trim() + " / " + (th.closest("table").className || "普通表格"));
          }
        }
        return [...new Set(found)];
      })()`);
      issues.push(...failures.map(failure => `${width}px ${failure}`));
    }
  } finally {
    await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  }
  assert.deepEqual(issues, [], issues.join("；"));
}

async function auditRecordDetailLayout(firstSelector, secondSelector, { adjustment = false } = {}) {
  try {
    for (const width of [1440, 1024, 768, 390, 320]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const findings = await evaluate(`(() => {
        const dialog = document.querySelector(".dialog");
        const body = dialog.querySelector(".dialog-body");
        const first = dialog.querySelector(${JSON.stringify(firstSelector)})?.getBoundingClientRect();
        const second = dialog.querySelector(${JSON.stringify(secondSelector)})?.getBoundingClientRect();
        const issues = [];
        if (!first?.width || !second?.width || second.top < first.bottom + 8 || second.width < body.clientWidth * 0.8) issues.push("资料和记录没有分上下满宽排列");
        if (body.scrollWidth > body.clientWidth + 1) issues.push("详情横向溢出");
        for (const wrapper of dialog.querySelectorAll(".approval-records-wrap")) {
          if (wrapper.scrollWidth > wrapper.clientWidth + 1) issues.push("记录字段被挤出");
          for (const cell of wrapper.querySelectorAll("th, td")) {
            const box = cell.getBoundingClientRect();
            if (!box.height) continue;
            if (cell.scrollWidth > cell.clientWidth + 1) issues.push("单元格内容越界：" + (cell.dataset.label || cell.textContent));
          }
          if (wrapper.clientWidth < 1000 && getComputedStyle(wrapper.querySelector("tbody tr")).display !== "grid") issues.push("窄窗口未切换为记录卡片");
        }
        if (${adjustment}) {
          const row = dialog.querySelector(".quote-record-adjustment");
          const comment = row?.querySelector(".quote-record-comment");
          const amount = row?.querySelector(".quote-record-amount-change");
          const previous = row?.previousElementSibling;
          if (!comment || !amount || !previous || getComputedStyle(comment).whiteSpace !== "nowrap"
                || comment.clientHeight > 30 || row.getBoundingClientRect().height > previous.getBoundingClientRect().height + 64) issues.push("长调价原因撑高记录");
        }
        return [...new Set(issues)];
      })()`);
      assert.deepEqual(findings, [], width + "px：" + findings.join("；"));
    }
  } finally {
    await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  }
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
      if (dataset === "populated") await auditPageLayout();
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
    if (message.method === "Page.loadEventFired") pageLoadCount++;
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

  await check("CORE/分组侧栏与自动跟进提醒", async () => {
    const stale = addCustomerAndProject(f.db, f.salesA, "页面超期提醒").customer;
    f.db.prepare("UPDATE customers SET registered_on = '2020-01-01' WHERE id = ?").run(stale.id);
    assert.ok(!(await evaluate("Array.from(document.querySelectorAll('#nav [data-page]'),el=>el.dataset.page)")).some(key => ['map','sop','dashboard','surveys'].includes(key)));
    await click('.sidebar-desktop-toggle');
    assert.equal(await evaluate("document.querySelector('.app-shell').classList.contains('sidebar-collapsed')"), true);
    assert.equal(await evaluate("document.querySelector('.sidebar').getBoundingClientRect().width"), 70);
    await click('.sidebar-desktop-toggle');
    assert.equal(await evaluate("document.querySelector('.sidebar').getBoundingClientRect().width"), 226);
    await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    try {
      await wait("document.querySelector('#side-navigation').inert", "窄屏隐藏侧栏");
      await click('.sidebar-mobile-toggle');
      assert.equal(await evaluate("document.querySelector('.main').inert"), true);
      await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      assert.equal(await evaluate("document.querySelector('#side-navigation').inert"), true);
      await click('.sidebar-mobile-toggle');
      await click('#nav [data-page="reminders"]');
      await wait("Boolean(document.querySelector('[data-reminder-filter=automatic]'))", "打开提醒中心");
      assert.equal(await evaluate("document.querySelector('#side-navigation').inert"), true);
      assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true);
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
    await click('[data-reminder-filter="automatic"]');
    assert.match(await textOf('.reminder-results'), /页面超期提醒/);
    await click(`[data-automatic-reminder="${stale.id}"] [data-reminder-target]`);
    await wait(`Boolean(document.querySelector('[data-followup-new="${stale.id}"]'))`, "打开客户跟进记录");
    await click(`[data-followup-new="${stale.id}"]`);
    await click('input[name="followup-method"][value="ONLINE"]');
    await set('#followup-content', '虚构补录跟进');
    await submit(true);
    await invoke('closeAllDialogs');
    assert.doesNotMatch(await textOf('.reminder-results'), /页面超期提醒/);
  }, { type: "workflow" });
  await login(core, f.manager, managerSession);
  await check("CORE/真实指派入口保存", async () => {
    await invoke("go", "reminders");
    assert.match(await textOf('[data-action="new-reminder"]'), /指派任务/);
    await click('[data-action="new-reminder"]');
    await wait("Boolean(document.querySelector('#reminder-title'))", "打开指派");
    await set('#reminder-target', customer.id);
    await set('#reminder-title', '虚构正式指派按钮');
    await click("#reminder-time + .date-trigger");
    await set(".date-year", "2030");
    await set(".date-month", "0");
    await click('[data-date-day="1"]');
    await set(".date-hour", "10");
    await set(".date-minute", "0");
    await click(".date-apply");
    assert.equal(await evaluate("document.querySelector('#reminder-time').value"), "2030-01-01T10:00");
    await submit(true);
    await click('[data-reminder-filter="assigned"]');
    assert.match(await textOf('.reminder-results'), /虚构正式指派按钮/);
  }, { type: "workflow" });
  await login(core, f.salesA, ownerSession);
  await check("CORE/使用帮助入口、手册下载和手机菜单", async () => {
    await invoke("go", "customers");
    await click('#nav [data-page="help"]');
    await wait("document.querySelectorAll('[data-help-topic]').length === 5", "打开使用帮助");
    const downloaded = await evaluate(`fetch(document.querySelector('a[download][href*="presales-guide"]').href).then(async r => ({ ok:r.ok, type:r.headers.get('content-type'), magic:await r.blob().then(b=>b.slice(0,5).text()) }))`);
    assert.equal(downloaded.ok, true);
    assert.match(downloaded.type, /application\/pdf/);
    assert.equal(downloaded.magic, "%PDF-");
    try {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 850, deviceScaleFactor: 1, mobile: false });
      await invoke("go", "customers");
      await click(".sidebar-mobile-toggle");
      await click('#nav [data-page="help"]');
      await wait("document.querySelectorAll('[data-help-topic]').length === 5 && document.querySelector('.sidebar').inert", "手机菜单进入并自动收起");
      assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true);
    } finally { await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }); }
  }, { type: "responsive" });
  await check("CORE/筛选平铺，两项日期共用区域右侧一格", async () => {
    await invoke("go", "customers");
    try {
      for (const [width, height] of [[1920, 1000], [1440, 1000], [941, 900], [940, 900], [390, 844], [320, 844]]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        const result = await evaluate(`(() => {
          const grid = document.querySelector(".customer-directory-filters");
          const group = grid.querySelector(".customer-registration-range").getBoundingClientRect();
          const start = document.querySelector("#customer-registered-from").getBoundingClientRect();
          const end = document.querySelector("#customer-registered-to").getBoundingClientRect();
          const region = document.querySelector("#customer-region").getBoundingClientRect();
          const source = document.querySelector("#customer-source").getBoundingClientRect();
          const sameDayRow = Math.abs(start.top - end.top) < 1 && start.right < end.left &&
            start.width > 110 && end.width > 110 && group.right <= innerWidth;
          const fullGrid = grid.children.length === 8 && [...grid.children].every(e => e.getBoundingClientRect().width > 0);
          const twoRows = new Set([...grid.children].map(e => Math.round(e.getBoundingClientRect().top))).size === 2;
          const besideRegion = start.left > region.right && Math.abs(start.top - region.top) <= 2 &&
            Math.abs(group.left - source.left) < 1 && Math.abs(group.right - source.right) < 1;
          const starsVisible = !!document.querySelector(".customer-prototype-chips #customer-starred-only")?.getClientRects().length;
          return { ok: sameDayRow && fullGrid && starsVisible && (innerWidth <= 940 || (besideRegion && twoRows)), sameDayRow, fullGrid, starsVisible, besideRegion, twoRows };
        })()`);
        assert.equal(result.ok, true, width + "px: " + JSON.stringify(result));
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
  }, { type: "responsive" });
  await check("CORE/下拉菜单原生键盘交互与日期筛选", async () => {
    await invoke("go", "customers");
    const filter = "#customer-project-stage";
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#customer-project-stage')).appearance"), "base-select");
    await evaluate("document.querySelector('#customer-project-stage').focus()");
    const key = async key => {
      const windowsVirtualKeyCode = { " ": 32, ArrowDown: 40, Enter: 13, Escape: 27 }[key];
      const code = key === " " ? "Space" : key;
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text: key === " " ? " " : undefined });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
    };
    await key(" ");
    await wait("document.querySelector('#customer-project-stage').matches(':open')", "打开新版下拉菜单");
    await key("ArrowDown");
    await key("Enter");
    assert.notEqual(await evaluate("document.querySelector('#customer-project-stage').value"), "");
    await wait("__ui.apiPending === 0", "项目阶段筛选完成");
    await click('[data-action="reset-customer-filters"]');
    await wait("__ui.apiPending === 0 && document.querySelector('#customer-project-stage')?.value === ''", "重置筛选完成");
    const date = "#customer-registered-from";
    await wait("!!document.querySelector('#customer-registered-from + .date-trigger')", "加载日历入口");
    await click(date + " + .date-trigger");
    assert.equal(await evaluate("document.activeElement.matches('[data-date-day]')"), true);
    await set(".date-year", "2024");
    await set(".date-month", "1");
    await click('[data-date-day="29"]');
    assert.equal(await evaluate("document.querySelector('#customer-registered-from').value"), "2024-02-29");
    await click('[data-action="search-customers"]');
    await wait("__ui.apiPending === 0 && __ui.state.customerFilters.registeredFrom === '2024-02-29'", "沿用现有日期筛选");
    await click(date + " + .date-trigger");
    await key("Escape");
    assert.equal(await evaluate("document.activeElement.matches('#customer-registered-from + .date-trigger')"), true);
    await click(date + " + .date-trigger");
    await click("[data-date-clear]");
    assert.equal(await evaluate("document.querySelector('#customer-registered-from').value"), "");
    await click('[data-action="reset-customer-filters"]');
    await wait("__ui.apiPending === 0 && !__ui.state.customerFilters.registeredFrom", "清除日期筛选");
  }, { type: "responsive" });
  await check("CORE/手机日历不溢出且可取消", async () => {
    try {
      for (const width of [390, 320]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
        await openForm("openCoreFollowupDialog", customer.id);
        await click("#followup-date + .date-trigger");
        assert.equal(await evaluate("(() => { const p=document.querySelector('.date-panel:popover-open'); if (!p) return false; const r=p.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && p.scrollWidth === p.clientWidth; })()"), true, "日历应完整处于视口");
        const directory = path.join(repository, "outputs", "ui-check", "screenshots");
        fs.mkdirSync(directory, { recursive: true });
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(directory, "calendar-mobile-" + width + ".png"), Buffer.from(shot.data, "base64"));
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        assert.equal(await evaluate("!!document.querySelector('.dialog #followup-date') && !document.querySelector('.date-panel:popover-open')"), true, "Escape 只应关闭日历");
        await invoke("closeAllDialogs");
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
  }, { type: "responsive" });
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

  await check("CORE/跟进本人编辑、审批人只读、管理员日期更正和历史", async () => {
    const selector = `[data-followup-id="${followup.id}"]`;
    const originalDate = followup.occurredOn;
    await login(core, f.salesA, ownerSession);
    await invoke("openCustomerDetail", customer.id, "followups");
    await click(`${selector}[data-followup-edit]`);
    assert.equal(await evaluate("Boolean(document.querySelector('#followup-correct-date, #followup-change-reason'))"), false);
    await set("#followup-edit-content", "虚构修订后的沟通要点");
    await submit(true);
    await login(core, f.manager, managerSession);
    await invoke("openCustomerDetail", customer.id, "followups");
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(`${selector}[data-followup-edit], ${selector}[data-followup-date-correct]`)}))`), false);
    await login(core, f.admin, adminSession);
    await invoke("openCustomerDetail", customer.id, "followups");
    await click(`${selector}[data-followup-date-correct]`);
    const correctedDate = originalDate === "2026-12-01" ? "2026-12-02" : "2026-12-01";
    await set("#followup-correct-date", correctedDate);
    await submit(/请填写更正原因/);
    await set("#followup-change-reason", "虚构日期依据");
    await submit(true);
    await click(`${selector}[data-followup-history]`);
    await wait("document.querySelector('.dialog-body')?.textContent.includes('虚构日期依据')", "查看日期更正历史");
    const history = await textOf(".dialog-body");
    for (const expected of [originalDate, correctedDate, "虚构修订后的沟通要点"]) assert.ok(history.includes(expected));
    await invoke("closeDialog");
    await click(`${selector}[data-followup-date-correct]`);
    await set("#followup-correct-date", originalDate);
    await set("#followup-change-reason", "测试后恢复");
    await submit(true);
    await invoke("closeAllDialogs");
  }, { type: "workflow" });

  // More cases are kept in this file so that the coverage remains repeatable after field changes.
  await login(full, f.salesA, ownerSession);
  await check("FULL/新增跟进日期与下一步", async () => { await openForm("openFollowupDialog", customer.id); await set("#followup-time", ""); await submit(); }, { type: "form" });
  await check("FULL/提醒必填与保存", async () => { await openForm("openReminderDialog", customer.id); await submit(); }, { type: "form" });
  await check("FULL/旧报价编辑", async () => { await openForm("openQuoteEditor", legacyDraft.id); await submit(true); }, { type: "form" });
  await check("FULL/跟进填写保存和纠正", async () => {
    await openForm("openFollowupDialog", customer.id); await set('#followup-content', '虚构完整沟通'); await set('#followup-next', '虚构下一步'); await submit(true);
    await invoke("openCustomerDetail", customer.id, "followups");
    await openForm("openFollowupChangeDialog", customer.id, followup.id);
    await set('#followup-edit-content', '虚构完整沟通修正');
    await submit(true);
    await invoke("closeAllDialogs");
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
  await check("CORE/客户原型：列表、独立详情、编辑和窄屏", async function checkCustomerPrototype(){
    await invoke("go", "customers");
    await set("#customer-search", customer.fullName);
    await click('[data-action="search-customers"]');
    await wait("document.querySelectorAll('#customer-directory tbody tr').length === 1", "客户筛选");
    const open = `#customer-directory .customer-name-link[data-customer-open="${customer.id}"]`;
    await click(open);
    await wait("Boolean(document.querySelector('#customer-detail-title'))", "打开客户独立详情");
    assert.equal(await textOf("#customer-detail-title"), customer.fullName);
    assert.equal(await textOf("#customer-detail-page [data-customer-panel=overview] h2"), "客户主档");
    assert.equal(await evaluate("document.querySelector('#customer-directory').hidden && !document.querySelector('.dialog')"), true);
    for (const key of ["projects", "contacts", "followups", "survey-records", "quotes", "contracts", "overview"]) {
      await click(`#customer-detail-page [data-customer-tab="${key}"]`);
      assert.equal(await evaluate(`document.querySelector('#customer-detail-page [role=tabpanel]:not([hidden])').dataset.customerPanel`), key);
    }
    await click("#customer-detail-page [data-customer-edit]");
    await wait("Boolean(document.querySelector('.customer-prototype-dialog'))", "编辑客户弹窗");
    assert.equal(await evaluate("document.querySelector('#customer-edit-name').value"), customer.fullName);
    await click('.customer-prototype-dialog .dialog-close');
    await wait("!document.querySelector('.dialog')", "关闭编辑弹窗");
    await click("#customer-detail-page [data-customer-edit]");
    await wait("Boolean(document.querySelector('.customer-prototype-dialog #dialog-submit'))", "再次打开编辑");
    await submit(true);
    await wait("Boolean(document.querySelector('#customer-detail-title')) && !document.querySelector('.dialog')", "保存后留在独立详情");
    await click("#customer-detail-page [data-customer-star]");
    await wait("document.querySelector('#customer-detail-page [data-customer-star]').getAttribute('aria-pressed') === 'true' && __ui.apiPending === 0", "标星保留在详情");
    await click("#customer-detail-page [data-customer-star]");
    await wait("document.querySelector('#customer-detail-page [data-customer-star]').getAttribute('aria-pressed') === 'false' && __ui.apiPending === 0", "取消标星");
    for (const width of [760, 390]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
      await wait("document.querySelector('.sidebar').inert", "窄屏导航");
      assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true);
    }
    try {
      await click('#customer-detail-page [data-action="return-customer-list"]');
      await wait(`document.activeElement.matches(${JSON.stringify(open)})`, "返回列表及焦点");
      assert.equal(await evaluate("document.querySelector('#customer-search').value"), customer.fullName);
      assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true);
      assert.equal(await evaluate("document.querySelector('.customer-table-view').scrollWidth > document.querySelector('.customer-table-view').clientWidth"), true);
      await click('[data-action="reset-customer-filters"]');
      await wait("!document.querySelector('#customer-search').value", "重置客户筛选");
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
}, { type: "workflow" });
  await check("CORE/客户列表优先显示需求，区域和负责人留足宽度", async () => {
    await invoke("go", "customers");
    await wait("document.querySelector('#customer-directory tbody tr .customer-need-preview')", "客户列表");
    try {
      for (const width of [1440, 1024, 768, 390, 320]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        const issues = await evaluate(`(() => {
          const row = document.querySelector("#customer-directory tbody tr");
          const need = row.querySelector(".customer-need-preview");
          const region = row.querySelector(".customer-region-cell");
          const owner = row.querySelector(".customer-owner-cell");
          const name = row.querySelector(".customer-name-link strong");
          const project = row.querySelector(".customer-project-summary");
          const projectHeader = row.closest("table").querySelector(".customer-project-column-heading");
          const original = [need.textContent, region.innerHTML, owner.textContent, name.textContent, project.textContent];
          const failures = [];
          try {
            need.textContent = "虚构客户需求很长但不能挤压相邻列。".repeat(30);
            name.textContent = "虚构海弘售前客户名称用于验证自然换行有限公司";
            project.textContent = "在跟进 1 项 · 已签约 0 项";
            const textLines = el => { const range = document.createRange(); range.selectNodeContents(el); return [...range.getClientRects()].filter(box => box.width && box.height).length; };
            if (name.closest("td").clientWidth < 165 || textLines(projectHeader) !== 1 || textLines(project) !== 1) failures.push("名称或项目概况没有达到示意图的可读宽度");
            if (need.clientWidth <= name.closest("td").clientWidth || (innerWidth === 1440 && need.clientWidth < 240)) failures.push("需求列没有优先使用可用宽度");
            if (name.getClientRects().length < 2) failures.push("长客户名称没有换行");
            for (const [province, city] of [["重庆市", "重庆市"], ["江苏省", "镇江市"]]) {
              region.replaceChildren(Object.assign(document.createElement("span"), { textContent: province }),
                Object.assign(document.createElement("small"), { textContent: city }));
              owner.textContent = "虚构员工甲";
              const oneLine = node => {
                const range = document.createRange();
                range.selectNodeContents(node);
                const rects = [...range.getClientRects()].filter(box => box.width && box.height);
                return rects.length === 1 && rects[0].width <= node.clientWidth + 1;
              };
              if (region.querySelector("span").getClientRects().length !== 1 || !oneLine(region.querySelector("small")) || !oneLine(owner)) failures.push(province + " 区域或负责人被拆成多行");
            }
            if (need.scrollHeight > need.clientHeight + 1 || need.clientHeight <= 2 * parseFloat(getComputedStyle(need).lineHeight) + 1) failures.push("长需求未完整换行");
          } finally {
            need.textContent = original[0];
            region.innerHTML = original[1];
            owner.textContent = original[2];
            name.textContent = original[3];
            project.textContent = original[4];
          }
          return failures;
        })()`);
        assert.deepEqual(issues, [], width + "px：" + issues.join("；"));
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
  }, { type: "workflow" });
  await check("CORE/跟进汇总筛选", async () => {
    await invoke('go', 'customers'); await click('[data-customer-management-tab="followups"]'); await wait("Boolean(document.querySelector('#followup-summary-results'))");
    try {
      for (const width of [1920, 1440, 941, 390, 320]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        assert.equal(await evaluate("(() => { const grid=document.querySelector('.followup-summary-fields'); const row=[...grid.children].map(el=>el.getBoundingClientRect()); const a=grid.querySelector('#followup-from').getBoundingClientRect(), b=grid.querySelector('#followup-to').getBoundingClientRect(); return row.length===4 && a.right<b.left && Math.abs(a.top-b.top)<1 && b.right<=innerWidth && (innerWidth<=940 || row.every(r=>Math.abs(r.top-row[0].top)<1)); })()"), true, width + "px 日期并排，桌面条件同一行");
      }
    } finally { await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }); }
    await assertHealthy();
  }, { type: 'navigation', page: 'followup-summary' });
  await check("CORE/跟进汇总：售前隔离，三位审批人可看全团队", async () => {
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const second = addCustomerAndProject(f.db, f.salesB, "跟进汇总乙");
    createFollowup(f.db, f.salesA, customer.id, { method: "ONLINE", occurredAt: day, content: "汇总隔离样例：仅甲\n" + "实际业务沟通信息可以完整换行展示。".repeat(30) + "测试全文末尾" }, { basic: true });
    createFollowup(f.db, f.salesB, second.customer.id, { method: "ONSITE", occurredAt: day, content: "汇总隔离样例：仅乙" }, { basic: true });
    try {
      for (const [actor, session, alpha, beta] of [
        [f.salesA, ownerSession, true, false], [f.salesB, sessionFor(f.salesB), false, true],
        [f.manager, managerSession, true, true], [f.generalManager, gmSession, true, true], [f.vp, vpSession, true, true]
      ]) {
        await login(core, actor, session);
        await invoke("go", "customers");
        await wait("document.querySelector('[data-customer-management-tab=followups]')", "跟进汇总入口");
        await click("[data-customer-management-tab=followups]");
        await wait("document.querySelector('#followup-summary-results .followup-result-card')", "跟进汇总加载");
        const labels = ["沟通日期", "客户", "沟通方式", "沟通要点", "登记人"];
        assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".followup-summary-table thead th"), th => th.textContent)`), labels);
        assert.deepEqual(await evaluate(`Array.from(document.querySelector(".followup-summary-table tbody tr").cells, td => td.dataset.label)`), labels);
        const result = await textOf("#followup-summary-results");
        assert.equal(result.includes("汇总隔离样例：仅甲"), alpha, actor.role + " 甲的记录");
        assert.equal(result.includes("汇总隔离样例：仅乙"), beta, actor.role + " 乙的记录");
        if (alpha) assert.equal(await evaluate(`(() => {
          const item = [...document.querySelectorAll(".followup-summary-table .customer-followup-content")].find(el => el.textContent.endsWith("测试全文末尾"));
          return !!item && item.scrollHeight <= item.clientHeight + 1 && item.clientHeight > parseFloat(getComputedStyle(item).lineHeight) * 2;
        })()`), true, "长沟通要点显示全文");
      }
    } finally {
      await login(core, f.salesA, ownerSession);
    }
  }, { type: "workflow" });
  await check("CORE/查看报价与查看合同原件预览一致", async () => {
    try {
      for (const width of [1440, 390]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        const sizes = [];
        for (const [action, id, expectedName] of [
          ["openQuoteView", uploadedApproved.id, "虚构已批准报价.pdf"],
          ["openUploadedContractView", contract.id, "虚构合同.pdf"]
        ]) {
          await openForm(action, id);
          const shell = ".dialog .record-file-preview";
          await wait(`document.querySelector("${shell} .quote-pdf-page canvas")`, "原件预览渲染");
          assert.equal(await textOf(`${shell} .card-head strong`), expectedName);
          const measured = await evaluate(`(() => {
            const shell = document.querySelector(".dialog .record-file-preview");
            const viewport = shell.querySelector(".quote-pdf-viewport");
            const header = shell.querySelector(".card-head").getBoundingClientRect();
            const page = viewport.querySelector(".quote-pdf-page").getBoundingClientRect();
            const body = shell.closest(".dialog-body");
            return { maxHeight: getComputedStyle(viewport).maxHeight, width: Math.round(page.width), height: Math.round(page.height),
              header: Math.round(header.height), bodyWidth: body.clientWidth, innerScrollbar: viewport.scrollHeight > viewport.clientHeight + 1 };
          })()`);
          assert.equal(measured.maxHeight, "none", width + "px 正常浏览无独立矮滚动框");
          assert.equal(measured.innerScrollbar, false);
          assert.ok(measured.width > measured.bodyWidth * 0.8, "原件使用内容区大部分宽度");
          await click(`${shell} [aria-label="缩小 PDF"]`);
          assert.equal(await textOf(`${shell} [aria-label="重置 PDF 缩放"]`), "90%");
          sizes.push(measured);
          await invoke("closeAllDialogs");
        }
        assert.deepEqual(sizes[0], sizes[1], width + "px 同一份文件在报价和合同显示尺寸一致");
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
  }, { type: "workflow" });
  await check("CORE/报价和合同滚轮不传到背景页面", async () => {
    await evaluate(`(() => {
      const spacer = Object.assign(document.createElement("div"), { id: "test-scroll-spacer" });
      spacer.style.height = "1600px";
      document.body.append(spacer);
      window.scrollTo(0, 250);
    })()`);
    const originalY = await evaluate("window.scrollY");
    assert.ok(originalY > 100, "背景页面必须有可滚动空间");
    try {
      for (const [action, id] of [["openQuoteView", uploadedApproved.id], ["openUploadedContractView", contract.id]]) {
        await openForm(action, id);
        await wait("document.querySelector('.record-file-preview canvas')", "PDF 原件");
        const point = await evaluate(`(() => {
          const b = document.querySelector(".document-reading-dialog .dialog-body");
          const box = b.getBoundingClientRect();
          return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
        })()`);
        const wheel = deltaY => cdp("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY });
        await wheel(420);
        await wait("document.querySelector('.document-reading-dialog .dialog-body').scrollTop > 100", "滚轮在窗口内移动");
        for (const direction of [-1, 1]) {
          await evaluate(`document.querySelector('.document-reading-dialog .dialog-body').scrollTop = ${direction > 0 ? "100000" : "0"}`);
          await wheel(direction * 900);
          await pause(120);
          assert.equal(await evaluate("window.scrollY"), originalY, "读文窗口到达边缘后，背景保持原位");
        }
        assert.equal(await evaluate("getComputedStyle(document.documentElement).overflowY"), "hidden");
        await invoke("closeAllDialogs");
        assert.equal(await evaluate("window.scrollY"), originalY, "关闭后不跳动背景滚动位置");
        assert.notEqual(await evaluate("getComputedStyle(document.documentElement).overflowY"), "hidden");
      }
    } finally {
      await invoke("closeAllDialogs");
      await evaluate("document.querySelector('#test-scroll-spacer')?.remove(); window.scrollTo(0, 0)");
    }
  }, { type: "workflow" });
  await check("CORE/长 Word 合同只使用窗口滚动", async () => {
    const contents = Array.from({ length: 90 }, (_, i) => new Paragraph("虚构合同预览第 " + (i + 1) + " 段，用于检查长文件滚动。"));
    const docx = await Packer.toBuffer(new Document({ sections: [{ children: contents }] }));
    const demo = addCustomerAndProject(f.db, f.salesA, "长合同预览");
    const wordContract = await uploadContractVersion(f.db, config, f.salesA, { customerId: demo.customer.id, projectId: demo.project.id },
      { originalname: "虚构长合同.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: docx });
    try {
      for (const width of [1440, 390]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await openForm("openUploadedContractView", wordContract.id);
        await wait(`(() => {
          const frame = document.querySelector(".contract-original-view iframe");
          return frame?.clientHeight > 1600 && frame.contentDocument?.documentElement.scrollHeight <= frame.clientHeight + 2;
        })()`, "长 Word 预览已展开，内部不滚动");
        await invoke("closeAllDialogs");
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
  }, { type: "workflow" });
  await check("CORE/项目改名后报价用新名称，仍可查看原送审名称", async () => {
    const demo = addCustomerAndProject(f.db, f.salesA, "报价项目更名");
    const version = createQuote(f.db, f.salesA, sampleQuoteInput(demo.customer.id, demo.project.id, "RENAME"));
    submitDemoQuote(f.db, f.salesA, version.id, {}, config);
    for (const actor of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, actor, version.id, { decision: "APPROVED", comment: "虚构审批" });
    await invoke("go", "customers");
    await invoke("showCustomerDetailPage", demo.customer.id, "projects");
    await click(`[data-project-edit="${demo.project.id}"]`);
    await wait("document.querySelector('#project-name')", "编辑项目机会");
    const renamed = "虚构报价项目改名后";
    await set("#project-name", renamed);
    await submit(true);
    await click('#customer-detail-page [data-customer-tab="quotes"]');
    const archive = `#customer-detail-page tr:has([data-quote-view="${version.id}"])`;
    assert.equal(await textOf(`${archive} [data-label="所属项目"]`), renamed);
    await invoke("go", "quotes");
    try {
      await set("#quote-search", renamed);
      await click('[data-action="apply-quote-filters"]');
      await wait(`document.querySelector('[data-quote-view="${version.id}"]')`, "按新项目名找到报价");
      await click(`[data-quote-view="${version.id}"]`);
      await wait("document.querySelector('.dialog .quote-view-meta strong')", "报价项目详情");
      assert.equal(await textOf(".dialog .quote-view-meta strong"), renamed);
      assert.equal(await textOf(".dialog .quote-view-meta small"), "送审时项目名称：" + demo.project.name);
      await invoke("closeAllDialogs");
    } finally {
      await click('[data-action="reset-quote-filters"]');
    }
  }, { type: "workflow" });
  await check("CORE/上传报价下拉可按客户简称搜索并联动项目", async () => {
    const demo = addCustomerAndProject(f.db, f.salesA, "下拉搜索");
    const alias = "报价搜索别名";
    f.db.prepare("UPDATE customers SET short_name = ? WHERE id = ?").run(alias, demo.customer.id);
    const customerTrigger = '.select-search-control:has(> #uploaded-quote-customer) > button';
    const projectTrigger = '.select-search-control:has(> #uploaded-quote-project) > button';
    const search = '.select-search-panel:popover-open input';
    const result = '.select-search-panel:popover-open [role="option"]';
    await openForm("openUploadedQuoteEditor");
    await click(customerTrigger);
    assert.equal(await evaluate(`document.activeElement.matches(${JSON.stringify(search)})`), true);
    await set(search, "无匹配客户关键字");
    assert.equal(await textOf(".select-search-panel:popover-open [role=status]"), "没有找到匹配项");
    assert.equal(await evaluate("document.querySelector('#uploaded-quote-customer').value"), "");
    await set(search, alias);
    assert.equal(await textOf(result), demo.customer.fullName);
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate("document.querySelector('#uploaded-quote-customer').value"), demo.customer.id);
    await click(projectTrigger);
    assert.match(await textOf(".select-search-panel:popover-open [role=listbox]"), /虚构项目下拉搜索/);
    await set(search, project.name);
    assert.equal(await textOf(".select-search-panel:popover-open [role=status]"), "没有找到匹配项");
    await evaluate(`document.querySelector(${JSON.stringify(search)}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))`);
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(search)}))`), true);
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    assert.equal(await evaluate("Boolean(document.querySelector('#uploaded-quote-project') && !document.querySelector('.select-search-panel:popover-open'))"), true);
  }, { type: "workflow" });
  await check("CORE/上传报价完整保存", async () => {
    await openForm('openUploadedQuoteEditor', null, customer.id); await set('#uploaded-quote-project', project.id); await set('#uploaded-quote-amount', '100000');
    await set('#uploaded-quote-research-contact', '虚构研发'); await set('#uploaded-quote-research-days', '0'); await set('#uploaded-quote-research-cost', '0');
    await attach('#uploaded-quote-file', 'upload.pdf', pdf); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/调价必填与完整保存", async () => {
    await openForm('openApprovedQuoteRevisionDialog', uploadedApproved.id); await submit(/调价原因/);
    const longReason = "虚构调价原因用于多尺寸排版验证。".repeat(60).slice(0, 490);
    await set('#quote-revision-reason', longReason); await set('#quote-adjustment-amount', '90000');
    await attach('#quote-adjustment-pdf', 'adjustment.pdf', quoteBindingPdfFixture({ customer: customer.fullName, gross: '90,000.00' })); await submit(true);
    const adjusted = f.db.prepare("SELECT current_version_id AS id FROM quotes WHERE id = ?").get(uploadedApproved.quoteId);
    await openForm("openQuoteView", adjusted.id);
    assert.match(await textOf(".quote-record-adjustment .quote-record-amount-change"), /100,000.*90,000/);
    // Window resize intentionally closes remark popovers, so verify the click before the width sweep.
    const shownReason = await evaluate('(() => { document.querySelector(".quote-record-adjustment [data-quote-comment]").click(); return document.querySelector("#quote-comment-hint")?.textContent; })()');
    assert.equal(shownReason, longReason);
    await auditRecordDetailLayout(".quote-inline-attachments", ".quote-system-panel", { adjustment: true });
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
    await invoke("go", "survey-records");
    const rowCell = `tr:has([data-survey-record-open="${record.id}"]) td[data-label="发起时间"]`;
    await wait(`Boolean(document.querySelector(${JSON.stringify(rowCell)})?.textContent.trim().match(/\\d/))`, "调研列表显示发起时间");
    await assertPlainSubmissionTime(rowCell);
    await openForm("openSurveyRecordDetail", record.id);
    await assertPlainSubmissionTime('.dialog .quote-record-submission td[data-label="时间"]');
    assert.deepEqual(await approvalTimelineStages(), ["提交审批"]);
    await auditRecordDetailLayout(".survey-information-card", ".quote-approval-panel");
  }, { type: 'workflow' });
  const pendingReview = f.db.prepare("SELECT id FROM survey_feasibility_reviews WHERE survey_record_id = ? LIMIT 1").get(record.id);
  await login(core, f.manager, managerSession);
  await check("CORE/只读项目机会卡片间距", async () => {
    await invoke("go", "customers");
    await invoke("showCustomerDetailPage", customer.id);
    await click("#customer-detail-page [data-customer-tab=projects]");
    assert.equal(await textOf("#customer-detail-page .customer-project-section > .card-head > .tag"), "只读");
    try {
      for (const width of [1440, 390]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
        assert.equal(await evaluate(`(() => {
          const section = document.querySelector("#customer-detail-page .customer-project-section");
          const head = section.querySelector(".card-head").getBoundingClientRect();
          const card = section.querySelector(".customer-project-card").getBoundingClientRect();
          return Math.abs(card.top - head.bottom - 14) < 1 && card.left >= 0 && card.right <= innerWidth + 1;
        })()`), true, `只读项目卡片在 ${width}px 视口与标题分隔线保留 14px 间隔`);
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
  }, { type: "workflow" });
  await check("CORE/调研审批查看与处理", async () => { await openForm('openSurveyReview', pendingReview.id); await invoke('closeAllDialogs'); await openForm('openSurveyReview', pendingReview.id, {deciding:true}); await submit(); }, { type: 'form' });
  await check("CORE/报价审批退回原因与处理", async () => {
    await invoke("go", "quotes");
    await assertPlainSubmissionTime(`tr:has([data-quote-view="${uploaded.id}"]) td[data-label="发起时间"]`);
    await openForm('openQuoteDecisionDialog', uploaded.id);
    await assertPlainSubmissionTime('.dialog .quote-record-submission td[data-label="时间"]');
    assert.deepEqual(await approvalTimelineStages(), ["提交审批"]);
    await wait("document.querySelector('.quote-file-view .quote-pdf-page canvas')", "报价 PDF 渲染");
    assert.match(await textOf('.quote-file-view [data-pdf-status]'), /上下滚动查看/);
    assert.equal(await evaluate("(() => {const body=document.querySelector('.document-reading-dialog .dialog-body'); const file=body.querySelector('.quote-pdf-viewport'); body.scrollTop=140; return body.scrollTop>0 && file.scrollTop===0 && getComputedStyle(file).maxHeight==='none';})()"), true);
    assert.match(await textOf('.quote-approval-summary'), /本次审批/);
    await auditRecordDetailLayout(".quote-inline-attachments", ".quote-system-panel");
    await click('input[name="quote-decision"][value="REJECTED"]'); await set('#quote-comment', ''); await submit(/原因/); await set('#quote-comment', '虚构退回原因'); await submit(true);
  }, { type: 'workflow' });
  await check("CORE/合同审批退回原因与处理", async () => {
    await invoke("go", "contracts");
    await assertPlainSubmissionTime(`tr:has([data-uploaded-contract-view="${contract.id}"]) td[data-label="发起时间"]`);
    await openForm('openUploadedContractView', contract.id, true);
    await assertPlainSubmissionTime('.dialog .quote-record-submission td[data-label="时间"]');
    assert.deepEqual(await approvalTimelineStages(), ["提交审批"]);
    await click('input[name="uploaded-contract-decision"][value="REJECTED"]'); await submit(/原因/); await set('#uploaded-contract-comment', '虚构合同退回原因'); await submit(true);
    await openForm('openUploadedContractView', contract.id);
    assert.equal(await textOf('.dialog .quote-record-return .quote-record-comment'), '虚构合同退回原因');
    assert.deepEqual(await approvalTimelineStages(), ["提交审批", "研发部经理"]);
    assert.match(await textOf('.quote-approval-records tbody'), /退回/);
    await auditRecordDetailLayout(".contract-original-view", ".quote-system-panel");
    await invoke('closeAllDialogs');
  }, { type: 'workflow' });

  await login(core, f.salesA, ownerSession);
  await check("CORE/报价退回后更换项目并按报价单重新送审", async () => {
    const target = createProject(f.db, f.salesA, customer.id, { name: "虚构换项目检查" });
    const draft = f.db.prepare("SELECT current_version_id AS id FROM quotes WHERE id = ?").get(uploaded.quoteId);
    await openForm("openUploadedQuoteEditor", draft.id);
    assert.equal(await evaluate("document.querySelector('#uploaded-quote-project').disabled"), false);
    assert.equal(await evaluate("document.querySelector('#uploaded-quote-customer').disabled"), true);
    await set("#uploaded-quote-project", target.id);
    await submit(true);
    await openForm("openQuoteView", uploaded.id);
    assert.equal(await textOf(".quote-view-meta strong"), project.name);
    await click('[data-context-help="quote"] summary');
    assert.equal(await evaluate("!!document.querySelector('.dialog [data-context-help=quote][open]')"), true);
    assert.match(await textOf("[data-context-help=quote]"), /再次|再点|再提交/);
    await invoke("closeAllDialogs");
    await openForm("openQuoteSubmitDialog", draft.id);
    await set("#quote-requirement-source", "QUOTE_DOCUMENT");
    await submit(true);
    const saved = f.db.prepare("SELECT snapshot_json FROM quote_versions WHERE id = ?").get(draft.id);
    const snapshot = JSON.parse(saved.snapshot_json);
    assert.equal(snapshot.project.id, target.id);
    assert.equal(snapshot.surveyReview, null);
    await openForm("openQuoteView", draft.id);
    assert.deepEqual(await approvalTimelineStages(), ["提交审批", "研发部经理", "重新提交"]);
    assert.equal(await textOf(".dialog .quote-record-return .quote-record-comment"), "虚构退回原因");
  }, { type: "workflow" });
  await check("CORE/调研和合同退回重提后，提交行按顺序保留", async () => {
    await login(core, f.manager, managerSession);
    await openForm("openSurveyReview", pendingReview.id, { deciding: true });
    await click('input[name="survey-review-result"][value="NOT_FEASIBLE"]');
    await set("#survey-review-reason", "虚构调研退回原因");
    await submit(true);
    await login(core, f.salesA, ownerSession);
    await evaluate(`(() => {const trigger=document.querySelector('#content'); trigger.dataset.surveyReviewSubmit=${JSON.stringify(record.id)}; return __ui.functions.openSurveyReviewSubmission(trigger);})()`);
    await set("#survey-review-scope", "虚构第二次评审范围");
    await submit(true);
    await openForm("openSurveyRecordDetail", record.id);
    assert.deepEqual(await approvalTimelineStages(), ["提交审批", "研发部经理", "重新提交"]);
    assert.equal(await textOf(".dialog .quote-record-return .quote-record-comment"), "虚构调研退回原因");
    await invoke("closeAllDialogs");

    await openForm("openUploadedContractEditor", null, contract.id);
    await attach("#uploaded-contract-file", "contract-revised.pdf", pdf);
    await submit(true);
    const nextContract = f.db.prepare("SELECT current_version_id AS id FROM uploaded_contracts WHERE id = ?").get(contract.contractId);
    await openForm("openUploadedContractSubmit", nextContract.id);
    await set("#contract-approved-quote", approved.id);
    await submit(true);
    await openForm("openUploadedContractView", nextContract.id);
    assert.deepEqual(await approvalTimelineStages(), ["提交审批", "研发部经理", "重新提交"]);
    assert.equal(await textOf(".dialog .quote-record-return .quote-record-comment"), "虚构合同退回原因");
  }, { type: "workflow" });
  await check("CORE/管理员授权和撤销历史报价开关处理人", async () => {
    const sample = addCustomerAndProject(f.db, f.salesA, "网页历史报价处理人");
    const selector = '[data-contract-legacy-operator="' + f.salesA.id + '"]';
    await login(core, f.admin, adminSession);
    await invoke("go", "settings");
    await click("[data-settings-view=legacy-operators]");
    await click(selector);
    await wait("document.querySelector(" + JSON.stringify(selector) + ").dataset.assigned === 'false'", "授权保存");
    await login(core, f.salesA, ownerSession);
    await invoke("go", "customers");
    await invoke("showCustomerDetailPage", sample.customer.id);
    assert.equal(await evaluate("!!document.querySelector('#nav [data-page=settings]')"), false);
    await click("[data-customer-legacy-access]");
    await wait("!!document.querySelector('#legacy-access-enabled')", "授权者看到客户资格入口");
    await set("#legacy-access-enabled", "true"); await submit(true);
    await login(core, f.admin, adminSession);
    await invoke("go", "settings");
    await click("[data-settings-view=legacy-operators]");
    await click(selector);
    await wait("document.querySelector(" + JSON.stringify(selector) + ").dataset.assigned === 'true'", "撤销保存");
    await login(core, f.salesA, ownerSession);
    await invoke("go", "customers");
    await invoke("showCustomerDetailPage", sample.customer.id);
    assert.equal(await evaluate("!!document.querySelector('[data-customer-legacy-access]')"), false);
  }, { type: "workflow" });
  await check("CORE/历史报价免逐单复核且资格满 24 小时自动关闭", async () => {
    const demo = addCustomerAndProject(f.db, f.salesA, "网页历史报价");
    await login(core, f.admin, adminSession);
    await invoke("go", "customers");
    await invoke("showCustomerDetailPage", demo.customer.id);
    assert.equal(await evaluate("document.querySelector('[data-customer-legacy-access]').parentElement === document.querySelector('[data-action=return-customer-list]').parentElement"), true);
    await click("[data-customer-legacy-access]");
    await wait("!!document.querySelector('#legacy-access-enabled')", "打开历史报价客户资格");
    assert.equal(await evaluate("document.querySelector('#legacy-access-enabled').value"), "false");
    assert.equal(await evaluate("!!document.querySelector('#legacy-access-reason')"), false);
    await set("#legacy-access-enabled", "true");
    await submit(true);

    await login(core, f.salesA, ownerSession);
    await invoke("go", "contracts");
    await openForm("openUploadedContractEditor", demo.customer.id, null, demo.project.id);
    await attach("#uploaded-contract-file", "synthetic-legacy-contract.pdf", pdf); await submit(true);
    const versionId = f.db.prepare("SELECT current_version_id AS id FROM uploaded_contracts WHERE customer_id=?").get(demo.customer.id).id;
    await click('[data-uploaded-contract-submit="' + versionId + '"]');
    await wait("!!document.querySelector('.dialog-foot [data-uploaded-contract-legacy-request]')", "申请入口在弹窗底部");
    await click('[data-context-help="contract"] summary');
    assert.equal(await evaluate("!!document.querySelector('.dialog [data-context-help=contract][open]') && !!document.querySelector('.dialog-foot [data-uploaded-contract-legacy-request]')"), true);
    assert.equal(await textOf(".dialog-foot [data-uploaded-contract-legacy-request]"), "申请历史报价");
    assert.equal(await evaluate("!!document.querySelector('#dialog-submit')"), false);
    await click("[data-uploaded-contract-legacy-request]");
    await wait("!!document.querySelector('#legacy-proof-file')", "打开历史报价申请");
    assert.equal(await evaluate("document.querySelector('#legacy-proof-file').accept"), ".pdf,application/pdf");
    assert.match(await textOf("#legacy-proof-hint"), /仅支持 PDF/);
    await set("#legacy-quoted-on", "2025-06-20");
    await set("#legacy-contract-amount", "125000.00");
    await set("#legacy-scope-note", "虚构项目范围与报价一致");
    await attach("#legacy-proof-file", "synthetic-legacy-proof.pdf", pdf);
    assert.equal(await evaluate("!!document.querySelector('.dialog-body input[type=checkbox]')"), false);
    await submit(true);
    assert.match(await textOf("#dialog-submit"), /历史报价送审/);
    assert.equal(await textOf(".dialog-foot [data-uploaded-contract-legacy-request]"), "重新提交凭据");
    await cdp("Emulation.setDeviceMetricsOverride", { width: 320, height: 844, deviceScaleFactor: 1, mobile: false });
    try {
      assert.equal(await evaluate("(() => { const g=document.querySelector('.dialog-footer-actions'); const a=[...g.querySelectorAll('button')].map(b=>b.getBoundingClientRect()); return a.length===3 && a.every(b=>Math.abs(b.top-a[0].top)<1 && b.left>=0 && b.right<=innerWidth); })()"), true);
    } finally { await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }); }
    await submit(true);
    await openForm("openUploadedContractView", versionId);
    assert.match(await textOf(".quote-system-panel"), /送审依据：历史报价/);
    assert.match(await textOf(".quote-system-panel"), /客户历史报价资格/);
    await invoke("closeAllDialogs");

    f.db.prepare("UPDATE contract_legacy_quote_access SET changed_at=? WHERE customer_id=?")
      .run(new Date(Date.now() - 25 * 3600000).toISOString(), demo.customer.id);
    await login(core, f.admin, adminSession);
    await invoke("go", "customers");
    await invoke("showCustomerDetailPage", demo.customer.id);
    await click("[data-customer-legacy-access]");
    await wait("!!document.querySelector('#legacy-access-enabled')", "打开已过期的客户资格");
    assert.equal(await evaluate("document.querySelector('#legacy-access-enabled').value"), "false");
    assert.match(await textOf(".dialog-body"), /已到期关闭/);
    await invoke("closeAllDialogs");
    await invoke("go", "reminders");
    assert.equal(await evaluate("!!document.querySelector('[data-reminder-filter=legacy-access]')"), false);
  }, { type: "workflow" });
  await check("CORE/管理员配置外部链接，售前从侧栏使用", async () => {
    await login(core, f.admin, adminSession);
    await invoke("go", "settings");
    await click('[data-settings-view="external-links"]');
    await click('[data-action="edit-external-links"]');
    await wait("document.querySelector('[data-external-link-row]')", "外部链接配置窗口");
    await set("[data-external-link-row]:nth-child(1) [data-external-link-label]", "虚构资料入口");
    await set("[data-external-link-row]:nth-child(1) [data-external-link-url]", "https://example.com/catalog");
    await set("[data-external-link-row]:nth-child(2) [data-external-link-label]", "虚构工作台");
    await set("[data-external-link-row]:nth-child(2) [data-external-link-url]", "https://example.org/");
    await submit(true);
    await wait("document.querySelectorAll('#external-shortcuts a').length === 2", "管理员侧栏更新");
    await login(core, f.salesA, ownerSession);
    await wait("document.querySelectorAll('#external-shortcuts a').length === 2", "售前看见常用链接");
    const anchors = await evaluate("Array.from(document.querySelectorAll('#external-shortcuts a'), a => [a.href, a.target, a.rel])");
    assert.deepEqual(anchors, [["https://example.com/catalog", "_blank", "noopener noreferrer"], ["https://example.org/", "_blank", "noopener noreferrer"]]);
    assert.equal(await evaluate("Boolean(document.querySelector('[data-action=edit-external-links]'))"), false);
    await login(core, f.admin, adminSession);
    await invoke("go", "settings");
    await click('[data-settings-view="external-links"]');
    await click('[data-action="edit-external-links"]');
    await wait("document.querySelectorAll('[data-external-link-remove]').length === 2", "重开后保留已保存的地址");
    await click('[data-external-link-remove]');
    await click('[data-external-link-remove]');
    await submit(true);
    await wait("document.querySelector('#external-shortcuts').hidden", "移除全部后隐藏常用链接");
  }, { type: "workflow" });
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
  const loginUsername = 'ui-login-' + randomUUID();
  await check('管理员创建账号，首次登录须改密', async () => {
    await login(core, f.admin, adminSession);
    await invoke('go', 'settings');
    await click('[data-settings-view="accounts"]');
    await click('[data-action="new-user"]');
    await wait("Boolean(document.querySelector('#user-username'))", '创建用户表单');
    await set('#user-username', loginUsername);
    await set('#user-name', '虚构登录用户');
    await set('#user-manager', f.generalManager.id);
    await set('#user-password', loginSecret);
    await submit(true);
    assert.equal(f.db.prepare('SELECT must_change_password FROM users WHERE username = ?').get(loginUsername).must_change_password, 1);
  }, { type: 'workflow' });
  await cdp('Network.clearBrowserCookies'); await cdp('Page.navigate',{url:core}); await wait("Boolean(document.querySelector('#login-form'))",'登录页面');
  await check("登录品牌：桌面、手机与窄屏", async function verifyBrandedLogin(){
    const screenshots = path.join(repository, "outputs", "ui-check", "screenshots");
    fs.mkdirSync(screenshots, { recursive: true });
    try {
      for (const [width, height] of [[1440, 950], [390, 844], [320, 640]]) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await wait("Boolean(document.querySelector('.haihong-brand-icon')?.naturalWidth)", "登录品牌图标加载");
        assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true, "登录页不应横向溢出");
        assert.equal(await evaluate("document.querySelector('#password').type"), "password");
        assert.equal(await evaluate("document.querySelector('#password').autocomplete"), "current-password");
        assert.equal(await evaluate(`getComputedStyle(document.querySelector('.login-frame')).gridTemplateColumns.split(' ').length`), width > 760 ? 2 : 1);
        if (width > 320) {
          const shot = await cdp("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(path.join(screenshots, `login-brand-${width}.png`), Buffer.from(shot.data, "base64"));
        }
      }
    } finally {
      await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    }
}, { type: "responsive", page: "login" });
  await check('登录错误提示及强制改密',async()=>{
    await set('#username',loginUsername); await set('#password',password()); await evaluate("document.querySelector('#login-form').requestSubmit()");
    await wait("document.querySelector('#login-error')?.textContent.includes('用户名或密码错误')",'登录错误提示');
    await set('#password',loginSecret); await evaluate("document.querySelector('#login-form').requestSubmit()"); await wait("Boolean(document.querySelector('#change-password-form'))",'强制改密页面');
    assert.match(await textOf('main h1'), /临时密码/);
    const loadBeforeReload = pageLoadCount;
    await cdp('Page.reload');
    const deadline = Date.now() + 15000;
    while (pageLoadCount === loadBeforeReload && Date.now() < deadline) await pause(50);
    assert.ok(pageLoadCount > loadBeforeReload, '刷新未完成');
    await wait("Boolean(document.querySelector('#change-password-form'))", '刷新仍要求改密');
    await set('#current-password',loginSecret); await set('#new-password',freshSecret); await set('#confirm-password',password()); await evaluate("document.querySelector('#change-password-form').requestSubmit()");
    await wait("document.querySelector('#password-change-error')?.textContent.includes('不一致')",'密码不一致提示');
    await set('#confirm-password',freshSecret); await evaluate("document.querySelector('#change-password-form').requestSubmit()"); await wait("Boolean(document.querySelector('#nav'))",'改密后进入业务页面');
    await wait("Boolean(document.querySelector('.haihong-brand-mark img')?.naturalWidth)", "登录后侧栏使用同一品牌图标");
  },{type:'workflow'});
  await check("CORE/原型统一：业务筛选、设置标签和提醒搜索", async function crossCheckWorkspace() {
  await login(core, f.admin, adminSession);
  for (const key of ["survey-records", "quotes", "contracts", "templates"]) {
    await invoke("go", key);
    assert.equal(await evaluate("Boolean(document.querySelector('.workspace-filter .card-head h2') && document.querySelector('.workspace-results .customer-result-count'))"), true);
  }
  await invoke("go", "settings");
  for (const key of ["dictionary", "categories", "backup", "accounts"]) {
    await click(`[data-settings-view="${key}"]`);
    assert.equal(await evaluate("document.querySelector('[data-settings-section]:not([hidden])').dataset.settingsSection"), key);
    assert.equal(await evaluate('document.querySelector(\'[data-action="new-user"]\').hidden'), key !== "accounts");
  }
  await login(core, f.salesA, ownerSession);
  await invoke("go", "reminders");
  await click('[data-reminder-metric="all"]');
  assert.equal(await evaluate("document.querySelector('[data-reminder-filter][aria-pressed=true]').dataset.reminderFilter"), "all");
  await click('[data-reminder-filter="completed"]');
  await set("#reminder-search", "虚构待办");
  assert.match(await textOf(".reminder-results tbody"), /虚构待办/);
  await set("#reminder-search", "不存在的提醒UI测试");
  assert.match(await textOf(".reminder-results"), /暂无符合条件/);
  await set("#reminder-search", "");
}, { type: "workflow" });
  const imageDirectory=path.join(repository,'outputs','ui-check','screenshots'); fs.mkdirSync(imageDirectory,{recursive:true});
  for(const [label, width, height, actor, session, page, dialog] of [
    ['customers-desktop',1440,1000,f.salesA,ownerSession,'customers',null],
    ['customers-mobile',390,844,f.salesA,ownerSession,'customers',null],
    ['customer-detail-desktop',1440,1000,f.salesA,ownerSession,'customers',customer.id],
    ['customer-detail-mobile',390,844,f.salesA,ownerSession,'customers',customer.id],
    ['customer-edit-desktop',1440,1000,f.salesA,ownerSession,'customers',{ customer: customer.id }],
    ['settings-mobile',390,844,f.admin,adminSession,'settings',null],
    ['quote-desktop',1440,1000,f.salesA,ownerSession,'quotes',['openQuoteView',uploadedApproved.id]],
    ['templates-mobile',390,844,f.admin,adminSession,'templates',null],
    ['quotes-list-desktop',1440,1000,f.salesA,ownerSession,'quotes',null],
    ['contracts-list-desktop',1440,1000,f.salesA,ownerSession,'contracts',null],
    ['survey-list-desktop',1440,1000,f.salesA,ownerSession,'survey-records',null],
    ['survey-detail-desktop',1440,1000,f.salesA,ownerSession,'survey-records',['openSurveyRecordDetail',record.id]],
    ['reminders-desktop',1440,1000,f.salesA,ownerSession,'reminders',null],
    ['templates-desktop',1440,1000,f.admin,adminSession,'templates',null],
    ['settings-desktop',1440,1000,f.admin,adminSession,'settings',null]
  ]) await check(`截图核验/${label}`,async()=>{
    await login(core,actor,session); await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false}); await invoke('go',page);
    if (Array.isArray(dialog)) await openForm(dialog[0],...dialog.slice(1));
    else if (dialog) {
      const id = dialog.customer || dialog;
      await click(`#customer-directory .customer-name-link[data-customer-open="${id}"]`);
      await wait("Boolean(document.querySelector('#customer-detail-title'))", "截图前打开详情");
      if (dialog.customer) {
        await click('#customer-detail-page [data-customer-edit]');
        await wait("Boolean(document.querySelector('.customer-prototype-dialog'))", "截图前打开编辑弹窗");
      }
    }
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

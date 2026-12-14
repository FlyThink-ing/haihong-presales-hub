import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { loadConfig } from "../server/config.js";
import { createContact, createFollowup } from "../server/customer-activity-service.js";
import { createQuote } from "../server/quote-service.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";

test("CORE 模式开放客户、报价、合同审批和管理员必要能力", async () => {
  const f = setupBase();
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "首发");
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id, "CORE"));
  const outside = addCustomerAndProject(f.db, f.salesOther, "其他部门");
  createContact(f.db, f.salesOther, outside.customer.id, { name: "虚构跨团队联系人" });
  const outsideQuote = createQuote(f.db, f.salesOther, sampleQuoteInput(outside.customer.id, outside.project.id, "OUTSIDE"));
  submitDemoQuote(f.db, f.salesOther, outsideQuote.id);
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.manager, f.generalManager, f.vp], {
    launchProfile: "CORE",
    dataMode: "TEST"
  });
  try {
    const runtime = await api.request(f.salesA, "/api/runtime");
    assert.equal(runtime.status, 200);
    assert.deepEqual(runtime.body, { launchProfile: "CORE", dataMode: "TEST", enabledModules: ["customers", "quotes", "survey-records", "contracts", "templates", "reminders", "admin"], contractLegacyQuotes: true, contractLegacyOperators: true });

    assert.equal((await api.request(f.salesA, "/api/customers")).status, 200);
    assert.equal((await api.request(f.salesA, "/api/quotes")).status, 200);
    assert.equal((await api.request(f.salesA, "/api/projects")).status, 200);
    assert.equal((await api.request(f.admin, "/api/users")).status, 200);

    const workspace = await api.request(f.salesA, `/api/customers/${customer.id}/core-workspace`);
    assert.equal(workspace.status, 200);
    assert.deepEqual(Object.keys(workspace.body).sort(), ["contacts", "customer", "followups", "permissions", "projects", "quotes", "surveyRecords", "uploadedContracts"]);
    assert.equal(workspace.body.projects[0].id, project.id);
    assert.equal(workspace.body.projects[0].stage, null, "历史项目阶段保留为待确认");
    assert.deepEqual(workspace.body.uploadedContracts, []);
    assert.equal(workspace.body.quotes[0].id, quote.id);
    assert.deepEqual(workspace.body.followups, []);
    assert.equal("contracts" in workspace.body, false);
    assert.equal("surveys" in workspace.body, false);

    const ownCustomers = (await api.request(f.salesA, "/api/customers")).body;
    assert.deepEqual(ownCustomers.items.map(item => item.id), [customer.id]);
    assert.deepEqual((await api.request(f.salesA, "/api/quotes")).body.items.map(item => item.id), [quote.id]);
    assert.equal((await api.request(f.salesA, `/api/customers/${outside.customer.id}/core-workspace`)).status, 404);
    assert.equal((await api.request(f.salesA, `/api/quote-versions/${outsideQuote.id}`)).status, 404);
    for (const actor of [f.manager, f.generalManager, f.vp]) {
      const directory = await api.request(actor, "/api/customers");
      assert.equal(directory.status, 200);
      assert.deepEqual(new Set(directory.body.items.map(item => item.id)), new Set([customer.id, outside.customer.id]));
      assert.equal(directory.body.statusCounts["初期接洽"], 2);
      assert.ok(directory.body.filterOptions.owners.some(owner => owner.id === f.salesOther.id));
      const entry = await api.request(actor, `/api/customers/${outside.customer.id}/core-workspace`);
      assert.equal(entry.status, 200);
      assert.deepEqual(entry.body.permissions, { canEditCustomer: false, canMaintainActivity: false, canSupplementRegisteredOn: false, canManageContractLegacyAccess: false });
      assert.equal("followups" in entry.body, false);
      assert.equal(entry.body.contacts[0].name, "虚构跨团队联系人");
      assert.equal(entry.body.quotes[0].currentApprovalStage, "MANAGER");
      const quotes = await api.request(actor, "/api/quotes");
      assert.deepEqual(new Set(quotes.body.items.map(item => item.id)), new Set([quote.id, outsideQuote.id]));
      assert.equal((await api.request(actor, `/api/quote-versions/${quote.id}`)).body.status, "DRAFT");
      assert.deepEqual((await api.request(actor, "/api/quotes/pending/mine")).body.items, []);
      assert.equal((await api.request(actor, `/api/quote-versions/${outsideQuote.id}/decision`, "POST", { decision: "APPROVED" })).status, 403);
      assert.equal((await api.request(actor, `/api/quote-versions/${quote.id}`, "PATCH", {})).status, 403);
      assert.equal((await api.request(actor, `/api/customers/${outside.customer.id}`, "PATCH", { notes: "禁止越权写入" })).status, 404);
      assert.ok([403, 404].includes((await api.request(actor, `/api/customers/${outside.customer.id}/registered-on`, "PATCH", { registeredOn: "2026-11-10" })).status));
    }

    const quoteAttachments = await api.request(f.salesA, `/api/attachments?targetType=QUOTE_VERSION&targetId=${quote.id}`);
    assert.equal(quoteAttachments.status, 200);
    const customerAttachments = await api.request(f.salesA, `/api/attachments?targetType=CUSTOMER&targetId=${customer.id}`);
    assert.equal(customerAttachments.status, 404);
    assert.equal(customerAttachments.body.error.code, "MODULE_DISABLED");

    const blocked = [
      "/api/dashboard",
      "/api/map",
      "/api/surveys",
      "/api/contracts",
      "/api/sop",
      "/api/imports/customer",
      "/api/admin/survey-templates",
      `/api/customers/${customer.id}/workspace`,
      `/api/customers/${customer.id}/followups/export-docx`
    ];
    for (const route of blocked) {
      const response = await api.request(f.salesA, route);
      assert.equal(response.status, 404, route);
      assert.equal(response.body.error.code, "MODULE_DISABLED", route);
    }
  } finally {
    await api.close();
    f.db.close();
  }
});

test("CORE 跟进无需选择对象，按实际日期追加并继承客户跟进权限", async () => {
  const f = setupBase();
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "跟进");
  const other = addCustomerAndProject(f.db, f.salesB, "另一客户").customer;
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.manager, f.generalManager, f.vp], { launchProfile: "CORE" });
  try {
    const workspace = `/api/customers/${customer.id}/core-workspace`;
    const route = `/api/customers/${customer.id}/followups`;
    const onlineInput = { method: "ONLINE", occurredAt: "2026-11-17", content: "确认接口清单\n约定下周沟通" };
    for (const [change, code] of [
      [{ method: "MEETING" }, "FOLLOWUP_METHOD_INVALID"],
      [{ occurredAt: "" }, "FOLLOWUP_TIME_INVALID"],
      [{ occurredAt: "2026-11-31" }, "FOLLOWUP_TIME_INVALID"],
      [{ occurredAt: "2026-11-31T10:45:00+08:00" }, "FOLLOWUP_TIME_INVALID"],
      [{ content: "  " }, "FOLLOWUP_CONTENT_REQUIRED"],
      [{ content: { text: "虚构内容" } }, "FOLLOWUP_CONTENT_REQUIRED"]
    ]) {
      const invalid = await api.request(f.salesA, route, "POST", { ...onlineInput, ...change });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.code, code);
    }
    assert.deepEqual((await api.request(f.salesA, route)).body.items, []);

    const online = await api.request(f.salesA, route, "POST", onlineInput);
    const onsite = await api.request(f.salesA, route, "POST", {
      method: "ONSITE", occurredAt: "2026-11-15T17:00:00Z", content: "拜访并记录现场需求",
      recordedBy: { id: f.salesB.id }, followupScope: "PROJECT", projectId: project.id, nextAction: "不要从首发表单附加工作",
      nextReminder: { remindAt: "2026-11-30T09:00:00Z" }
    });
    assert.equal(online.status, 201);
    assert.equal(onsite.status, 201);
    assert.equal(onsite.body.reminder, null);
    assert.equal(f.db.prepare("SELECT project_id FROM followups WHERE id = ?").get(onsite.body.followup.id).project_id, project.id);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM reminders").get().count, 0);
    assert.equal(online.body.followup.occurredAt, "2026-11-17");
    assert.equal(online.body.followup.occurredOn, "2026-11-17");
    assert.equal(online.body.followup.occurredPrecision, "DAY");
    assert.equal(f.db.prepare("SELECT is_historical FROM followups WHERE id = ?").get(online.body.followup.id).is_historical, 0);
    assert.equal(onsite.body.followup.occurredOn, "2026-11-16");
    assert.equal(onsite.body.followup.occurredAt, "2026-11-15T17:00:00.000Z");
    assert.equal(online.body.followup.content, onlineInput.content);
    assert.equal(online.body.followup.project, null);
    assert.equal(online.body.followup.followupScope, null);
    assert.equal(onsite.body.followup.nextAction, "");
    assert.equal(onsite.body.followup.recordedBy.id, f.salesA.id);

    const records = [online.body.followup, onsite.body.followup];
    assert.deepEqual((await api.request(f.salesA, workspace)).body.followups, records);
    assert.deepEqual((await api.request(f.manager, route)).body.items, records);
    assert.deepEqual((await api.request(f.admin, route)).body.items, records);
    assert.deepEqual((await api.request(f.salesB, `/api/customers/${other.id}/core-workspace`)).body.followups, []);
    assert.equal((await api.request(f.manager, route, "POST", onlineInput)).status, 403);
    for (const actor of [f.salesB, f.generalManager, f.vp]) {
      assert.equal((await api.request(actor, route)).status, 404);
      assert.equal((await api.request(actor, route, "POST", onlineInput)).status, 404);
    }
    assert.equal((await api.request(f.salesA, `/api/followups/${onsite.body.followup.id}`, "PATCH", {})).body.error.code, "MODULE_DISABLED");
    assert.equal((await api.request(f.salesA, `${route}/export-docx`, "POST", {})).body.error.code, "MODULE_DISABLED");

    const transfer = await api.request(f.admin, `/api/customers/${customer.id}/transfer`, "POST", { newOwnerId: f.salesB.id, reason: "测试交接" });
    assert.equal(transfer.status, 200);
    assert.equal((await api.request(f.salesA, route)).status, 404);
    assert.equal((await api.request(f.salesA, route, "POST", onlineInput)).status, 404);
    assert.deepEqual((await api.request(f.salesB, workspace)).body.followups, records);
  } finally {
    await api.close();
    f.db.close();
  }
});

test("跟进汇总按中国日期筛选，合计、分页与客户转让均按当前权限", async () => {
  const f = setupBase();
  const own = addCustomerAndProject(f.db, f.salesA, "汇总甲").customer;
  const team = addCustomerAndProject(f.db, f.salesB, "汇总乙").customer;
  const outside = addCustomerAndProject(f.db, f.salesOther, "汇总丙").customer;
  f.db.prepare("UPDATE customers SET short_name = ? WHERE id = ?").run("北岸别称", own.id);
  const record = (actor, customerId, occurredAt, method, content) =>
    createFollowup(f.db, actor, customerId, { occurredAt, method, content }, { basic: true }).followup;
  const firstDay = record(f.salesA, own.id, "2026-11-15T16:00:00Z", "ONLINE", "接口方案进度 50%");
  const laterRegistration = record(f.salesA, own.id, "2026-11-16", "ONSITE", "现场复核接口");
  const lastDay = record(f.salesB, team.id, "2026-11-22T15:59:59Z", "ONLINE", "复核验收安排");
  const outsideTeam = record(f.salesOther, outside.id, "2026-11-17", "ONSITE", "外团队拜访");
  record(f.salesA, own.id, "2026-11-15T15:59:59Z", "ONLINE", "起始日期前");
  record(f.salesA, own.id, "2026-11-22T16:00:00Z", "ONLINE", "结束日期后");
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.salesOther, f.manager, f.generalManager, f.vp], { launchProfile: "CORE" });
  const endpoint = "/api/customers/followup-summary";
  const summary = (actor, filters = {}) => api.request(actor, `${endpoint}?${new URLSearchParams({ from: "2026-11-16", to: "2026-11-22", ...filters })}`);
  const recordIds = value => value.items.map(item => item.id);
  try {
    const admin = await summary(f.admin);
    assert.equal(admin.status, 200);
    assert.equal(admin.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(recordIds(admin.body), [lastDay.id, outsideTeam.id, laterRegistration.id, firstDay.id]);
    assert.equal(admin.body.recordCount, 4);
    assert.equal(admin.body.customerCount, 3);
    assert.equal(admin.body.items[0].occurredOn, "2026-11-22");
    assert.equal(admin.body.items[3].occurredOn, "2026-11-16");
    assert.equal("occurredAt" in admin.body.items[0], false);
    assert.equal(admin.body.items[0].recordedBy.displayName, f.salesB.displayName);

    assert.deepEqual(recordIds((await summary(f.salesA)).body), [laterRegistration.id, firstDay.id]);
    assert.deepEqual(recordIds((await summary(f.salesB)).body), [lastDay.id]);
    assert.deepEqual(recordIds((await summary(f.salesOther)).body), [outsideTeam.id]);
    for (const actor of [f.manager, f.generalManager, f.vp]) {
      const report = await summary(actor);
      assert.equal(report.status, 200);
      assert.deepEqual(recordIds(report.body), recordIds(admin.body));
      assert.equal(report.body.customerCount, 3);
    }
    assert.equal((await summary(f.salesB, { customer: "北岸", keyword: "接口" })).body.recordCount, 0);
    assert.equal((await api.request(f.vp, `/api/customers/${own.id}/followups`)).status, 404, "汇总不扩大客户档案的跟进权限");
    const archive = (await api.request(f.salesA, `/api/customers/${own.id}/core-workspace`)).body;
    assert.deepEqual(archive.followups.filter(item => item.occurredOn === "2026-11-16").map(item => item.id), [laterRegistration.id, firstDay.id]);
    assert.deepEqual(recordIds((await summary(f.admin, { customer: "北岸", method: "ONLINE", keyword: "50%" })).body), [firstDay.id]);
    assert.deepEqual(recordIds((await summary(f.admin, { customer: "虚构客户汇总乙有限公司", to: "2026-11-21" })).body), []);
    assert.equal((await summary(f.admin, { from: "2026-11-31" })).body.error.code, "FOLLOWUP_FILTER_DATE_INVALID");
    assert.equal((await summary(f.admin, { from: "2026-11-23" })).body.error.code, "FOLLOWUP_FILTER_RANGE_INVALID");
    assert.equal((await summary(f.admin, { page: "0" })).body.error.code, "FOLLOWUP_PAGE_INVALID");

    for (let index = 1; index <= 30; index++) record(f.salesA, own.id, "2026-11-20", "ONLINE", `记录 ${index}`);
    const pageOne = (await summary(f.salesA)).body;
    const pageTwo = (await summary(f.salesA, { page: 2 })).body;
    assert.equal(pageOne.totalPages, 2);
    assert.equal(pageOne.items.length, 30);
    assert.equal(pageTwo.recordCount, 32);
    assert.equal(pageTwo.customerCount, 1);
    assert.deepEqual(recordIds(pageTwo), [laterRegistration.id, firstDay.id]);

    const transfer = await api.request(f.admin, `/api/customers/${own.id}/transfer`, "POST", { newOwnerId: f.salesOther.id, reason: "测试跨团队转让" });
    assert.equal(transfer.status, 200);
    assert.equal((await summary(f.salesA)).body.recordCount, 0);
    assert.equal((await summary(f.manager)).body.recordCount, 34);
    assert.equal((await summary(f.salesOther)).body.recordCount, 33);
  } finally {
    await api.close();
    f.db.close();
  }
});

test("部署配置严格区分首发范围、数据模式和可信代理", () => {
  const config = loadConfig({ HH_LAUNCH_PROFILE: "core", HH_DATA_MODE: "production", HH_TRUST_PROXY: "loopback" }, process.cwd());
  assert.equal(config.launchProfile, "CORE");
  assert.equal(config.dataMode, "PRODUCTION");
  assert.equal(config.trustProxy, "loopback");
  assert.throws(() => loadConfig({ HH_LAUNCH_PROFILE: "UNKNOWN" }, process.cwd()), /HH_LAUNCH_PROFILE/);
  assert.throws(() => loadConfig({ HH_DATA_MODE: "DEMO" }, process.cwd()), /HH_DATA_MODE/);
  assert.throws(() => loadConfig({ HH_TRUST_PROXY: "true" }, process.cwd()), /HH_TRUST_PROXY/);
  assert.equal(Object.hasOwn(loadConfig({ HH_QUOTE_STANDARD_TEMPLATE_PATH: "deployment.env" }), "quoteStandardTemplatePath"), false);
});

test("首发页面使用运行时能力控制入口且没有自助注册文案", () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  assert.match(source, /await api\("\/api\/runtime"\)/);
  assert.match(source, /if \(isCoreLaunch\(\)\)/);
  assert.match(source, /\/core-workspace/);
  assert.doesNotMatch(source, />\s*注册\s*</);
  assert.doesNotMatch(source, /测试数据环境|class="runtime-badge test"/);
  const allowed = source.match(/function pageAllowed\([\s\S]*?\n\}/)?.[0];
  const nav = source.match(/function navItems\([\s\S]*?\n\}/)?.[0];
  assert.ok(allowed && nav);
  const context = vm.createContext({ state: { runtime: { enabledModules: ["survey-records", "reminders"] } }, isCoreLaunch: () => true });
  vm.runInContext(`${allowed}\n${nav}`, context);
  for (const user of [{ role: "MANAGER", positionCode: "RND_MANAGER" }, { role: "MANAGER", positionCode: "GENERAL_MANAGER" }, { role: "VP" }]) {
    context.state.user = user;
    assert.equal(context.pageAllowed("customers"), true);
    assert.equal(context.pageAllowed("quotes"), true);
    assert.equal(context.pageAllowed("contracts"), true);
    assert.equal(context.pageAllowed("templates"), true);
    assert.equal(context.pageAllowed("settings"), false);
    assert.equal(context.pageAllowed("survey-records"), user.role !== "VP");
    assert.deepEqual(Array.from(context.navItems(), item => item[0]), user.role === "VP"
      ? ["customers", "reminders", "quotes", "contracts", "templates", "help"] : ["customers", "survey-records", "reminders", "quotes", "contracts", "templates", "help"]);
  }
  context.state.user = { role: "PRESALES" };
  context.isCoreLaunch = () => false;
  const fullNav = Array.from(context.navItems(), item => item[0]);
  assert.equal(fullNav.indexOf("survey-records"), fullNav.indexOf("customers") + 1);
  context.state.runtime.enabledModules = ["customers", "quotes"];
  for (const core of [true, false]) {
    context.isCoreLaunch = () => core;
    assert.equal(context.pageAllowed("survey-records"), false);
    assert.ok(context.navItems().every(([key]) => key !== "survey-records"));
  }
});

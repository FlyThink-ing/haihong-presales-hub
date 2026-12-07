import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import Database from "better-sqlite3";
import { createDatabase } from "../server/database.js";
import { createProject, listProjects, updateProject } from "../server/customer-activity-service.js";
import { getCustomer, listCustomers, setCustomerStar, transferCustomer, updateCustomer } from "../server/customer-service.js";
import { createUploadedQuote, decideQuote, getQuoteVersion } from "../server/quote-service.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";
import { createQuote } from "../server/quote-service.js";

test("个人标星互不影响，不更新业务资料，转让和删除后不能通过标星越权", () => {
  const f = setupBase();
  try {
    const a = addCustomerAndProject(f.db, f.salesA, "关注甲").customer;
    const b = addCustomerAndProject(f.db, f.salesA, "关注乙").customer;
    const updatedAt = a.updatedAt;
    const auditCount = f.db.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n;
    setCustomerStar(f.db, f.salesA, a.id, { starred: true });
    setCustomerStar(f.db, f.salesA, a.id, { starred: true });
    setCustomerStar(f.db, f.manager, b.id, { starred: true });
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM customer_stars").get().n, 2);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, auditCount);
    assert.equal(getCustomer(f.db, f.salesA, a.id).updatedAt, updatedAt);
    assert.equal(getCustomer(f.db, f.salesA, a.id).starred, true);
    assert.equal(getCustomer(f.db, f.manager, a.id).starred, false);
    assert.deepEqual(listCustomers(f.db, f.salesA, { starredOnly: true }).map(item => item.id), [a.id]);
    assert.equal(listCustomers(f.db, f.salesA, { starredFirst: true })[0].id, a.id);
    assert.throws(() => setCustomerStar(f.db, f.salesB, a.id, { starred: true }), error => error.code === "CUSTOMER_NOT_FOUND");
    assert.throws(() => setCustomerStar(f.db, f.salesA, a.id, { starred: "false" }), error => error.status === 400);
    transferCustomer(f.db, f.manager, a.id, { newOwnerId: f.salesB.id, reason: "虚构交接" });
    assert.equal(listCustomers(f.db, f.salesA, { starredOnly: true }).length, 0);
    assert.throws(() => setCustomerStar(f.db, f.salesA, a.id, { starred: false }), error => error.code === "CUSTOMER_NOT_FOUND");
    assert.equal(getCustomer(f.db, f.salesB, a.id).starred, false);
    f.db.prepare("UPDATE customers SET deleted_at = '2026-12-01' WHERE id = ?").run(b.id);
    assert.equal(listCustomers(f.db, f.manager, { starredOnly: true }).length, 0);
  } finally { f.db.close(); }
});

test("一个客户的多个项目独立推进，实际签约需确认且新项目不覆盖成交关系", () => {
  const f = setupBase();
  try {
    const { customer, project: historical } = addCustomerAndProject(f.db, f.salesA, "多项目");
    const first = createProject(f.db, f.salesA, customer.id, { name: "MES一期" });
    const second = createProject(f.db, f.salesA, customer.id, { name: "MES二期", stage: "方案&报价" });
    assert.throws(() => updateProject(f.db, f.salesA, first.id, { stage: "合同签订完成" }), error => error.code === "PROJECT_SIGNING_CONFIRMATION_REQUIRED");
    updateProject(f.db, f.salesA, first.id, { stage: "合同签订完成", confirmedSigned: true });
    assert.equal(getCustomer(f.db, f.salesA, customer.id).relationshipStatus, "DEAL");
    assert.equal(listProjects(f.db, f.salesA, customer.id).find(project => project.id === second.id).stage, "方案&报价");
    updateProject(f.db, f.salesA, second.id, { stage: "报价完成&商务洽谈", expectedStage: "方案&报价" });
    assert.throws(() => updateProject(f.db, f.salesA, second.id, { stage: "中止", expectedStage: "方案&报价" }), error => error.code === "PROJECT_CHANGED");
    assert.throws(() => updateProject(f.db, f.salesB, second.id, { stage: "中止" }), error => error.code === "CUSTOMER_NOT_FOUND");
    assert.throws(() => updateProject(f.db, f.manager, second.id, { stage: "中止" }), error => error.status === 403);
    assert.throws(() => createProject(f.db, f.salesA, customer.id, { name: "无效", stage: "APPROVED" }), error => error.code === "PROJECT_STAGE_INVALID");
    assert.equal(listProjects(f.db, f.salesA, customer.id).find(project => project.id === historical.id).stage, null);
    assert.deepEqual(getCustomer(f.db, f.salesA, customer.id).projectStats, { total: 3, inProgress: 1, signed: 1, unconfirmed: 1 });
    assert.equal(listCustomers(f.db, f.salesA, { projectStage: "方案&报价" }).length, 0);
    assert.equal(listCustomers(f.db, f.salesA, { projectStage: "报价完成&商务洽谈", relationshipStatus: "DEAL" }).length, 1);
    assert.equal(listCustomers(f.db, f.salesB, { projectStage: "合同签订完成" }).length, 0);
    const logCount = f.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'PROJECT_UPDATED'").get().n;
    updateProject(f.db, f.salesA, second.id, { stage: "报价完成&商务洽谈" });
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'PROJECT_UPDATED'").get().n, logCount);
    updateProject(f.db, f.salesA, second.id, { stage: "丢标" });
    assert.equal(getCustomer(f.db, f.salesA, customer.id).relationshipStatus, "DEAL");
  } finally { f.db.close(); }
});

test("报价的多个版本和多份独立报价不改变项目阶段，内部终审不视为成交", () => {
  const f = setupBase();
  try {
    const { customer } = addCustomerAndProject(f.db, f.salesA, "审批与签约");
    const project = createProject(f.db, f.salesA, customer.id, { name: "扩建", stage: "方案&报价" });
    const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
    submitDemoQuote(f.db, f.salesA, quote.id);
    for (const reviewer of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, reviewer, quote.id, { decision: "APPROVED" });
    createUploadedQuote(f.db, f.salesA, { customerId: customer.id, projectId: project.id, amountCents: 10000, researchContact: "虚构人员", researchCostCents: 0, researchPersonDaysHundredths: 100 });
    assert.equal(getQuoteVersion(f.db, f.salesA, quote.id).status, "APPROVED");
    assert.equal(listProjects(f.db, f.salesA, customer.id).find(item => item.id === project.id).stage, "方案&报价");
    assert.equal(getCustomer(f.db, f.salesA, customer.id).relationshipStatus, "POTENTIAL");
    assert.equal(getCustomer(f.db, f.salesA, customer.id).projectStats.inProgress, 1);
  } finally { f.db.close(); }
});

test("旧库升级保留客户原阶段、报价归属和多项目，重启不覆盖人工确认", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "hh-customer-stage-"));
  const filename = path.join(folder, "legacy.db");
  let db;
  try {
    const f = setupBase();
    const { customer, project } = addCustomerAndProject(f.db, f.salesA, "历史迁移");
    const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
    f.db.prepare("UPDATE customers SET status = '合同签订完成' WHERE id = ?").run(customer.id);
    f.db.exec(`VACUUM INTO '${filename.replaceAll("'", "''")}'`);
    f.db.close();
    const old = new Database(filename);
    old.exec("ALTER TABLE customers DROP COLUMN relationship_status; ALTER TABLE projects DROP COLUMN stage; DROP TABLE customer_stars");
    old.close();
    db = createDatabase(filename);
    assert.equal(db.prepare("SELECT relationship_status FROM customers WHERE id = ?").get(customer.id).relationship_status, "DEAL");
    assert.equal(db.prepare("SELECT stage FROM projects WHERE id = ?").get(project.id).stage, null);
    assert.equal(db.prepare("SELECT status FROM customers WHERE id = ?").get(customer.id).status, "合同签订完成");
    assert.equal(getQuoteVersion(db, f.salesA, quote.id).project.id, project.id);
    updateCustomer(db, f.salesA, customer.id, { relationshipStatus: "POTENTIAL" });
    updateProject(db, f.salesA, project.id, { stage: "现场调研" });
    db.close();
    db = createDatabase(filename);
    assert.equal(getCustomer(db, f.salesA, customer.id).relationshipStatus, "POTENTIAL");
    assert.equal(listProjects(db, f.salesA, customer.id)[0].stage, "现场调研");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { db?.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});

test("客户标星和项目接口执行权限、筛选以及合作关系统计", async t => {
  const f = setupBase();
  const { customer } = addCustomerAndProject(f.db, f.salesA, "接口");
  const api = await startTestApi(f.db, f.admin, [f.salesA, f.salesB, f.manager, f.vp], { launchProfile: "CORE" });
  t.after(async () => { await api.close(); f.db.close(); });
  assert.equal((await api.request(f.salesB, `/api/customers/${customer.id}/star`, "PUT", { starred: true })).status, 404);
  assert.equal((await api.request(f.salesA, `/api/customers/${customer.id}/star`, "PUT", { starred: true })).status, 200);
  assert.equal((await api.request(f.manager, `/api/customers/${customer.id}/star`, "PUT", { starred: true })).status, 200);
  const project = await api.request(f.salesA, `/api/customers/${customer.id}/projects`, "POST", { name: "正式项目", stage: "方案&报价" });
  assert.equal(project.status, 201);
  assert.equal((await api.request(f.manager, `/api/projects/${project.body.id}`, "PATCH", { stage: "现场调研" })).status, 403);
  assert.equal((await api.request(f.salesB, `/api/projects/${project.body.id}`, "PATCH", { stage: "现场调研" })).status, 404);
  assert.equal((await api.request(f.salesA, `/api/projects/${project.body.id}`, "PATCH", { stage: "合同签订完成" })).status, 400);
  assert.equal((await api.request(f.salesA, `/api/projects/${project.body.id}`, "PATCH", { stage: "合同签订完成", confirmedSigned: true })).status, 200);
  const result = await api.request(f.salesA, "/api/customers?starredOnly=true&relationshipStatus=DEAL");
  assert.deepEqual(result.body.items.map(item => item.id), [customer.id]);
  assert.deepEqual(result.body.relationshipCounts, { POTENTIAL: 0, DEAL: 1 });
  assert.equal((await api.request(f.salesB, "/api/customers?starredOnly=true")).body.items.length, 0);
  assert.equal((await api.request(f.vp, `/api/customers/${customer.id}/core-workspace`)).body.projects.length, 2);
});

test("报价项目选择保留独立项目和版本归属，多项目时不能静默选择第一项", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const functions = ["escapeHtml", "quoteProjectFields", "resolveQuoteProject"].map(name => source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join("\n");
  const projects = [{ id: "one", customerId: "a", name: "一期" }, { id: "two", customerId: "a", name: "二期" }];
  const fields = { "#quote-project": { value: "" }, "#quote-project-name": { value: "" }, "#quote-project-new": { hidden: false } };
  const context = vm.createContext({ document: { querySelector: selector => fields[selector] }, api: async () => { throw new Error("不应产生写入"); } });
  vm.runInContext(functions, context);
  const html = context.quoteProjectFields("quote", projects, "a");
  assert.doesNotMatch(html, /value="(?:one|two)" selected/);
  await assert.rejects(context.resolveQuoteProject("quote", projects, { id: "a" }), /请选择该客户的关联项目/);
  fields["#quote-project"].value = "two";
  assert.equal((await context.resolveQuoteProject("quote", projects, { id: "a" })).id, "two");
  await assert.rejects(context.resolveQuoteProject("quote", projects, { id: "b" }), /请选择该客户的关联项目/);
  fields["#quote-project"].value = "__new__";
  await assert.rejects(context.resolveQuoteProject("quote", projects, { id: "a" }), /请填写新项目名称/);
});


test("分别更新项目资料与阶段时保留彼此的并发修改", () => {
  const f = setupBase();
  try {
    const { customer } = addCustomerAndProject(f.db, f.salesA, "项目分离");
    const project = createProject(f.db, f.salesA, customer.id, { name: "原项目", summary: "原说明", stage: "初期接洽" });
    updateProject(f.db, f.salesA, project.id, { stage: "现场调研", expectedStage: "初期接洽" });
    updateProject(f.db, f.salesA, project.id, { name: "更新项目", summary: "更新说明" });
    let updated = listProjects(f.db, f.salesA, customer.id).find(item => item.id === project.id);
    assert.equal(updated.stage, "现场调研");
    assert.equal(updated.name, "更新项目");
    updateProject(f.db, f.salesA, project.id, { stage: "方案&报价", expectedStage: "现场调研" });
    updated = listProjects(f.db, f.salesA, customer.id).find(item => item.id === project.id);
    assert.equal(updated.name, "更新项目");
    assert.equal(updated.summary, "更新说明");
    assert.equal(updated.stage, "方案&报价");
    assert.throws(() => updateProject(f.db, f.salesA, project.id, { stage: "中止", expectedStage: "现场调研" }), error => error.code === "PROJECT_CHANGED");
    assert.equal(listProjects(f.db, f.salesA, customer.id).find(item => item.id === project.id).stage, "方案&报价");
  } finally { f.db.close(); }
});

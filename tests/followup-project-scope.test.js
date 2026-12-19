import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import Database from "better-sqlite3";
import { createDatabase } from "../server/database.js";
import { createFollowup, createProject, updateFollowup } from "../server/customer-activity-service.js";
import { addCustomerAndProject, setupBase, startTestApi } from "./test-utils.js";

test("首发新增跟进直接保存沟通信息，历史归属仍可见", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const names = ["escapeHtml", "followupScopeLabel", "followupActions", "renderCoreFollowups", "openCoreFollowupDialog"];
  const functions = names.map(name => {
    const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(match, name);
    return match[0];
  }).join("\n");
  let dialog;
  const requests = [];
  const fields = {
    "#followup-date": { value: "2026-11-17", validity: { valid: true }, isConnected: true },
    'input[name="followup-method"]:checked': { value: "ONLINE" },
    "#followup-content": { value: " 虚构沟通要点 " }
  };
  const context = vm.createContext({
    state: { user: { id: "owner", role: "PRESALES" } },
    currentFollowupDate: () => "2026-11-17",
    followupMethodLabels: { ONLINE: "线上沟通" },
    formatFollowupTime: item => item.occurredOn,
    document: { querySelector: selector => fields[selector] },
    api: async (route, options) => { requests.push({ route, payload: JSON.parse(options.body) }); },
    openDialog: (title, html, options) => { dialog = { title, html, options }; },
    closeDialog() {}, showToast() {}, refreshCustomerDetail: async () => {}
  });
  vm.runInContext(functions, context);
  context.openCoreFollowupDialog("customer");
  assert.doesNotMatch(dialog.html, /跟进对象|followup-project/);
  await dialog.options.onSubmit();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].route, "/api/customers/customer/followups");
  assert.deepEqual(requests[0].payload, { occurredAt: "2026-11-17", method: "ONLINE", content: "虚构沟通要点" });

  const common = { occurredOn: "2026-11-17", method: "ONLINE", content: "虚构记录", recordedBy: { id: "owner", displayName: "虚构售前" } };
  const html = context.renderCoreFollowups("customer", [
    { ...common, project: null, followupScope: null },
    { ...common, project: { name: "虚构历史项目" }, followupScope: "PROJECT" },
    { ...common, project: null, followupScope: "CUSTOMER" }
  ], true);
  assert.match(html, /data-followup-edit/);
  assert.doesNotMatch(html, /data-followup-date-correct/);
  assert.match(html, /跟进对象：虚构历史项目/);
  assert.match(html, /跟进对象：客户整体沟通/);
  assert.doesNotMatch(html, /跟进对象：—|未关联项目/);
});

test("完整版新增跟进无需查询项目或提交跟进对象", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const fn = source.match(/async function openFollowupDialog\([\s\S]*?\n\}/)?.[0];
  assert.ok(fn);
  const values = {
    "#followup-method": { value: "ONLINE" }, "#followup-time": { value: "2026-11-17", validity: { valid: true } },
    "#followup-contact": { value: "" }, "#followup-participants": { value: "" },
    "#followup-content": { value: "虚构沟通要点" }, "#followup-feedback": { value: "" },
    "#followup-next": { value: "继续沟通" }, "#followup-reminder-enabled": { checked: false },
    "#followup-reminder-time": { value: "" }
  };
  let dialog;
  const requests = [];
  const context = vm.createContext({
    state: { customerWorkspace: null }, followupMethodLabels: { ONLINE: "线上沟通" },
    currentFollowupDate: () => "2026-11-17", escapeHtml: value => String(value ?? ""),
    document: { querySelector: selector => values[selector] },
    api: async (route, options) => {
      requests.push({ route, options });
      if (route.endsWith("/contacts")) return { items: [] };
      if (route.endsWith("/followups") && options?.method === "POST") return {};
      throw new Error(`意外请求 ${route}`);
    },
    openDialog: (title, html, options) => { dialog = { title, html, options }; },
    closeDialog() {}, showToast() {}, refreshCustomerDetail: async () => {}
  });
  vm.runInContext(fn, context);
  await context.openFollowupDialog("customer");
  assert.doesNotMatch(dialog.html, /跟进对象|followup-project/);
  await dialog.options.onSubmit();
  assert.equal(requests.some(request => request.route.endsWith("/projects")), false);
  const saved = JSON.parse(requests.find(request => request.options?.method === "POST").options.body);
  assert.equal(saved.content, "虚构沟通要点");
  assert.equal("projectId" in saved, false);
  assert.equal("followupScope" in saved, false);
});

test("首发跟进可直接登记，并保留已有项目归属及权限校验", async () => {
  const f = setupBase();
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "跟进项目");
  const otherProject = addCustomerAndProject(f.db, f.salesA, "其他跟进客户").project;
  const inactive = createProject(f.db, f.salesA, customer.id, { name: "已停用项目" });
  f.db.prepare("UPDATE projects SET is_active = 0 WHERE id = ?").run(inactive.id);
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB], { launchProfile: "CORE" });
  const route = `/api/customers/${customer.id}/followups`;
  const input = { method: "ONLINE", occurredAt: "2026-11-17", content: "虚构沟通内容" };
  try {
    for (const [change, code] of [
      [{ followupScope: "PROJECT" }, "FOLLOWUP_PROJECT_REQUIRED"],
      [{ followupScope: "PROJECT", projectId: otherProject.id }, "FOLLOWUP_PROJECT_INVALID"],
      [{ followupScope: "PROJECT", projectId: inactive.id }, "FOLLOWUP_PROJECT_INVALID"],
      [{ followupScope: "CUSTOMER", projectId: project.id }, "FOLLOWUP_SCOPE_INVALID"],
      [{ followupScope: "UNKNOWN" }, "FOLLOWUP_SCOPE_INVALID"]
    ]) {
      const result = await api.request(f.salesA, route, "POST", { ...input, ...change });
      assert.equal(result.status, 400);
      assert.equal(result.body.error.code, code);
    }
    const linked = await api.request(f.salesA, route, "POST", { ...input, followupScope: "PROJECT", projectId: project.id, nextAction: "不应接收", nextReminder: { remindAt: "2026-11-30T09:00:00Z" } });
    const overall = await api.request(f.salesA, route, "POST", { ...input, followupScope: "CUSTOMER", projectId: null });
    const ordinary = await api.request(f.salesA, route, "POST", input);
    assert.equal(ordinary.status, 201);
    const legacy = ordinary.body.followup;
    assert.equal(linked.status, 201);
    assert.equal(overall.status, 201);
    assert.deepEqual(linked.body.followup.project, { id: project.id, name: project.name });
    assert.equal(linked.body.followup.followupScope, "PROJECT");
    assert.equal(linked.body.followup.nextAction, "");
    assert.equal(linked.body.reminder, null);
    assert.equal(overall.body.followup.followupScope, "CUSTOMER");
    assert.equal(overall.body.followup.project, null);
    assert.equal(legacy.followupScope, null);
    assert.equal(legacy.project, null);

    const workspace = await api.request(f.salesA, `/api/customers/${customer.id}/core-workspace`);
    for (const record of [linked.body.followup, overall.body.followup, legacy]) {
      assert.deepEqual(workspace.body.followups.find(item => item.id === record.id), record);
    }
    const summary = await api.request(f.salesA, "/api/customers/followup-summary?from=2026-11-17&to=2026-11-17");
    assert.deepEqual(summary.body.items.find(item => item.id === linked.body.followup.id).project, { id: project.id, name: project.name });
    assert.equal(summary.body.items.find(item => item.id === overall.body.followup.id).followupScope, "CUSTOMER");
    assert.equal(summary.body.items.find(item => item.id === legacy.id).followupScope, null);
    assert.equal((await api.request(f.salesB, route)).status, 404);
    assert.equal((await api.request(f.salesB, route, "POST", { ...input, followupScope: "PROJECT", projectId: project.id })).status, 404);
  } finally {
    await api.close();
    f.db.close();
  }
});

test("编辑沟通要点不能改变既有项目归属", () => {
  const f = setupBase();
  try {
    const { customer, project } = addCustomerAndProject(f.db, f.salesA, "跟进纠正");
    const original = createFollowup(f.db, f.salesA, customer.id, {
      method: "ONLINE", occurredAt: "2026-11-17", content: "虚构内容", nextAction: "继续沟通", followupScope: "PROJECT", projectId: project.id
    }).followup;
    assert.throws(() => updateFollowup(f.db, f.salesA, original.id, { projectId: null }), { code: "FOLLOWUP_FIELDS_LOCKED" });
    const updated = updateFollowup(f.db, f.salesA, original.id, { content: "修正沟通内容" });
    assert.equal(updated.followupScope, "PROJECT");
    assert.equal(updated.project.id, project.id);
    const revision = f.db.prepare("SELECT before_json FROM followup_revisions WHERE followup_id = ?").get(original.id);
    assert.equal(JSON.parse(revision.before_json).project_id, project.id);
  } finally {
    f.db.close();
  }
});

test("旧跟进数据升级后保留未确认归属且可以重复启动", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "presales-followup-scope-"));
  const filename = path.join(directory, "legacy.sqlite");
  const f = setupBase();
  try {
    const { customer } = addCustomerAndProject(f.db, f.salesA, "跟进旧库");
    const original = createFollowup(f.db, f.salesA, customer.id, { method: "ONLINE", occurredAt: "2026-11-17", content: "旧跟进" }, { basic: true }).followup;
    await f.db.backup(filename);
    f.db.close();
    const legacy = new Database(filename);
    legacy.exec("ALTER TABLE followups DROP COLUMN followup_scope");
    legacy.close();
    for (let run = 0; run < 2; run++) {
      const migrated = createDatabase(filename);
      assert.deepEqual(migrated.prepare("SELECT content, project_id, followup_scope FROM followups WHERE id = ?").get(original.id), { content: "旧跟进", project_id: null, followup_scope: null });
      assert.deepEqual(migrated.pragma("foreign_key_check"), []);
      migrated.close();
    }
  } finally {
    if (f.db.open) f.db.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.match(path.basename(directory), /^presales-followup-scope-/);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

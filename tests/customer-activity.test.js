import assert from "node:assert/strict";
import test from "node:test";
import { createContact, createFollowup, listContacts, listFollowups, updateFollowup } from "../server/customer-activity-service.js";
import { listStaleFollowupAlerts } from "../server/followup-alert-service.js";
import { transferCustomer } from "../server/customer-service.js";
import { addCustomerAndProject, setupBase, startTestApi } from "./test-utils.js";

test("联系人和跟进记录继承客户权限，跟进修改保留旧值且可同时创建提醒", () => {
  const { db, manager, salesA, salesB } = setupBase();
  try {
    const { customer, project } = addCustomerAndProject(db, salesA, "客户活动");
    const contact = createContact(db, salesA, customer.id, { name: "虚构联系人甲", department: "测试部门", decisionRole: "业务参与人" });
    assert.throws(() => listContacts(db, salesB, customer.id), error => error.code === "CUSTOMER_NOT_FOUND");
    const result = createFollowup(db, salesA, customer.id, {
      method: "MEETING",
      occurredAt: new Date().toISOString(),
      projectId: project.id,
      contactId: contact.id,
      participants: ["虚构参与人"],
      content: "虚构需求沟通内容",
      customerFeedback: "虚构反馈",
      nextAction: "发送虚构调研清单",
      nextReminder: { remindAt: new Date(Date.now() + 86_400_000).toISOString(), priority: "HIGH" }
    });
    assert.equal(result.followup.contact.id, contact.id);
    assert.equal(result.reminder.relatedType, "FOLLOWUP");
    assert.equal(listFollowups(db, manager, customer.id).length, 1);
    const updated = updateFollowup(db, salesA, result.followup.id, { content: "纠正后的虚构沟通内容", changeReason: "修正记录表述" });
    assert.equal(updated.content, "纠正后的虚构沟通内容");
    const revision = db.prepare(`SELECT before_json, reason FROM followup_revisions WHERE followup_id = ?`).get(result.followup.id);
    assert.equal(JSON.parse(revision.before_json).content, "虚构需求沟通内容");
    assert.equal(revision.reason, "修正记录表述");
    assert.throws(() => updateFollowup(db, salesA, result.followup.id, { occurredAt: "invalid-date", changeReason: "虚构非法日期" }), error => error.code === "FOLLOWUP_FIELDS_LOCKED");
    assert.throws(() => updateFollowup(db, salesA, result.followup.id, { projectId: null, contactId: null }), error => error.code === "FOLLOWUP_FIELDS_LOCKED");
    assert.equal(updated.project.id, project.id);
    assert.equal(updated.contact.id, contact.id);

    transferCustomer(db, manager, customer.id, { newOwnerId: salesB.id, reason: "虚构客户交接" });
    assert.throws(() => listFollowups(db, salesA, customer.id), error => error.code === "CUSTOMER_NOT_FOUND");
    assert.equal(listFollowups(db, salesB, customer.id).length, 1);
  } finally {
    db.close();
  }
});

test("CORE 跟进仅录入人可改沟通内容，管理员更正日期留痕并反映到汇总和提醒", async t => {
  const f = setupBase();
  const { customer } = addCustomerAndProject(f.db, f.salesA, "日期留痕");
  const another = addCustomerAndProject(f.db, f.salesB, "其他客户").customer;
  const item = createFollowup(f.db, f.salesA, customer.id, { method: "ONLINE", occurredAt: "2026-12-01", content: "原沟通要点" }, { basic: true }).followup;
  const legacy = createFollowup(f.db, f.salesA, customer.id, { method: "ONLINE", occurredAt: "2026-12-01T22:15:00Z", content: "旧时间精度", nextAction: "回访" }).followup;
  const actors = [f.admin, f.salesA, f.salesB, f.manager, f.generalManager, f.vp, f.salesOther];
  const api = await startTestApi(f.db, f.admin, actors, { launchProfile: "CORE" });
  t.after(async () => { await api.close(); f.db.close(); });
  const route = `/api/customers/${customer.id}/followups/${item.id}`;
  const patch = (actor, suffix, body) => api.request(actor, route + suffix, "PATCH", body);
  const clock = new Date("2026-12-10T08:00:00Z");
  const alert = () => listStaleFollowupAlerts(f.db, f.salesA, clock).find(entry => entry.id === customer.id);
  const before = alert();
  assert.equal(before.lastActivityOn, "2026-12-02");
  for (const body of [{ occurredOn: "2026-12-09" }, { occurredAt: "2026-12-09" }, { customerId: another.id }, { nextAction: "不允许改变" }]) {
    assert.equal((await patch(f.salesA, "", body)).body.error.code, "FOLLOWUP_FIELDS_LOCKED");
  }
  assert.equal((await patch(f.admin, "", {content: "不是录入人"})).status, 403);
  assert.equal((await patch(f.salesA, "/date", { occurredOn: "2026-12-09", changeReason: "理由" })).status, 403);
  assert.equal((await patch(f.manager, "", { content: "仅审批" })).status, 403);
  for (const actor of [f.manager, f.generalManager, f.vp]) assert.equal((await patch(actor, "/date", { occurredOn: "2026-12-09", changeReason: "理由" })).status, 403);
  assert.equal((await api.request(f.admin, `/api/customers/${another.id}/followups/${item.id}/revisions`)).status, 404);
  assert.equal((await api.request(f.salesOther, route + "/revisions")).status, 404);
  const edited = await patch(f.salesA, "", {method: "ONSITE", content: "修正沟通要点"});
  assert.equal(edited.status, 200);
  assert.equal(edited.body.occurredOn, item.occurredOn);
  assert.deepEqual(alert(), before);
  assert.equal((await patch(f.salesA, "", {method: "ONSITE", content: "修正沟通要点"})).status, 200);
  assert.equal((await patch(f.admin, "/date", { occurredOn: "2026-12-09", changeReason: "  " })).status, 400);
  assert.equal((await patch(f.admin, "/date", { occurredOn: "2026-02-30", changeReason: "核对排期" })).status, 400);
  const corrected = await patch(f.admin, "/date", { occurredOn: "2026-12-09", changeReason: "核对排期" });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.occurredOn, "2026-12-09");
  assert.equal(corrected.body.recordedBy.id, f.salesA.id);
  assert.equal(alert(), undefined);
  const report = await api.request(f.salesA, "/api/customers/followup-summary?from=2026-12-09&to=2026-12-09");
  assert.equal(report.status, 200);
  assert.deepEqual(report.body.items.map(row => row.id), [item.id]);
  const history = await api.request(f.admin, route + "/revisions");
  assert.equal(history.headers.get("cache-control"), "private, no-store");
  assert.equal(history.body.items.length, 2);
  const [date, body] = history.body.items;
  assert.deepEqual(date.changes, [{field: "occurredOn", before: "2026-12-01", after: "2026-12-09"}]);
  assert.equal(date.changedBy.id, f.admin.id);
  assert.equal(date.reason, "核对排期");
  assert.ok(date.changedAt);
  assert.equal(body.changedBy.id, f.salesA.id);
  assert.deepEqual(body.changes, [{field:"method", before:"ONLINE", after:"ONSITE"}, {field:"content", before:"原沟通要点", after:"修正沟通要点"}]);
  const legacyResult = await api.request(f.admin, `/api/customers/${customer.id}/followups/${legacy.id}/date`, "PATCH", { occurredOn: "2026-12-04", changeReason: "核对日历" });
  assert.equal(legacyResult.body.occurredAt, "2026-12-03T22:15:00.000Z");
  assert.equal(legacyResult.body.occurredPrecision, "DATETIME");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM followups WHERE customer_id = ?").get(customer.id).n, 2);
  transferCustomer(f.db, f.admin, customer.id, { newOwnerId: f.salesB.id, reason: "交接演练" });
  assert.equal((await patch(f.salesB, "", { content: "不能编辑前任记录" })).body.error.code, "FOLLOWUP_EDIT_FORBIDDEN");
  assert.equal((await patch(f.salesA, "", { content: "交接后无权编辑" })).status, 404);
  assert.equal((await api.request(f.salesB, `/api/customers/${customer.id}/followups`, "POST", {method:"ONLINE", occurredAt:"2026-12-10", content:"新负责人跟进"})).status, 201);
});

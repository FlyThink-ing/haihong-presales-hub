import assert from "node:assert/strict";
import test from "node:test";
import { listStaleFollowupAlerts } from "../server/followup-alert-service.js";
import { createFollowup } from "../server/customer-activity-service.js";
import { addCustomerAndProject, setupBase, startTestApi } from "./test-utils.js";

test("自动提醒使用中国自然日，第七天触发，跟进和转让立即刷新", () => {
  const f = setupBase();
  try {
    const { db, salesA, salesB } = f;
    const { customer } = addCustomerAndProject(db, salesA, "自动提醒");
    const update = (sql, ...args) => db.prepare(`UPDATE customers SET ${sql} WHERE id = ?`).run(...args, customer.id);
    update("registered_on = ?, updated_at = ?", "2026-12-02", "2026-12-09T01:00:00Z");
    const date = new Date("2026-12-08T16:00:00.000Z");
    assert.deepEqual(listStaleFollowupAlerts(db, salesA, new Date(date - 1)), []);
    assert.deepEqual(listStaleFollowupAlerts(db, salesA, date).map(row => [row.id, row.days, row.lastActivityOn]), [[customer.id, 7, "2026-12-02"]]);
    assert.deepEqual(listStaleFollowupAlerts(db, salesB, date), []);
    assert.deepEqual(listStaleFollowupAlerts(db, f.admin, date), []);
    for (const status of ["合同签订完成", "丢标", "中止"]) {
      update("status = ?", status);
      assert.deepEqual(listStaleFollowupAlerts(db, salesA, date), []);
    }
    update("status = ?, relationship_status = 'DEAL'", "初期接洽");
    assert.deepEqual(listStaleFollowupAlerts(db, salesA, date), []);
    update("relationship_status = 'POTENTIAL', owner_id = ?", salesB.id);
    assert.deepEqual(listStaleFollowupAlerts(db, salesA, date), []);
    assert.equal(listStaleFollowupAlerts(db, salesB, date).length, 1);
    const record = occurredAt => createFollowup(db, salesB, customer.id, { method: "ONLINE", occurredAt, content: "虚构跟进", nextAction: "虚构下一步" }, { basic: true });
    record("2026-12-01");
    record("2026-12-03T00:00:00+08:00");
    record("2026-12-31");
    assert.deepEqual(listStaleFollowupAlerts(db, salesB, date), []);
    const nextThreshold = new Date("2026-12-09T16:00:00Z");
    assert.deepEqual(listStaleFollowupAlerts(db, salesB, nextThreshold).map(row => [row.days, row.lastActivityOn]), [[7, "2026-12-03"]]);
    record("2026-12-10");
    assert.deepEqual(listStaleFollowupAlerts(db, salesB, nextThreshold), []);
    update("deleted_at = ?, registered_on = ?", "2026-12-10T12:00:00Z", "2026-11-01");
    assert.deepEqual(listStaleFollowupAlerts(db, salesB, new Date("2027-01-20T00:00:00Z")), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reminders").get().n, 0);
  } finally {
    f.db.close();
  }
});

test("CORE 提醒中心向负责人显示自动提醒，指派仍受原有范围限制", async () => {
  const f = setupBase();
  const { db, admin, manager, salesA, salesOther } = f;
  const owned = addCustomerAndProject(db, salesA, "可指派").customer;
  const outside = addCustomerAndProject(db, salesOther, "不可指派").customer;
  db.prepare("UPDATE customers SET registered_on = '2020-01-01' WHERE id IN (?, ?)").run(owned.id, outside.id);
  const api = await startTestApi(db, admin, [manager, salesA, salesOther], { launchProfile: "CORE" });
  try {
    const center = (await api.request(salesA, "/api/reminders/center")).body;
    assert.deepEqual(center.automatic.map(item => item.id), [owned.id]);
    assert.equal((await api.request(salesA, "/api/reminders/center?summary=true")).body.count, 1);
    const targets = await api.request(manager, "/api/reminders/targets");
    assert.deepEqual(targets.body.items.map(item => item.customerId), [owned.id]);
    const remindAt = "2030-01-01T00:00:00Z";
    const bad = await api.request(manager, "/api/reminders", "POST", { customerId: outside.id, assigneeId: salesOther.id, title: "虚构越权指派", remindAt });
    assert.equal(bad.status, 403);
    const good = await api.request(manager, "/api/reminders", "POST", { customerId: owned.id, assigneeId: salesA.id, title: "虚构指派", remindAt });
    assert.equal(good.status, 201);
    assert.equal((await api.request(salesA, "/api/reminders/center")).body.mine[0].assignedBy.id, manager.id);
    assert.equal((await api.request(salesA, "/api/reminders/center?summary=true")).body.count, 2);
    const mine = (await api.request(manager, "/api/reminders/center")).body;
    assert.deepEqual(mine.automatic, []);
    assert.equal(mine.assigned.length, 1);
    assert.deepEqual((await api.request(salesOther, "/api/reminders/center")).body.mine, []);
  } finally {
    await api.close();
    db.close();
  }
});

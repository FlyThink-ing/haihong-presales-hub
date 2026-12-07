import assert from "node:assert/strict";
import test from "node:test";
import { createQuote } from "../server/quote-service.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";

test("管理员编辑客户负责人时原子交接权限和待审批报价，并保留快照", async t => {
  const f = setupBase();
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "负责人编辑");
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
  submitDemoQuote(f.db, f.salesA, quote.id);
  const snapshot = f.db.prepare("SELECT snapshot_json, snapshot_hash FROM quote_versions WHERE id = ?").get(quote.id);
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.salesOther, f.manager, f.managerOther], { launchProfile: "CORE" });
  t.after(async () => { await api.close(); f.db.close(); });
  const route = `/api/customers/${customer.id}`;
  const change = { ownerId: f.salesOther.id, expectedOwnerId: f.salesA.id, ownerChangeReason: "虚构交接原因", needSummary: "交接后需求" };

  const forbidden = await api.request(f.salesA, route, "PATCH", change);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "CUSTOMER_OWNER_UPDATE_FORBIDDEN");
  assert.equal((await api.request(f.manager, route, "PATCH", change)).status, 403);
  const missingReason = await api.request(f.admin, route, "PATCH", { ...change, ownerChangeReason: " " });
  assert.equal(missingReason.body.error.code, "TRANSFER_REASON_REQUIRED");
  const invalid = await api.request(f.admin, route, "PATCH", { ...change, ownerId: f.manager.id });
  assert.equal(invalid.body.error.code, "OWNER_INVALID");

  f.db.prepare("UPDATE users SET manager_id = NULL WHERE id = ?").run(f.salesOther.id);
  const failedHandoff = await api.request(f.admin, route, "PATCH", change);
  assert.equal(failedHandoff.body.error.code, "QUOTE_MANAGER_REQUIRED");
  let current = (await api.request(f.admin, route)).body;
  assert.equal(current.owner.id, f.salesA.id);
  assert.equal(current.needSummary, customer.needSummary, "主档和交接必须一起回滚");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM customer_transfers WHERE customer_id = ?").get(customer.id).n, 0);
  f.db.prepare("UPDATE users SET manager_id = ? WHERE id = ?").run(f.managerOther.id, f.salesOther.id);

  const saved = await api.request(f.admin, route, "PATCH", change);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.owner.id, f.salesOther.id);
  assert.equal(saved.body.needSummary, "交接后需求");
  assert.equal((await api.request(f.salesA, route)).status, 404);
  assert.equal((await api.request(f.salesOther, route)).status, 200);
  assert.equal((await api.request(f.salesA, `/api/quote-versions/${quote.id}`)).status, 404);
  const handed = await api.request(f.salesOther, `/api/quote-versions/${quote.id}`);
  assert.equal(handed.status, 200);
  assert.equal(handed.body.pendingManager.id, f.managerOther.id);
  assert.equal(handed.body.handoffs.at(-1).operatedBy.id, f.admin.id);
  assert.deepEqual(f.db.prepare("SELECT snapshot_json, snapshot_hash FROM quote_versions WHERE id = ?").get(quote.id), snapshot);
  const transfer = f.db.prepare("SELECT previous_owner_id, new_owner_id, operated_by, reason FROM customer_transfers WHERE customer_id = ?").get(customer.id);
  assert.deepEqual(transfer, { previous_owner_id: f.salesA.id, new_owner_id: f.salesOther.id, operated_by: f.admin.id, reason: "虚构交接原因" });
  assert.ok(f.db.prepare("SELECT 1 FROM audit_logs WHERE entity_id = ? AND action = 'CUSTOMER_TRANSFERRED'").get(customer.id));

  const stale = await api.request(f.admin, route, "PATCH", { ...change, ownerId: f.salesB.id, needSummary: "过期页面不应覆盖" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "CUSTOMER_OWNER_CHANGED");
  current = (await api.request(f.admin, route)).body;
  assert.equal(current.owner.id, f.salesOther.id);
  assert.equal(current.needSummary, "交接后需求");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM customer_transfers WHERE customer_id = ?").get(customer.id).n, 1);
});

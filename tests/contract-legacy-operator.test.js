import assert from "node:assert/strict";
import test from "node:test";
import { canManageContractLegacyAccess } from "../server/contract-legacy-operator-service.js";
import { addCustomerAndProject, setupBase, startTestApi } from "./test-utils.js";

test("历史报价资格按账号配置，不能扩大客户范围或变成系统管理员", async t => {
  const f = setupBase();
  const own = addCustomerAndProject(f.db, f.salesA, "授权操作本客户").customer;
  const other = addCustomerAndProject(f.db, f.salesB, "不可越权客户").customer;
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB, f.manager, f.vp], { launchProfile: "CORE", dataMode: "TEST" });
  t.after(async () => { await api.close(); f.db.close(); });
  const adminRoute = "/api/admin/contract-legacy-operators";
  const operatorRoute = id => adminRoute + "/" + id;
  const accessRoute = customer => "/api/customers/" + customer.id + "/contract-legacy-access";
  const workspace = (actor, customer) => api.request(actor, "/api/customers/" + customer.id + "/core-workspace");

  assert.equal((await api.request(f.admin, adminRoute)).body.items.find(u => u.id === f.salesA.id).assigned, false);
  assert.equal((await api.request(f.salesA, adminRoute)).status, 403);
  assert.equal((await api.request(f.salesA, operatorRoute(f.salesA.id), "PUT", { assigned: true })).status, 403);
  assert.equal((await workspace(f.salesA, own)).body.permissions.canManageContractLegacyAccess, false);
  assert.equal((await api.request(f.salesA, accessRoute(own), "PUT", { enabled: true })).status, 403);
  assert.equal((await api.request(f.admin, operatorRoute(f.admin.id), "PUT", { assigned: false })).status, 400);
  assert.equal((await workspace(f.admin, own)).body.permissions.canManageContractLegacyAccess, true);

  const granted = await api.request(f.admin, operatorRoute(f.salesA.id), "PUT", { assigned: true });
  assert.equal(granted.status, 200);
  assert.equal(granted.body.items.find(u => u.id === f.salesA.id).assigned, true);
  assert.equal((await workspace(f.salesA, own)).body.permissions.canManageContractLegacyAccess, true);
  assert.equal((await workspace(f.salesA, other)).status, 404);
  assert.equal((await api.request(f.salesA, accessRoute(other))).status, 404);
  assert.equal((await api.request(f.salesA, accessRoute(other), "PUT", { enabled: true })).status, 404);
  assert.equal((await api.request(f.salesA, "/api/users")).status, 403);
  assert.equal((await api.request(f.salesA, operatorRoute(f.salesB.id), "PUT", { assigned: true })).status, 403);
  const opened = await api.request(f.salesA, accessRoute(own), "PUT", { enabled: true });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.enabled, true);
  assert.equal(Date.parse(opened.body.expiresAt) - Date.parse(opened.body.changedAt), 86_400_000);
  assert.equal(f.db.prepare("SELECT changed_by FROM contract_legacy_quote_access WHERE customer_id=?").get(own.id).changed_by, f.salesA.id);

  await api.request(f.admin, operatorRoute(f.salesA.id), "PUT", { assigned: false });
  assert.equal((await api.request(f.salesA, accessRoute(own), "PUT", { enabled: false })).status, 403);
  assert.equal((await workspace(f.salesA, own)).body.permissions.canManageContractLegacyAccess, false);
  assert.equal((await api.request(f.admin, accessRoute(own))).body.enabled, true);
  await api.request(f.admin, operatorRoute(f.manager.id), "PUT", { assigned: true });
  assert.equal((await api.request(f.manager, accessRoute(own), "PUT", { enabled: false })).body.enabled, false);

  await api.request(f.admin, operatorRoute(f.vp.id), "PUT", { assigned: true });
  assert.equal(canManageContractLegacyAccess(f.db, f.vp), true);
  f.db.prepare("UPDATE users SET is_active=0 WHERE id=?").run(f.vp.id);
  assert.equal(canManageContractLegacyAccess(f.db, f.vp), false);
  assert.equal((await api.request(f.admin, operatorRoute(f.vp.id), "PUT", { assigned: true })).status, 400);
  assert.equal((await api.request(f.admin, operatorRoute(f.vp.id), "PUT", { assigned: false })).status, 200);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action IN ('CONTRACT_LEGACY_OPERATOR_GRANTED','CONTRACT_LEGACY_OPERATOR_REVOKED')").get().count, 5);
});

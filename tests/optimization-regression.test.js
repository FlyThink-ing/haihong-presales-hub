import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../server/app.js";
import { createCustomer, listCustomers } from "../server/customer-service.js";
import { getCoreCustomerWorkspace, getCustomerWorkspace } from "../server/customer-workspace-service.js";
import { CUSTOMER_STATUSES } from "../server/domain.js";
import { createQuote, getQuoteVersion, listCustomerQuoteSummaries } from "../server/quote-service.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase } from "./test-utils.js";

test("dashboard counts all visible customers and still returns only the five most recent", t => {
  const { db, salesA, salesOther, manager, admin, vp } = setupBase();
  t.after(() => db.close());
  const insert = (actor, name, status) => createCustomer(db, actor, {
    fullName: name, shortName: name, status, needSummary: "Fixture", registeredOn: "2026-01-01"
  });
  db.transaction(() => {
    for (let i = 0; i < 201; i++) insert(salesA, "Customer " + i, CUSTOMER_STATUSES[i === 0 ? 1 : 0]);
    insert(salesOther, "Other team", CUSTOMER_STATUSES[0]);
    const deleted = insert(salesA, "Deleted", CUSTOMER_STATUSES[1]);
    db.prepare("UPDATE customers SET deleted_at = ? WHERE id = ?").run("2026-01-02", deleted.id);
  })();
  const app = createApp({ db, config: { sessionHours: 1, secureCookie: false } });
  const route = app.router.stack.find(layer => layer.route?.path === "/api/dashboard").route;
  function dashboard(user) {
    let result;
    route.dispatch({ method: "GET", user }, { json(value) { result = value; } }, error => { if (error) throw error; });
    assert.ok(result);
    return result;
  }
  for (const [actor, count] of [[salesA, 201], [manager, 201], [admin, 202], [salesOther, 1], [vp, 0]]) {
    const result = dashboard(actor);
    assert.equal(result.customerCount, count);
    assert.equal(Object.values(result.customerStatusCounts).reduce((sum, n) => sum + n, 0), count);
    assert.deepEqual(result.recentCustomers, listCustomers(db, actor).slice(0, 5));
  }
  assert.deepEqual(dashboard(salesA).customerStatusCounts, { [CUSTOMER_STATUSES[0]]: 200, [CUSTOMER_STATUSES[1]]: 1 });
});

test("customer workspaces use batched summaries without changing quote fields or visibility", t => {
  const { db, salesA, salesOther } = setupBase();
  t.after(() => db.close());
  const { customer, project } = addCustomerAndProject(db, salesA);
  const drafts = Array.from({ length: 10 }, (_, i) => createQuote(db, salesA, sampleQuoteInput(customer.id, project.id, String(i))));
  submitDemoQuote(db, salesA, drafts[0].id);
  const keys = ["id", "quoteId", "quoteNumber", "versionLabel", "isCurrent", "status", "currentApprovalStage", "sourceKind",
    "pendingManager", "pendingManagerIssue", "project", "subtotalTaxedCents", "finalDiscountCents", "submittedAt", "submittedBy", "createdAt", "approvals"];
  const expected = db.prepare(`
    SELECT qv.id FROM quote_versions qv JOIN quotes q ON q.id = qv.quote_id
    WHERE q.customer_id = ? ORDER BY q.created_at DESC, qv.revision DESC
  `).all(customer.id).map(({ id }) => {
    const detail = getQuoteVersion(db, salesA, id);
    return Object.fromEntries(keys.map(key => [key, detail[key]]));
  });
  const prepare = db.prepare.bind(db);
  let queries = 0;
  db.prepare = sql => { queries++; return prepare(sql); };
  assert.deepEqual(listCustomerQuoteSummaries(db, salesA, customer.id), expected);
  assert.ok(queries <= 4, "summary queries must not scale with quote count");
  assert.deepEqual(getCoreCustomerWorkspace(db, salesA, customer.id).quotes, expected);
  assert.deepEqual(getCustomerWorkspace(db, salesA, customer.id).quotes, expected);
  assert.throws(() => listCustomerQuoteSummaries(db, salesOther, customer.id), { status: 404, code: "QUOTE_VERSION_NOT_FOUND" });
});

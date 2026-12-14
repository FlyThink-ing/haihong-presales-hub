import assert from "node:assert/strict";
import test from "node:test";
import { setupBase, startTestApi } from "./test-utils.js";

test("外部链接仅限管理员配置，登录用户共享安全网页地址", async () => {
  const f = setupBase();
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.manager, f.generalManager, f.vp], { launchProfile: "CORE" });
  const read = actor => api.request(actor, "/api/external-links");
  const write = (actor, revision, items) => api.request(actor, "/api/admin/external-links", "PUT", { revision, items });
  const items = [{ label: " 产品资料 ", url: "https://example.com/catalog?q=mes" }, { label: "团队入口", url: "http://example.org/" }];
  try {
    assert.deepEqual((await read(f.salesA)).body, { items: [], revision: 0 });
    for (const actor of [f.salesA, f.manager, f.generalManager, f.vp]) assert.equal((await write(actor, 0, items)).status, 403);
    for (const url of ["javascript:alert(1)", "data:text/plain,hi", "//example.org", "https://user:secret@example.com/", "https:example.org", "https://example.org\\path", "https://example.org/\nunsafe"]) {
      const invalid = await write(f.admin, 0, [{ label: "测试入口", url }]);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.code, "EXTERNAL_LINK_URL_INVALID");
    }
    assert.equal((await write(f.admin, 0, [{ label: "", url: items[0].url }])).status, 400);
    assert.equal((await write(f.admin, 0, Array(11).fill(items[0]))).status, 400);
    const saved = await write(f.admin, 0, items);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, 1);
    assert.equal(saved.body.items[0].label, "产品资料");
    for (const actor of [f.salesA, f.manager, f.generalManager, f.vp]) {
      const report = await read(actor);
      assert.deepEqual(report.body, saved.body);
      assert.equal(report.headers.get("cache-control"), "private, no-store");
    }
    assert.equal((await write(f.admin, 0, [])).status, 409);
    const changed = await write(f.admin, 1, [{ label: "更新入口", url: "https://example.com/new" }]);
    assert.deepEqual((await read(f.vp)).body, changed.body);
    assert.deepEqual((await write(f.admin, 2, [])).body, { items: [], revision: 3 });
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = ?").get("EXTERNAL_LINKS_UPDATED").n, 3);
  } finally {
    await api.close();
    f.db.close();
  }
});

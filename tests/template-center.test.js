import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { createBackup, restoreBackup, verifyBackupBatch } from "../server/backup-service.js";
import { createDatabase, nowIso } from "../server/database.js";
import { storeManagedBuffer } from "../server/file-service.js";
import { createTemplateCategory, deleteTemplateCategory, listTemplateCategories, updateTemplateCategory } from "../server/template-category-service.js";
import { canMaintainTemplates, createTemplate, editTemplate, getQuoteTemplateDownload, getTemplate, getTemplateDownload, initializeQuoteTemplate, listTemplateEvents, listTemplates, setTemplateActive, setTemplateMaintainer, uploadVersion } from "../server/template-center-service.js";
import { setupBase, startTestApi } from "./test-utils.js";

const wordPath = fileURLToPath(new URL("../server/templates/quote-template-v1.docx", import.meta.url));
const word = fs.readFileSync(wordPath);
const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const upload = (buffer = word) => ({ originalname: "example.docx", mimetype: mime, buffer });
const input = { name: "调研提纲", category: "需求调研", description: "现场调研使用", publishMode: "DIRECT" };

function fixture(t) {
  const f = setupBase();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "template-center-test-"));
  const config = { storagePath: path.join(root, "storage"), quoteStandardTemplatePath: path.join(root, "company.docx") };
  fs.writeFileSync(config.quoteStandardTemplatePath, word);
  createTemplateCategory(f.db, f.admin, { value: input.category });
  t.after(() => { f.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { ...f, root, config };
}

function addLegacyUnpublished(db, config, actor, templateId, number) {
  const stored = storeManagedBuffer(config, { directory: "template-center", extension: ".docx", buffer: word });
  const id = `legacy-version-${templateId}-${number}`;
  db.prepare("INSERT INTO template_center_versions (id, template_id, version_number, status, change_note, original_name, storage_key, mime_type, size_bytes, sha256, uploaded_by, uploaded_at) VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, templateId, number, "旧版未发布", "legacy.docx", stored.storageKey, mime, stored.sizeBytes, stored.sha256, actor.id, nowIso());
  db.prepare("INSERT INTO template_center_events (id, template_id, version_id, actor_id, action, detail, created_at) VALUES (?, ?, ?, ?, 'UPLOAD', ?, ?)")
    .run(`event-${id}`, templateId, id, actor.id, "旧版上传", nowIso());
  return id;
}

test("标准报价模板按原字节一次性导入，上传新版本直接发布", async t => {
  const f = fixture(t);
  assert.equal(initializeQuoteTemplate(f.db, f.config), true);
  const original = listTemplates(f.db, f.salesA).items[0];
  assert.equal(original.category, "报价类");
  assert.ok(listTemplateCategories(f.db, f.salesA).some(category => category.value === "报价类"));
  assert.deepEqual(getQuoteTemplateDownload(f.db, f.config, f.salesA).buffer, word);
  fs.writeFileSync(f.config.quoteStandardTemplatePath, Buffer.concat([word, Buffer.from("changed")]));
  assert.equal(initializeQuoteTemplate(f.db, f.config), true);
  assert.deepEqual(getQuoteTemplateDownload(f.db, f.config, f.salesA).buffer, word);
  const next = await uploadVersion(f.db, f.config, f.admin, original.id, { note: "新版", publishMode: "DIRECT" }, upload());
  assert.equal(next.currentVersion.number, 2);
  assert.equal(getTemplate(f.db, f.salesA, original.id).currentVersion.number, 2);
  assert.deepEqual(getQuoteTemplateDownload(f.db, f.config, f.salesA).buffer, word);
  setTemplateActive(f.db, f.admin, original.id, false);
  assert.throws(() => getQuoteTemplateDownload(f.db, f.config, f.salesA), error => error.status === 404);
  assert.deepEqual(getQuoteTemplateDownload(f.db, f.config, f.admin).buffer, word);
});

test("维护人直接发布并保留旧版，普通成员只能下载当前版及查看本人记录", async t => {
  const f = fixture(t);
  await assert.rejects(createTemplate(f.db, f.config, f.salesA, input, upload()), error => error.status === 403);
  assert.throws(() => setTemplateMaintainer(f.db, f.salesB, f.salesA.id, true), error => error.status === 403);
  setTemplateMaintainer(f.db, f.admin, f.salesA.id, true);
  assert.equal(canMaintainTemplates(f.db, f.salesA), true);
  const created = await createTemplate(f.db, f.config, f.salesA, input, upload());
  const id = created.id;
  const first = created.createdVersionId;
  assert.equal(created.currentVersion.number, 1);
  assert.equal(created.versions[0].status, "PUBLISHED");
  assert.deepEqual(getTemplateDownload(f.db, f.config, f.salesB, id).buffer, word);
  const next = await uploadVersion(f.db, f.config, f.salesA, id, { note: "增加访谈问题", publishMode: "DIRECT" }, upload());
  assert.equal(next.currentVersion.number, 2);
  assert.equal(getTemplate(f.db, f.salesB, id).currentVersion.id, next.createdVersionId);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM template_center_versions WHERE status = 'DRAFT'").get().n, 0);
  assert.throws(() => getTemplateDownload(f.db, f.config, f.salesB, id, first), error => error.status === 404);
  assert.deepEqual(getTemplateDownload(f.db, f.config, f.salesA, id, first).buffer, word);
  assert.equal(listTemplates(f.db, f.salesB).items[0].hasUpdate, true);
  getTemplateDownload(f.db, f.config, f.salesB, id);
  assert.equal(listTemplates(f.db, f.salesB).items[0].hasUpdate, false);
  const own = listTemplateEvents(f.db, f.salesB, { templateId: id });
  assert.equal(own.items.length, 2);
  assert.ok(own.items.every(item => item.action === "DOWNLOAD" && item.actor === f.salesB.displayName));
  const events = listTemplateEvents(f.db, f.salesA, { templateId: id });
  assert.deepEqual(events.items.filter(item => item.action !== "DOWNLOAD").map(item => item.action), ["UPLOAD_AND_PUBLISH", "UPLOAD_AND_PUBLISH"]);
  setTemplateActive(f.db, f.salesA, id, false);
  assert.equal(listTemplates(f.db, f.salesB).items.length, 0);
  assert.throws(() => getTemplateDownload(f.db, f.config, f.salesB, id), error => error.status === 404);
  assert.deepEqual(getTemplateDownload(f.db, f.config, f.salesA, id, first).buffer, word);
  setTemplateActive(f.db, f.salesA, id, true);
  setTemplateMaintainer(f.db, f.admin, f.salesA.id, false);
  assert.throws(() => getTemplateDownload(f.db, f.config, f.salesA, id, first), error => error.status === 404);
  assert.throws(() => setTemplateActive(f.db, f.salesA, id, false), error => error.status === 403);
});

test("模板详情按一次直接发布展示旧记录，分页不拆开同一次操作", async t => {
  const f = fixture(t);
  const first = await createTemplate(f.db, f.config, f.admin, input, upload());
  const versionId = first.createdVersionId;
  const insertEvent = f.db.prepare("INSERT INTO template_center_events (id, template_id, version_id, actor_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const uploadTime = "2026-11-30T03:33:00.001Z";
  const publishTime = "2026-11-30T03:33:00.002Z";
  f.db.prepare("UPDATE template_center_events SET action = 'UPLOAD', detail = '上传模板文件', created_at = ? WHERE version_id = ?").run(uploadTime, versionId);
  insertEvent.run(randomUUID(), first.id, versionId, f.admin.id, "PUBLISH", "发布当前有效版", publishTime);
  const second = await uploadVersion(f.db, f.config, f.admin, first.id, { note: "第二版", publishMode: "DIRECT" }, upload());
  f.db.prepare("UPDATE template_center_events SET action = 'UPLOAD', detail = '上传版本草稿', created_at = ? WHERE version_id = ?").run(uploadTime, second.createdVersionId);
  insertEvent.run(randomUUID(), first.id, second.createdVersionId, f.admin.id, "PUBLISH", "发布当前有效版", publishTime);
  for (let i = 0; i < 48; i++) {
    insertEvent.run(randomUUID(), first.id, second.createdVersionId, f.salesA.id, "DOWNLOAD", "", "2026-11-30T03:34:00.000Z");
  }

  const scope = { templateId: first.id };
  const page1 = listTemplateEvents(f.db, f.admin, scope);
  const page2 = listTemplateEvents(f.db, f.admin, { ...scope, page: 2 });
  assert.equal(page1.total, 51);
  assert.equal(page1.items.length, 50);
  assert.equal(page1.items[48].action, "PUBLISH");
  assert.equal(page1.items[49].action, "UPLOAD_AND_PUBLISH");
  assert.equal(page1.items[49].createdAt, publishTime);
  assert.deepEqual(page2.items.map(item => [item.versionNumber, item.action]), [[2, "UPLOAD"]]);
  assert.equal(listTemplateEvents(f.db, f.admin, { ...scope, action: "UPLOAD_AND_PUBLISH" }).total, 1);
  assert.equal(listTemplateEvents(f.db, f.admin, { ...scope, action: "UPLOAD" }).total, 2);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM template_center_events WHERE version_id = ?").get(versionId).count, 2);
});

test("旧页面请求、失效分类和错误文件不会产生发布、记录或多余归档", async t => {
  const f = fixture(t);
  const before = f.db.prepare("SELECT COUNT(*) AS n FROM template_center_templates").get().n;
  await assert.rejects(createTemplate(f.db, f.config, f.admin, { ...input, publishMode: undefined }, upload()), error => error.code === "TEMPLATE_CLIENT_OUTDATED");
  await assert.rejects(createTemplate(f.db, f.config, f.admin, { ...input, category: "未设置分类" }, upload()), error => error.code === "TEMPLATE_CATEGORY_NOT_ENABLED");
  await assert.rejects(createTemplate(f.db, f.config, f.admin, input, { ...upload(), originalname: "virus.exe" }), error => error.status === 415);
  await assert.rejects(createTemplate(f.db, f.config, f.admin, input, upload(Buffer.from("bad"))), error => error.status >= 400 && error.status < 500);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM template_center_templates").get().n, before);
  const created = await createTemplate(f.db, f.config, f.admin, input, upload());
  const versionsBefore = f.db.prepare("SELECT COUNT(*) AS n FROM template_center_versions").get().n;
  const eventsBefore = listTemplateEvents(f.db, f.admin, { templateId: created.id }).total;
  const filesBefore = fs.readdirSync(path.join(f.config.storagePath, "template-center")).sort();
  await assert.rejects(uploadVersion(f.db, f.config, f.admin, created.id, { note: "格式错误", publishMode: "DIRECT" }, upload(Buffer.from("bad"))));
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM template_center_versions").get().n, versionsBefore);
  assert.equal(listTemplateEvents(f.db, f.admin, { templateId: created.id }).total, eventsBefore);
  assert.deepEqual(fs.readdirSync(path.join(f.config.storagePath, "template-center")).sort(), filesBefore);
  assert.equal(getTemplate(f.db, f.salesA, created.id).currentVersion.id, created.createdVersionId);
  const row = f.db.prepare("SELECT storage_key FROM template_center_versions WHERE id = ?").get(created.createdVersionId);
  fs.writeFileSync(path.join(f.config.storagePath, ...row.storage_key.split("/")), "changed");
  assert.throws(() => getTemplateDownload(f.db, f.config, f.salesA, created.id), error => error.code === "TEMPLATE_FILE_CHANGED");
  assert.equal(listTemplateEvents(f.db, f.salesA).total, 0);
});

test("网络失败后的重复上传和并发重试复用同一版本，内容改变时拒绝复用", async t => {
  const f = fixture(t);
  const createInput = { ...input, requestKey: randomUUID() };
  const [first, retry] = await Promise.all([
    createTemplate(f.db, f.config, f.admin, createInput, upload()),
    createTemplate(f.db, f.config, f.admin, createInput, upload())
  ]);
  assert.equal(first.id, retry.id);
  assert.equal(first.createdVersionId, retry.createdVersionId);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM template_center_templates").get().n, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM template_center_versions").get().n, 1);
  await assert.rejects(createTemplate(f.db, f.config, f.admin, { ...createInput, note: "不同内容" }, upload()), error => error.code === "TEMPLATE_REQUEST_CONFLICT");
  const versionInput = { note: "第二版", publishMode: "DIRECT", requestKey: randomUUID() };
  const [second, secondRetry] = await Promise.all([
    uploadVersion(f.db, f.config, f.admin, first.id, versionInput, upload()),
    uploadVersion(f.db, f.config, f.admin, first.id, versionInput, upload())
  ]);
  assert.equal(second.createdVersionId, secondRetry.createdVersionId);
  assert.equal(second.currentVersion.number, 2);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM template_center_versions").get().n, 2);
  assert.equal(listTemplateEvents(f.db, f.admin, { templateId: first.id, action: "PUBLISH" }).total, 2);
  assert.equal(fs.readdirSync(path.join(f.config.storagePath, "template-center")).length, 2);
});

test("模板分类仅管理员维护，已用项停用不改历史且不再允许新选", async t => {
  const f = fixture(t);
  const original = listTemplateCategories(f.db, f.admin, { includeDisabled: true })[0];
  assert.throws(() => createTemplateCategory(f.db, f.salesA, { value: "不得创建" }), error => error.status === 403);
  assert.throws(() => listTemplateCategories(f.db, f.salesA, { includeDisabled: true }), error => error.status === 403);
  assert.throws(() => createTemplateCategory(f.db, f.admin, { value: input.category }), error => error.status === 409);
  const spare = createTemplateCategory(f.db, f.admin, { value: "方案汇报" });
  assert.equal(updateTemplateCategory(f.db, f.admin, spare.id, { value: "方案演示" }).value, "方案演示");
  deleteTemplateCategory(f.db, f.admin, spare.id);
  const created = await createTemplate(f.db, f.config, f.admin, input, upload());
  assert.throws(() => updateTemplateCategory(f.db, f.admin, original.id, { value: "改写历史" }), error => error.code === "TEMPLATE_CATEGORY_IN_USE");
  assert.throws(() => deleteTemplateCategory(f.db, f.admin, original.id), error => error.code === "TEMPLATE_CATEGORY_IN_USE");
  updateTemplateCategory(f.db, f.admin, original.id, { active: false });
  assert.ok(!listTemplateCategories(f.db, f.salesA).some(category => category.id === original.id));
  await assert.rejects(createTemplate(f.db, f.config, f.admin, input, upload()), error => error.code === "TEMPLATE_CATEGORY_NOT_ENABLED");
  assert.equal(editTemplate(f.db, f.admin, created.id, { ...input, description: "其他资料更新" }).category, input.category);
  const replacement = createTemplateCategory(f.db, f.admin, { value: "新的调研分类" });
  editTemplate(f.db, f.admin, created.id, { ...input, category: replacement.value });
  assert.throws(() => deleteTemplateCategory(f.db, f.admin, original.id), error => error.code === "TEMPLATE_CATEGORY_IN_USE");
  assert.ok(f.db.prepare("SELECT 1 FROM audit_logs WHERE action = 'TEMPLATE_CATEGORY_UPDATED'").get());
});

test("旧分类按原值迁移且重复启动保留停用状态，历史未发布文件不自动发布", async t => {
  const f = fixture(t);
  const created = await createTemplate(f.db, f.config, f.admin, input, upload());
  const legacy = addLegacyUnpublished(f.db, f.config, f.admin, created.id, 2);
  const orphanId = "legacy-unpublished-only";
  f.db.prepare("INSERT INTO template_center_templates (id, name, category, description, created_by, created_at) VALUES (?, ?, ?, '', ?, ?)").run(orphanId, "历史未发布模板", "历史专用", f.admin.id, nowIso());
  const orphanVersion = addLegacyUnpublished(f.db, f.config, f.admin, orphanId, 1);
  const filename = path.join(f.root, "legacy.db");
  await f.db.backup(filename);
  const old = new Database(filename);
  old.exec("DROP TABLE template_center_categories; DROP INDEX template_center_request_idx; ALTER TABLE template_center_versions DROP COLUMN request_key; ALTER TABLE template_center_versions DROP COLUMN request_digest;");
  old.close();
  for (let i = 0; i < 2; i++) {
    const migrated = createDatabase(filename);
    try {
      const cats = listTemplateCategories(migrated, f.admin, { includeDisabled: true });
      assert.equal(cats.filter(item => item.value === input.category).length, 1);
      assert.ok(cats.some(item => item.value === "历史专用" && item.used));
      if (i === 0) updateTemplateCategory(migrated, f.admin, cats.find(item => item.value === input.category).id, { active: false });
      else assert.equal(cats.find(item => item.value === input.category).active, false);
      assert.equal(getTemplate(migrated, f.salesA, created.id).versions.length, 1);
      assert.throws(() => getTemplateDownload(migrated, f.config, f.salesA, created.id, legacy), error => error.status === 404);
      assert.deepEqual(getTemplateDownload(migrated, f.config, f.admin, created.id, legacy).buffer, word);
      assert.throws(() => getTemplate(migrated, f.salesA, orphanId), error => error.status === 404);
      assert.deepEqual(getTemplateDownload(migrated, f.config, f.admin, orphanId, orphanVersion).buffer, word);
      assert.equal(migrated.prepare("SELECT status FROM template_center_versions WHERE id = ?").get(legacy).status, "DRAFT");
      assert.deepEqual(migrated.pragma("foreign_key_check"), []);
    } finally { migrated.close(); }
  }
});

test("所有模板版本和历史未发布文件纳入备份且隔离恢复", async t => {
  const f = fixture(t);
  initializeQuoteTemplate(f.db, f.config);
  const created = await createTemplate(f.db, f.config, f.admin, input, upload());
  const legacy = addLegacyUnpublished(f.db, f.config, f.admin, created.id, 2);
  const second = await uploadVersion(f.db, f.config, f.admin, created.id, { note: "版本三", publishMode: "DIRECT" }, upload());
  assert.equal(second.currentVersion.number, 3);
  const databasePath = path.join(f.root, "runtime", "data.sqlite");
  const backupPath = path.join(f.root, "backups");
  const backup = await createBackup({ db: f.db, databasePath, storagePath: f.config.storagePath, backupPath, reason: "模板中心测试" });
  assert.equal(backup.manifest.files.filter(item => item.referenceTypes.includes("template_center_versions")).length, 4);
  assert.equal((await verifyBackupBatch(backup.batchPath)).validation.filesVerified, 4);
  const restored = await restoreBackup({ batchPath: backup.batchPath, targetPath: path.join(f.root, "restore"), databasePath, storagePath: f.config.storagePath, backupPath });
  const restoredDb = createDatabase(restored.databasePath);
  try {
    const restoredConfig = { storagePath: restored.storagePath };
    assert.deepEqual(getTemplateDownload(restoredDb, restoredConfig, f.admin, created.id, legacy).buffer, word);
    assert.deepEqual(getTemplateDownload(restoredDb, restoredConfig, f.salesA, created.id).buffer, word);
  } finally { restoredDb.close(); }
});

test("升级前没有模板中心表的旧数据库仍可备份、校验并恢复", async t => {
  const f = fixture(t);
  f.db.exec("DROP TABLE template_center_events; DROP TABLE template_center_versions; DROP TABLE template_center_templates; DROP TABLE template_center_maintainers; DROP TABLE template_center_categories;");
  const databasePath = path.join(f.root, "runtime", "data.sqlite");
  const backupPath = path.join(f.root, "backups");
  const backup = await createBackup({ db: f.db, databasePath, storagePath: f.config.storagePath, backupPath, reason: "旧版数据库测试" });
  await verifyBackupBatch(backup.batchPath);
  const restored = await restoreBackup({ batchPath: backup.batchPath, targetPath: path.join(f.root, "restore-old"), databasePath, storagePath: f.config.storagePath, backupPath });
  const upgraded = createDatabase(restored.databasePath);
  try { assert.equal(upgraded.prepare("SELECT COUNT(*) AS n FROM template_center_templates").get().n, 0); }
  finally { upgraded.close(); }
});

test("模板中心 HTTP 接口执行分类权限、旧页面拦截与直接发布", async t => {
  const f = fixture(t);
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.salesB], { ...f.config, launchProfile: "CORE" });
  t.after(() => api.close());
  const form = (mode = "DIRECT", category = input.category) => { const body = new FormData(); for (const [key, value] of Object.entries({ ...input, category })) if (key !== "publishMode") body.append(key, value); if (mode) body.append("publishMode", mode); body.append("file", new Blob([word], { type: mime }), "example.docx"); return body; };
  assert.equal((await api.request(f.salesA, "/api/admin/template-categories")).status, 403);
  assert.equal((await api.request(f.salesA, "/api/admin/template-categories", "POST", { value: "未授权" })).status, 403);
  assert.equal((await api.request(f.salesA, "/api/template-center/templates", "POST", form())).status, 403);
  assert.equal((await api.request(f.admin, `/api/template-center/maintainers/${f.salesA.id}`, "PUT", { assigned: true })).status, 200);
  assert.equal((await api.request(f.salesA, "/api/template-center/templates", "POST", form(null))).status, 409);
  const created = await api.request(f.salesA, "/api/template-center/templates", "POST", form());
  assert.equal(created.status, 201);
  assert.equal(created.body.currentVersion.number, 1);
  assert.equal(created.body.currentVersion.note, "");
  const base = `/api/template-center/templates/${created.body.id}`;
  const missingUpdateNote = await api.request(f.salesA, `${base}/versions`, "POST", form());
  assert.equal(missingUpdateNote.status, 400);
  assert.equal(missingUpdateNote.body.error.code, "TEMPLATE_FIELD_REQUIRED");
  assert.equal((await api.request(f.salesA, `${base}/versions/${created.body.createdVersionId}/publish`, "POST", {})).status, 409);
  assert.equal((await api.request(f.salesB, `${base}/versions/${created.body.createdVersionId}/publish`, "POST", {})).status, 403);
  const downloaded = await api.request(f.salesB, `${base}/download`);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.body, word);
  const logs = await api.request(f.salesB, `/api/template-center/events?templateId=${created.body.id}`);
  assert.equal(logs.status, 200);
  assert.equal(logs.body.total, 1);
  assert.equal(logs.body.items[0].action, "DOWNLOAD");
});

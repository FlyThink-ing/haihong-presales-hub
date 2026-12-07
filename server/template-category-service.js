import { randomUUID } from "node:crypto";
import { audit } from "./audit.js";
import { nowIso } from "./database.js";
import { assert } from "./domain.js";

function requireAdmin(actor) {
  assert(actor?.role === "ADMIN", 403, "TEMPLATE_CATEGORY_ADMIN_REQUIRED", "仅管理员可以维护模板分类");
}

function cleanValue(value) {
  assert(typeof value === "string" && value.trim().length > 0 && value.trim().length <= 50, 400, "TEMPLATE_CATEGORY_INVALID", "分类名称须为 1 至 50 字的非空文本");
  return value.trim();
}

function isUsed(db, row) {
  return Boolean(row.used_at || db.prepare("SELECT 1 FROM template_center_templates WHERE category = ? LIMIT 1").get(row.value));
}

function view(db, row) {
  return { id: row.id, value: row.value, active: Boolean(row.is_active), used: isUsed(db, row), createdAt: row.created_at, updatedAt: row.updated_at };
}

export function listTemplateCategories(db, actor, { includeDisabled = false } = {}) {
  if (includeDisabled) requireAdmin(actor);
  return db.prepare(`SELECT * FROM template_center_categories ${includeDisabled ? "" : "WHERE is_active = 1"} ORDER BY created_at, id`).all().map(row => view(db, row));
}

export function createTemplateCategory(db, actor, input) {
  requireAdmin(actor);
  const value = cleanValue(input.value);
  assert(!db.prepare("SELECT 1 FROM template_center_categories WHERE value = ?").get(value), 409, "TEMPLATE_CATEGORY_EXISTS", "该模板分类已存在");
  const id = randomUUID();
  const now = nowIso();
  db.transaction(() => {
    db.prepare("INSERT INTO template_center_categories (id, value, is_active, created_by, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)").run(id, value, actor.id, now, now);
    audit(db, { actorId: actor.id, action: "TEMPLATE_CATEGORY_CREATED", entityType: "TEMPLATE_CATEGORY", entityId: id, summary: { value } });
  })();
  return view(db, db.prepare("SELECT * FROM template_center_categories WHERE id = ?").get(id));
}

export function updateTemplateCategory(db, actor, id, input) {
  requireAdmin(actor);
  const row = db.prepare("SELECT * FROM template_center_categories WHERE id = ?").get(id);
  assert(row, 404, "TEMPLATE_CATEGORY_NOT_FOUND", "模板分类不存在");
  const value = input.value === undefined ? row.value : cleanValue(input.value);
  const active = input.active === undefined ? Boolean(row.is_active) : input.active;
  assert(typeof active === "boolean", 400, "TEMPLATE_CATEGORY_STATUS_INVALID", "分类状态无效");
  assert(value === row.value || !isUsed(db, row), 409, "TEMPLATE_CATEGORY_IN_USE", "已使用的分类不能改名，可停用后新增分类");
  assert(!db.prepare("SELECT 1 FROM template_center_categories WHERE value = ? AND id <> ?").get(value, id), 409, "TEMPLATE_CATEGORY_EXISTS", "该模板分类已存在");
  db.transaction(() => {
    db.prepare("UPDATE template_center_categories SET value = ?, is_active = ?, updated_at = ? WHERE id = ?").run(value, Number(active), nowIso(), id);
    audit(db, { actorId: actor.id, action: "TEMPLATE_CATEGORY_UPDATED", entityType: "TEMPLATE_CATEGORY", entityId: id, summary: { before: { value: row.value, active: Boolean(row.is_active) }, after: { value, active } } });
  })();
  return view(db, db.prepare("SELECT * FROM template_center_categories WHERE id = ?").get(id));
}

export function deleteTemplateCategory(db, actor, id) {
  requireAdmin(actor);
  const row = db.prepare("SELECT * FROM template_center_categories WHERE id = ?").get(id);
  assert(row, 404, "TEMPLATE_CATEGORY_NOT_FOUND", "模板分类不存在");
  assert(!isUsed(db, row), 409, "TEMPLATE_CATEGORY_IN_USE", "已使用的分类不能删除，请停用");
  db.transaction(() => {
    db.prepare("DELETE FROM template_center_categories WHERE id = ?").run(id);
    audit(db, { actorId: actor.id, action: "TEMPLATE_CATEGORY_DELETED", entityType: "TEMPLATE_CATEGORY", entityId: id, summary: { value: row.value } });
  })();
}

export function validateTemplateCategory(db, value, previousValue = null) {
  if (value === previousValue) return;
  assert(db.prepare("SELECT 1 FROM template_center_categories WHERE value = ? AND is_active = 1").get(value), 400, "TEMPLATE_CATEGORY_NOT_ENABLED", "请选择启用中的模板分类");
}

export function recordTemplateCategoryUsage(db, value) {
  db.prepare("UPDATE template_center_categories SET used_at = COALESCE(used_at, ?) WHERE value = ?").run(nowIso(), value);
}

export function ensureImportedQuoteCategory(db) {
  const now = nowIso();
  db.prepare("INSERT OR IGNORE INTO template_center_categories (id, value, is_active, used_at, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)").run(randomUUID(), "报价类", now, now, now);
  recordTemplateCategoryUsage(db, "报价类");
}

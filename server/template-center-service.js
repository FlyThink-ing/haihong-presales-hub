import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { audit } from "./audit.js";
import { validateAttachmentFormat } from "./attachment-format.js";
import { nowIso } from "./database.js";
import { AppError, assert, ROLES } from "./domain.js";
import { removeManagedFile, resolveManagedPath, safeDownloadName, storeManagedBuffer } from "./file-service.js";
import { sha256 } from "./security.js";
import { ensureImportedQuoteCategory, recordTemplateCategoryUsage, validateTemplateCategory } from "./template-category-service.js";

const DEFAULT_QUOTE_TEMPLATE = fileURLToPath(new URL("./templates/quote-standard-template.docx", import.meta.url));
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FORMATS = new Set([".docx", ".xlsx", ".pptx", ".pdf"]);
const ACTIONS = new Set(["IMPORT", "UPLOAD", "EDIT_DRAFT", "EDIT", "PUBLISH", "UPLOAD_AND_PUBLISH", "DOWNLOAD", "DISABLE", "ENABLE"]);
const DIRECT_PUBLICATION_DETAIL = "上传完成，版本已生效";

function clean(value, label, max, required = true) {
  const text = String(value ?? "").trim();
  assert(!required || text, 400, "TEMPLATE_FIELD_REQUIRED", `${label}不能为空`);
  assert(text.length <= max, 400, "TEMPLATE_FIELD_TOO_LONG", `${label}不能超过 ${max} 个字符`);
  return text;
}

export function canMaintainTemplates(db, actor) {
  return Boolean(actor && (actor.role === ROLES.ADMIN || db.prepare("SELECT 1 FROM template_center_maintainers WHERE user_id = ?").get(actor.id)));
}

export function requireTemplateMaintainer(db, actor) {
  assert(canMaintainTemplates(db, actor), 403, "TEMPLATE_MAINTAINER_REQUIRED", "只有模板维护人可以执行此操作");
}

function requireAdmin(actor) {
  assert(actor?.role === ROLES.ADMIN, 403, "TEMPLATE_ADMIN_REQUIRED", "只有系统管理员可以指定模板维护人");
}

function record(db, actorId, templateId, versionId, action, detail = "") {
  const time = nowIso();
  db.prepare("INSERT INTO template_center_events (id, template_id, version_id, actor_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), templateId, versionId || null, actorId || null, action, detail, time);
  audit(db, { actorId: actorId || null, action: `TEMPLATE_${action}`, entityType: "TEMPLATE_CENTER", entityId: templateId, summary: { versionId: versionId || null, detail } });
}

function storedBuffer(config, version) {
  let buffer;
  try { buffer = fs.readFileSync(resolveManagedPath(config, version.storage_key)); }
  catch { throw new AppError(404, "TEMPLATE_FILE_MISSING", "模板文件缺失，请联系管理员核查备份"); }
  assert(buffer.length === version.size_bytes && sha256(buffer) === version.sha256, 409, "TEMPLATE_FILE_CHANGED", "模板文件校验不一致，请联系管理员核查备份");
  return buffer;
}

// Import the previously configured company file exactly once. A missing source must never
// overwrite an already managed version or prevent the other modules from starting.
export function initializeQuoteTemplate(db, config) {
  if (db.prepare("SELECT id FROM template_center_templates WHERE system_key = 'quote-standard'").get()) return true;
  if (!config.storagePath) return false;
  let buffer;
  try { buffer = fs.readFileSync(config.quoteStandardTemplatePath || DEFAULT_QUOTE_TEMPLATE); }
  catch { return false; }
  if (buffer.length < 4 || buffer.length > 20 * 1024 * 1024 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false;
  const stored = storeManagedBuffer(config, { directory: "template-center", extension: ".docx", buffer });
  const id = randomUUID();
  const versionId = randomUUID();
  const now = nowIso();
  try {
    db.transaction(() => {
      ensureImportedQuoteCategory(db);
      db.prepare("INSERT INTO template_center_templates (id, system_key, name, category, description, current_version_id, created_at) VALUES (?, 'quote-standard', ?, ?, ?, ?, ?)")
        .run(id, "软件报价单标准模板", "报价类", "用于制作软件报价单。", versionId, now);
      db.prepare("INSERT INTO template_center_versions (id, template_id, version_number, status, change_note, original_name, storage_key, mime_type, size_bytes, sha256, uploaded_at, published_at) VALUES (?, ?, 1, 'PUBLISHED', ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(versionId, id, "从原标准报价模板导入。", "软件报价单标准模板.docx", stored.storageKey, DOCX_MIME, stored.sizeBytes, stored.sha256, now, now);
      record(db, null, id, versionId, "IMPORT", "从原标准报价模板导入当前有效版");
    })();
  } catch (error) {
    removeManagedFile(config, stored.storageKey);
    if (db.prepare("SELECT id FROM template_center_templates WHERE system_key = 'quote-standard'").get()) return true;
    throw error;
  }
  return true;
}

function templateRow(db, actor, id) {
  const row = db.prepare("SELECT * FROM template_center_templates WHERE id = ?").get(id);
  if (!row || (!canMaintainTemplates(db, actor) && (!row.is_active || !row.current_version_id))) {
    throw new AppError(404, "TEMPLATE_NOT_FOUND", "模板不存在或当前账号无权查看");
  }
  return row;
}

function versionView(row, currentVersionId, maintain) {
  return {
    id: row.id, number: row.version_number, status: row.status,
    current: row.id === currentVersionId, note: row.change_note,
    originalName: row.original_name, sizeBytes: row.size_bytes,
    uploadedBy: row.uploader_name || "系统导入", uploadedAt: row.uploaded_at,
    publishedBy: row.publisher_name || (row.published_at ? "系统导入" : null),
    publishedAt: row.published_at, downloadCount: row.download_count,
    canDownload: (row.status === "PUBLISHED" && (maintain || row.id === currentVersionId)) || (maintain && row.status === "DRAFT")
  };
}

function readVersions(db, template, maintain) {
  return db.prepare(`SELECT v.*, u.display_name AS uploader_name, p.display_name AS publisher_name,
    (SELECT COUNT(*) FROM template_center_events e WHERE e.version_id = v.id AND e.action = 'DOWNLOAD') AS download_count
    FROM template_center_versions v LEFT JOIN users u ON u.id = v.uploaded_by LEFT JOIN users p ON p.id = v.published_by
    WHERE v.template_id = ? AND (? = 1 OR v.status = 'PUBLISHED') ORDER BY v.version_number DESC`)
    .all(template.id, maintain ? 1 : 0).map(row => versionView(row, template.current_version_id, maintain));
}

function templateView(db, row, actor, maintain) {
  const versions = readVersions(db, row, maintain);
  const current = versions.find(v => v.id === row.current_version_id) || null;
  const last = db.prepare("SELECT version_id FROM template_center_events WHERE template_id = ? AND actor_id = ? AND action = 'DOWNLOAD' ORDER BY rowid DESC LIMIT 1").get(row.id, actor.id);
  const counts = db.prepare("SELECT COUNT(*) AS total FROM template_center_events WHERE template_id = ? AND action = 'DOWNLOAD'").get(row.id);
  return { id: row.id, name: row.name, category: row.category, description: row.description, active: Boolean(row.is_active),
    currentVersion: current, hasDraft: maintain && versions.some(v => v.status === "DRAFT" && (!current || v.number > current.number)),
    downloadCount: counts.total, hasUpdate: Boolean(last && current && last.version_id !== current.id), createdAt: row.created_at };
}

export function listTemplates(db, actor) {
  const maintain = canMaintainTemplates(db, actor);
  const rows = db.prepare("SELECT * FROM template_center_templates WHERE (? = 1 OR (is_active = 1 AND current_version_id IS NOT NULL)) ORDER BY created_at DESC, rowid DESC").all(maintain ? 1 : 0);
  return { canMaintain: maintain, canManageMaintainers: actor.role === ROLES.ADMIN,
    quoteTemplateMissing: maintain && !db.prepare("SELECT 1 FROM template_center_templates WHERE system_key = 'quote-standard'").get(),
    items: rows.map(row => templateView(db, row, actor, maintain)) };
}

export function getTemplate(db, actor, id) {
  const row = templateRow(db, actor, id);
  const maintain = canMaintainTemplates(db, actor);
  return { ...templateView(db, row, actor, maintain), versions: readVersions(db, row, maintain), canMaintain: maintain };
}

async function validateFile(file) {
  assert(file?.originalname && FORMATS.has(path.extname(file.originalname).toLowerCase()), 415, "TEMPLATE_FORMAT_INVALID", "只允许上传 DOCX、XLSX、PPTX 或 PDF 文件");
  return validateAttachmentFormat(file);
}

function requireDirectPublish(input) {
  assert(input?.publishMode === "DIRECT", 409, "TEMPLATE_CLIENT_OUTDATED", "模板发布方式已更新，请刷新页面后重试");
}

function publicationRequest(input, fingerprint) {
  const key = input?.requestKey == null ? "" : String(input.requestKey).trim();
  assert(!key || /^[A-Za-z0-9_-]{1,100}$/.test(key), 400, "TEMPLATE_REQUEST_INVALID", "上传请求标识无效，请刷新页面重试");
  return { key: key || null, digest: key ? sha256(Buffer.from(JSON.stringify(fingerprint), "utf8")) : null };
}

function previousPublication(db, actor, request) {
  if (!request.key) return null;
  const row = db.prepare("SELECT template_id, id AS version_id, request_digest FROM template_center_versions WHERE uploaded_by = ? AND request_key = ?").get(actor.id, request.key);
  assert(!row || row.request_digest === request.digest, 409, "TEMPLATE_REQUEST_CONFLICT", "本次上传内容已变更，请重新打开上传窗口");
  return row || null;
}

function publicationResult(db, actor, publication, replayed = false) {
  return { ...getTemplate(db, actor, publication.template_id), createdVersionId: publication.version_id, replayed };
}

function writePublishedVersion(db, actor, templateId, file, format, note, stored, versionId, request) {
  const template = templateRow(db, actor, templateId);
  assert(template.is_active, 409, "TEMPLATE_DISABLED", "请先启用模板再上传新版本");
  const number = db.prepare("SELECT COALESCE(MAX(version_number), 0) + 1 AS n FROM template_center_versions WHERE template_id = ?").get(templateId).n;
  const now = nowIso();
  db.prepare("INSERT INTO template_center_versions (id, template_id, version_number, status, change_note, original_name, storage_key, mime_type, size_bytes, sha256, uploaded_by, uploaded_at, request_key, request_digest, published_by, published_at) VALUES (?, ?, ?, 'PUBLISHED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(versionId, templateId, number, note, safeDownloadName(file.originalname, `模板${format.extension}`), stored.storageKey, format.mimeType, stored.sizeBytes, stored.sha256, actor.id, now, request.key, request.digest, actor.id, now);
  db.prepare("UPDATE template_center_templates SET current_version_id = ? WHERE id = ?").run(versionId, templateId);
  record(db, actor.id, templateId, versionId, "UPLOAD_AND_PUBLISH", DIRECT_PUBLICATION_DETAIL);
}

export async function createTemplate(db, config, actor, input, file) {
  requireTemplateMaintainer(db, actor);
  requireDirectPublish(input);
  const name = clean(input.name, "模板名称", 100);
  const category = clean(input.category, "分类", 50);
  const description = clean(input.description, "用途说明", 1000, false);
  const note = clean(input.note, "首次发布说明", 1000, false);
  const format = await validateFile(file);
  const request = publicationRequest(input, { kind: "CREATE", name, category, description, note, filename: safeDownloadName(file.originalname, "template"), sha256: sha256(file.buffer) });
  const existing = previousPublication(db, actor, request);
  if (existing) return publicationResult(db, actor, existing, true);
  const id = randomUUID();
  const createdVersionId = randomUUID();
  const stored = storeManagedBuffer(config, { directory: "template-center", extension: format.extension, buffer: file.buffer });
  let publication;
  try {
    publication = db.transaction(() => {
      const concurrent = previousPublication(db, actor, request);
      if (concurrent) return concurrent;
      validateTemplateCategory(db, category);
      db.prepare("INSERT INTO template_center_templates (id, name, category, description, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, category, description, actor.id, nowIso());
      recordTemplateCategoryUsage(db, category);
      writePublishedVersion(db, actor, id, file, format, note, stored, createdVersionId, request);
      return { template_id: id, version_id: createdVersionId };
    }).immediate();
  } catch (error) { removeManagedFile(config, stored.storageKey); throw error; }
  const replayed = publication.version_id !== createdVersionId;
  if (replayed) removeManagedFile(config, stored.storageKey);
  return publicationResult(db, actor, publication, replayed);
}

export async function uploadVersion(db, config, actor, id, input, file) {
  requireTemplateMaintainer(db, actor);
  requireDirectPublish(input);
  const note = clean(input.note, "更新说明", 1000);
  templateRow(db, actor, id);
  const format = await validateFile(file);
  const request = publicationRequest(input, { kind: "VERSION", templateId: id, note, filename: safeDownloadName(file.originalname, "template"), sha256: sha256(file.buffer) });
  const existing = previousPublication(db, actor, request);
  if (existing) return publicationResult(db, actor, existing, true);
  const createdVersionId = randomUUID();
  const stored = storeManagedBuffer(config, { directory: "template-center", extension: format.extension, buffer: file.buffer });
  let publication;
  try {
    publication = db.transaction(() => {
      const concurrent = previousPublication(db, actor, request);
      if (concurrent) return concurrent;
      writePublishedVersion(db, actor, id, file, format, note, stored, createdVersionId, request);
      return { template_id: id, version_id: createdVersionId };
    }).immediate();
  } catch (error) { removeManagedFile(config, stored.storageKey); throw error; }
  const replayed = publication.version_id !== createdVersionId;
  if (replayed) removeManagedFile(config, stored.storageKey);
  return publicationResult(db, actor, publication, replayed);
}

export function editTemplate(db, actor, id, input) {
  requireTemplateMaintainer(db, actor);
  const name = clean(input.name, "模板名称", 100);
  const category = clean(input.category, "分类", 50);
  const description = clean(input.description, "用途说明", 1000, false);
  db.transaction(() => {
    const template = templateRow(db, actor, id);
    validateTemplateCategory(db, category, template.category);
    db.prepare("UPDATE template_center_templates SET name = ?, category = ?, description = ? WHERE id = ?").run(name, category, description, id);
    recordTemplateCategoryUsage(db, category);
    record(db, actor.id, id, null, "EDIT", "修改模板资料");
  })();
  return getTemplate(db, actor, id);
}

export function setTemplateActive(db, actor, id, active) {
  requireTemplateMaintainer(db, actor);
  assert(typeof active === "boolean", 400, "TEMPLATE_STATUS_INVALID", "模板状态无效");
  db.transaction(() => {
    const template = templateRow(db, actor, id);
    if (Boolean(template.is_active) === active) return;
    db.prepare("UPDATE template_center_templates SET is_active = ? WHERE id = ?").run(active ? 1 : 0, id);
    record(db, actor.id, id, template.current_version_id, active ? "ENABLE" : "DISABLE", active ? "启用模板" : "停用模板，保留版本与记录");
  })();
  return getTemplate(db, actor, id);
}

export function getTemplateDownload(db, config, actor, id, versionId = null) {
  const template = templateRow(db, actor, id);
  const maintain = canMaintainTemplates(db, actor);
  const wanted = versionId || template.current_version_id;
  const version = db.prepare("SELECT * FROM template_center_versions WHERE id = ? AND template_id = ?").get(wanted, id);
  const canReadLegacy = maintain && Boolean(versionId) && version?.status === "DRAFT";
  if (!version || (!canReadLegacy && version.status !== "PUBLISHED") || (!maintain && (!template.is_active || version.id !== template.current_version_id))) {
    throw new AppError(404, "TEMPLATE_VERSION_NOT_FOUND", "版本不存在或当前账号无权下载");
  }
  const buffer = storedBuffer(config, version);
  db.transaction(() => record(db, actor.id, id, version.id, "DOWNLOAD", canReadLegacy ? "取回历史未发布文件" : "服务端已准备模板文件"))();
  return { buffer, mimeType: version.mime_type, downloadName: version.original_name };
}

export function getQuoteTemplateDownload(db, config, actor) {
  const row = db.prepare("SELECT id FROM template_center_templates WHERE system_key = 'quote-standard'").get();
  if (!row) throw new AppError(404, "QUOTE_TEMPLATE_UNAVAILABLE", "标准报价模板尚未导入，请联系管理员");
  return getTemplateDownload(db, config, actor, row.id);
}

export function listTemplateEvents(db, actor, filters = {}) {
  const maintain = canMaintainTemplates(db, actor);
  const conditions = [];
  const params = {};
  if (!maintain) { conditions.push("e.actor_id = @actor AND e.action = 'DOWNLOAD'"); params.actor = actor.id; }
  if (filters.templateId) { templateRow(db, actor, filters.templateId); conditions.push("e.template_id = @templateId"); params.templateId = filters.templateId; }
  if (filters.search) { conditions.push("t.name LIKE @search ESCAPE '\\'"); params.search = `%${String(filters.search).trim().slice(0, 100).replace(/[\\%_]/g, "\\$&")}%`; }
  if (filters.user && maintain) { conditions.push("u.display_name LIKE @user ESCAPE '\\'"); params.user = `%${String(filters.user).trim().slice(0, 100).replace(/[\\%_]/g, "\\$&")}%`; }
  if (filters.action) {
    assert(ACTIONS.has(filters.action), 400, "TEMPLATE_ACTION_INVALID", "操作类型无效");
    conditions.push("e.action = @action OR (@action IN ('UPLOAD', 'PUBLISH') AND e.action = 'UPLOAD_AND_PUBLISH')");
    params.action = filters.action;
  }
  for (const [key, op] of [["from", ">="], ["to", "<="]]) {
    if (filters[key]) { assert(/^\d{4}-\d{2}-\d{2}$/.test(filters[key]), 400, "TEMPLATE_DATE_INVALID", "日期格式无效"); conditions.push(`date(e.created_at, '+8 hours') ${op} @${key}`); params[key] = filters[key]; }
  }
  if (filters.from && filters.to) assert(filters.from <= filters.to, 400, "TEMPLATE_DATE_INVALID", "起始日期不能晚于结束日期");
  const where = conditions.length ? `WHERE (${conditions.join(") AND (")})` : "";
  // The old direct-publish transaction wrote two consecutive events for the same version.
  // Check its specific upload detail and version metadata instead of merging by display time.
  const events = `WITH direct_pairs AS (
    SELECT upl.rowid AS upload_row, pub.rowid AS publish_row
    FROM template_center_events pub
    JOIN template_center_events upl ON upl.rowid = pub.rowid - 1
      AND upl.template_id = pub.template_id AND upl.version_id = pub.version_id AND upl.actor_id = pub.actor_id
    JOIN template_center_versions version ON version.id = pub.version_id
      AND version.uploaded_by = pub.actor_id AND version.published_by = pub.actor_id
      AND version.uploaded_at = version.published_at
    WHERE upl.action = 'UPLOAD' AND upl.detail = '上传模板文件'
      AND pub.action = 'PUBLISH' AND pub.detail = '发布当前有效版'
  ), visible_events AS (
    SELECT e.rowid AS sequence, e.id, e.template_id, e.version_id, e.actor_id, e.created_at,
      CASE WHEN pair.publish_row IS NULL THEN e.action ELSE 'UPLOAD_AND_PUBLISH' END AS action,
      CASE WHEN pair.publish_row IS NULL THEN e.detail ELSE @directDetail END AS detail
    FROM template_center_events e
    LEFT JOIN direct_pairs pair ON pair.publish_row = e.rowid
    WHERE NOT EXISTS (SELECT 1 FROM direct_pairs WHERE upload_row = e.rowid)
  )`;
  params.directDetail = DIRECT_PUBLICATION_DETAIL;
  const from = "FROM visible_events e JOIN template_center_templates t ON t.id = e.template_id LEFT JOIN template_center_versions v ON v.id = e.version_id LEFT JOIN users u ON u.id = e.actor_id";
  const total = db.prepare(`${events} SELECT COUNT(*) AS count ${from} ${where}`).get(params).count;
  const page = Math.max(1, Math.min(100000, Number.parseInt(filters.page, 10) || 1));
  const items = db.prepare(`${events} SELECT e.*, t.name AS template_name, v.version_number, u.display_name AS actor_name ${from} ${where} ORDER BY e.created_at DESC, e.sequence DESC LIMIT 50 OFFSET @offset`)
    .all({ ...params, offset: (page - 1) * 50 }).map(row => ({ id: row.id, templateId: row.template_id, templateName: row.template_name, versionNumber: row.version_number, actor: row.actor_name || "系统导入", action: row.action, detail: row.detail, createdAt: row.created_at }));
  return { items, total, page, pageSize: 50, canMaintain: maintain };
}

export function listTemplateMaintainers(db, actor) {
  requireAdmin(actor);
  return db.prepare(`SELECT u.id, u.display_name, u.username, u.role, u.is_active, m.user_id AS assigned FROM users u
    LEFT JOIN template_center_maintainers m ON m.user_id = u.id ORDER BY u.is_active DESC, u.display_name`).all()
    .map(row => ({ id: row.id, displayName: row.display_name, username: row.username, role: row.role, active: Boolean(row.is_active), assigned: Boolean(row.assigned), admin: row.role === ROLES.ADMIN }));
}

export function setTemplateMaintainer(db, actor, userId, assigned) {
  requireAdmin(actor);
  assert(typeof assigned === "boolean", 400, "TEMPLATE_PERMISSION_INVALID", "权限设置无效");
  const user = db.prepare("SELECT id, is_active, role FROM users WHERE id = ?").get(userId);
  assert(user && user.role !== ROLES.ADMIN && (!assigned || user.is_active), 400, "TEMPLATE_MAINTAINER_INVALID", "请选择启用中的非管理员账号");
  db.transaction(() => {
    const result = assigned
      ? db.prepare("INSERT OR IGNORE INTO template_center_maintainers (user_id, granted_by, granted_at) VALUES (?, ?, ?)").run(userId, actor.id, nowIso())
      : db.prepare("DELETE FROM template_center_maintainers WHERE user_id = ?").run(userId);
    if (result.changes) audit(db, { actorId: actor.id, action: assigned ? "TEMPLATE_MAINTAINER_GRANTED" : "TEMPLATE_MAINTAINER_REVOKED", entityType: "USER", entityId: userId });
  })();
  return { items: listTemplateMaintainers(db, actor) };
}

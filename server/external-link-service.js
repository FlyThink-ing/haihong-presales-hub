import { audit } from "./audit.js";
import { assert, ROLES } from "./domain.js";

const MAX_LINKS = 10;
const invalidCharacters = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

function checkedLink(item) {
  const label = typeof item?.label === "string" ? item.label.trim() : "";
  const url = typeof item?.url === "string" ? item.url.trim() : "";
  assert(label && label.length <= 40 && !invalidCharacters.test(label), 400, "EXTERNAL_LINK_LABEL_INVALID", "请输入 1–40 字的链接名称");
  assert(url.length <= 2048 && /^https?:\/\/[^/\\\s]/i.test(url) && !invalidCharacters.test(url) && !url.includes("\\"), 400, "EXTERNAL_LINK_URL_INVALID", "请输入完整的 HTTP 或 HTTPS 网页地址");
  let parsed;
  try { parsed = new URL(url); } catch { /* Handled by validation below. */ }
  assert(parsed && ["http:", "https:"].includes(parsed.protocol) && parsed.hostname && !parsed.username && !parsed.password, 400, "EXTERNAL_LINK_URL_INVALID", "请输入完整的 HTTP 或 HTTPS 网页地址，不要在地址中填写账号或密码");
  return { label, url: parsed.href };
}

export function getExternalLinks(db) {
  const row = db.prepare("SELECT links_json, revision FROM external_link_settings WHERE singleton_id = 1").get();
  return row ? { items: JSON.parse(row.links_json), revision: row.revision } : { items: [], revision: 0 };
}

export function replaceExternalLinks(db, actor, input) {
  assert(actor?.role === ROLES.ADMIN, 403, "EXTERNAL_LINK_ADMIN_REQUIRED", "仅系统管理员可配置外部链接");
  assert(Array.isArray(input?.items) && input.items.length <= MAX_LINKS, 400, "EXTERNAL_LINK_LIST_INVALID", "最多可配置 10 个外部链接");
  assert(Number.isSafeInteger(input?.revision) && input.revision >= 0, 400, "EXTERNAL_LINK_REVISION_INVALID", "配置版本无效，请刷新后重试");
  const items = input.items.map(checkedLink);
  return db.transaction(() => {
    const current = getExternalLinks(db);
    assert(current.revision === input.revision, 409, "EXTERNAL_LINKS_CHANGED", "外部链接已被其他管理员更新，请关闭窗口并刷新后重试");
    const revision = current.revision + 1;
    db.prepare("INSERT INTO external_link_settings (singleton_id, links_json, revision) VALUES (1, ?, ?) ON CONFLICT(singleton_id) DO UPDATE SET links_json = excluded.links_json, revision = excluded.revision").run(JSON.stringify(items), revision);
    audit(db, { actorId: actor.id, action: "EXTERNAL_LINKS_UPDATED", entityType: "SYSTEM_SETTING", entityId: "external_links", summary: { count: items.length, revision } });
    return { items, revision };
  })();
}

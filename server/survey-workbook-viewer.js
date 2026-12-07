import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getAttachmentPreview, getAttachmentSnapshotPreview } from "./attachment-service.js";
import { assert } from "./domain.js";
import { sha256 } from "./security.js";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TTL_MS = 5 * 60 * 1000;
const MAX_TICKETS = 1000;

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signature(key, body) {
  return createHmac("sha256", key).update(body).digest("base64url");
}

function sign(secret, payload) {
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}`;
  return `${body}.${signature(secret, body)}`;
}

function validDocsDownload(secret, authorization, url, now) {
  const token = /^Bearer ([\w.-]{1,8192})$/i.exec(authorization || "")?.[1];
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [head, payload, digest] = parts;
  const expected = signature(secret, `${head}.${payload}`);
  if (expected.length !== digest.length || !timingSafeEqual(Buffer.from(digest), Buffer.from(expected))) return false;
  try {
    if (JSON.parse(Buffer.from(head, "base64url").toString()).alg !== "HS256") return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    return claims.payload?.url === url && [undefined, "download"].includes(claims.operation)
      && (claims.exp === undefined || (Number.isSafeInteger(claims.exp) && claims.exp > now))
      && (claims.nbf === undefined || (Number.isSafeInteger(claims.nbf) && claims.nbf <= now));
  } catch { return false; }
}

export function createSurveyWorkbookViewer(db, config) {
  const settings = config.workbookViewer;
  if (!settings) return null;
  const tickets = new Map();
  const sourcePath = ticket => `/api/survey-workbook-source/${ticket}`;
  const open = (req, res, file, reference) => {
    assert(file.targetType === "SURVEY_RECORD" && [DOCX, XLSX].includes(file.mimeType), 415, "WORKBOOK_VIEWER_FORMAT_INVALID", "仅支持查看 Word 或 Excel 原件");
    const document = file.mimeType === DOCX ? { type: "word", fileType: "docx", label: "Word" } : { type: "cell", fileType: "xlsx", label: "Excel" };
    const now = Date.now();
    for (const [key, entry] of tickets) if (entry.expiresAt <= now) tickets.delete(key);
    assert(tickets.size < MAX_TICKETS, 503, "WORKBOOK_VIEWER_BUSY", "原件查看暂时繁忙，请稍后重试");
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = now + TTL_MS;
    const url = `${settings.storageOrigin}${sourcePath(ticket)}`;
    tickets.set(ticket, { reference, versionId: file.attachmentVersionId, mimeType: file.mimeType, tokenHash: req.session.tokenHash, expiresAt });
    const documentKey = sha256(`${settings.storageOrigin}:${file.attachmentVersionId}:${ticket}:${file.sha256}`);
    const editor = {
      documentType: document.type, type: "desktop", width: "100%", height: "100%",
      document: { fileType: document.fileType, key: documentKey, title: file.downloadName, url, permissions: { edit: false, download: false, print: false, comment: false, chat: false, review: false, fillForms: false } },
      editorConfig: { mode: "view", lang: "zh-CN", user: { id: req.user.id, name: req.user.displayName }, coEditing: { mode: "strict", change: false }, customization: { plugins: false, macros: false } }
    };
    const signed = { ...editor, token: sign(settings.jwtSecret, { ...editor, exp: Math.floor(expiresAt / 1000) }) };
    const scriptURL = `${settings.origin}/web-apps/apps/api/documents/api.js?shardkey=${documentKey}`;
    res.set({
      "Cache-Control": "private, no-store",
      "X-Frame-Options": "SAMEORIGIN",
      "Content-Security-Policy": `default-src 'none'; script-src 'self' ${settings.origin}; frame-src ${settings.origin}; connect-src ${settings.origin}; style-src 'unsafe-inline'; img-src data: ${settings.origin}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`
    }).type("html").send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${document.label} 原件查看</title><style>html,body,#workbook-editor{height:100%;margin:0}body{font:14px system-ui,sans-serif}#workbook-status{padding:12px}#workbook-editor iframe{border:0;width:100%;height:100%}</style></head><body><p id="workbook-status" role="status">正在打开 ${document.label} 原件…</p><div id="workbook-editor" data-label="${document.label}" data-config="${encode(signed)}"></div><script defer src="${scriptURL}"></script><script defer src="/survey-workbook-viewer.js"></script></body></html>`);
  };

  const source = (req, res) => {
    const ticket = req.params.ticket;
    const access = tickets.get(ticket);
    const now = Date.now();
    if (access && access.expiresAt <= now) tickets.delete(ticket);
    assert(access && access.expiresAt > now && validDocsDownload(settings.jwtSecret, req.get("Authorization"), `${settings.storageOrigin}${sourcePath(ticket)}`, Math.floor(now / 1000)),
      404, "WORKBOOK_SOURCE_NOT_FOUND", "原件授权无效或已过期");
    const actor = db.prepare(`SELECT u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1 AND u.must_change_password = 0`).get(access.tokenHash, new Date(now).toISOString());
    assert(actor, 404, "WORKBOOK_SOURCE_NOT_FOUND", "原件授权无效或已过期");
    const { id, snapshot } = access.reference;
    const file = snapshot ? getAttachmentSnapshotPreview(db, config, actor, id) : getAttachmentPreview(db, config, actor, id, access.versionId);
    assert(file.targetType === "SURVEY_RECORD" && file.mimeType === access.mimeType && file.attachmentVersionId === access.versionId,
      404, "WORKBOOK_SOURCE_NOT_FOUND", "原件授权无效或已过期");
    res.set("Cache-Control", "private, no-store").attachment(file.downloadName).type(file.mimeType).send(file.buffer);
  };

  return { open, source };
}

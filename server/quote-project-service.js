import { audit } from "./audit.js";
import { assert } from "./domain.js";

// Call inside the transaction that updates the current draft and its etag.
export function changeQuoteDraftProject(db, actor, draft, projectId) {
  if (projectId === undefined || projectId === draft.project_id) return;
  assert(typeof projectId === "string" && db.prepare(`
    SELECT 1 FROM projects WHERE id = ? AND customer_id = ? AND is_active = 1
  `).get(projectId, draft.customer_id), 400, "PROJECT_INVALID", "请选择该客户下未停用的项目");
  db.prepare("UPDATE quotes SET project_id = ? WHERE id = ?").run(projectId, draft.quote_id);
  audit(db, { actorId: actor.id, action: "QUOTE_DRAFT_PROJECT_CHANGED", entityType: "QUOTE_VERSION", entityId: draft.id,
    summary: { previousProjectId: draft.project_id, projectId } });
}

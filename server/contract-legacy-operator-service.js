import { audit } from "./audit.js";
import { nowIso } from "./database.js";
import { assert, ROLES } from "./domain.js";
import { requireCustomerAccess } from "./permissions.js";

function requireOperatorAdmin(actor) {
  assert(actor.role === ROLES.ADMIN, 403, "CONTRACT_LEGACY_OPERATOR_ADMIN_ONLY", "只有管理员可以配置历史报价资格处理人");
}

export function canManageContractLegacyAccess(db, actor) {
  return actor.role === ROLES.ADMIN || Boolean(db.prepare(
    "SELECT 1 FROM contract_legacy_access_operators o JOIN users u ON u.id=o.user_id WHERE o.user_id=? AND u.is_active=1"
  ).get(actor.id));
}

export function requireContractLegacyOperator(db, actor, customerId) {
  // This grant is an action only. It never adds the customer to the user's directory.
  requireCustomerAccess(db, actor, customerId, { companyDirectory: true });
  assert(canManageContractLegacyAccess(db, actor), 403, "CONTRACT_LEGACY_OPERATOR_REQUIRED", "当前账号未获历史报价资格开关权限");
  return db.prepare("SELECT id, full_name FROM customers WHERE id=? AND deleted_at IS NULL").get(customerId);
}

export function listContractLegacyOperators(db, actor) {
  requireOperatorAdmin(actor);
  return db.prepare("SELECT u.id, u.username, u.display_name, u.role, u.position_code, u.is_active, o.granted_at FROM users u LEFT JOIN contract_legacy_access_operators o ON o.user_id=u.id WHERE u.role <> 'ADMIN' AND (u.is_active=1 OR o.user_id IS NOT NULL) ORDER BY o.user_id IS NOT NULL DESC, u.is_active DESC, u.display_name, u.username")
    .all().map(row => ({
      id: row.id, username: row.username, displayName: row.display_name, role: row.role,
      positionCode: row.position_code, active: Boolean(row.is_active), assigned: Boolean(row.granted_at), grantedAt: row.granted_at
    }));
}

export function setContractLegacyOperator(db, actor, userId, assigned) {
  requireOperatorAdmin(actor);
  assert(typeof assigned === "boolean", 400, "CONTRACT_LEGACY_OPERATOR_INVALID", "请选择授权或撤销");
  return db.transaction(() => {
    const user = db.prepare("SELECT id, is_active, role FROM users WHERE id=?").get(userId);
    assert(user && user.role !== ROLES.ADMIN && (!assigned || user.is_active), 400, "CONTRACT_LEGACY_OPERATOR_USER_INVALID", "只能给启用中的非管理员账号授权");
    const result = assigned
      ? db.prepare("INSERT OR IGNORE INTO contract_legacy_access_operators (user_id, granted_by, granted_at) VALUES (?, ?, ?)").run(userId, actor.id, nowIso())
      : db.prepare("DELETE FROM contract_legacy_access_operators WHERE user_id=?").run(userId);
    if (result.changes) audit(db, {
      actorId: actor.id, action: assigned ? "CONTRACT_LEGACY_OPERATOR_GRANTED" : "CONTRACT_LEGACY_OPERATOR_REVOKED",
      entityType: "USER", entityId: userId
    });
    return { items: listContractLegacyOperators(db, actor) };
  }).immediate();
}

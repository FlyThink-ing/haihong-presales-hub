export function createClientId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function buildCustomerFilterQuery(filters = {}) {
  const params = new URLSearchParams();
  for (const key of ["search", "ownerId", "status", "relationshipStatus", "projectStage", "starredOnly", "starredFirst", "source", "customerType", "industry", "region", "registeredFrom", "registeredTo"]) {
    const value = String(filters[key] || "").trim();
    if (value) params.set(key, value);
  }
  return params.toString();
}

const followupCalendar = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

export function currentFollowupDate(now = new Date()) {
  return followupCalendar.format(now);
}

export function followupWeekRange(period = "this-week", now = new Date()) {
  const monday = new Date(`${currentFollowupDate(now)}T00:00:00Z`);
  const daysSinceMonday = (monday.getUTCDay() + 6) % 7;
  monday.setUTCDate(monday.getUTCDate() - daysSinceMonday - (period === "last-week" ? 7 : 0));
  const from = monday.toISOString().slice(0, 10);
  monday.setUTCDate(monday.getUTCDate() + 6);
  return { from, to: monday.toISOString().slice(0, 10) };
}

export function createLatestRequestGate() {
  let latest = 0;
  return {
    begin() { latest += 1; return latest; },
    invalidate() { latest += 1; },
    isCurrent(requestId) { return requestId === latest; }
  };
}

export function normalizedMapPosition(value) {
  const xPercent = value?.xPercent;
  const yPercent = value?.yPercent;
  if (typeof xPercent !== "number" || typeof yPercent !== "number" || !Number.isFinite(xPercent) || !Number.isFinite(yPercent) || xPercent < 0 || xPercent > 100 || yPercent < 0 || yPercent > 100) return null;
  return { left: xPercent, top: yPercent };
}

export function reminderTargetAction(target) {
  if (!target) return null;
  if (target.page === "customer") return { action: "customer", id: target.customerId, tab: target.tab || "overview" };
  if (["survey", "quote", "contract"].includes(target.page)) return { action: target.page, id: target.id };
  return null;
}

export function shouldShowSignedStatusSuggestion(contract) {
  return Boolean(contract?.status === "SIGNED" && contract?.customerStatusSuggestion?.requiresConfirmation);
}

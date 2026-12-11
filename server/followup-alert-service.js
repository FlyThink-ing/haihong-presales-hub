/**
 * Read-only: an alert represents the current state of a customer, not a task
 * someone can mark done without following up. Reassignment and a new follow-up
 * are reflected on the next read, without a scheduler or duplicate records.
 */
export function listStaleFollowupAlerts(db, actor, now = new Date()) {
  if (actor.role !== "PRESALES") return [];
  const timestamp = now.toISOString();
  const rows = db.prepare(`
    WITH clock AS (SELECT julianday(?) AS instant, date(?, '+8 hours') AS today),
    activity AS (
      SELECT c.id, c.full_name,
        COALESCE((
          SELECT MAX(CASE WHEN f.occurred_precision = 'DAY' THEN date(f.occurred_at)
                          ELSE date(f.occurred_at, '+8 hours') END)
          FROM followups f WHERE f.customer_id = c.id
            AND (CASE WHEN f.occurred_precision = 'DAY' THEN date(f.occurred_at) <= clock.today
                      ELSE julianday(f.occurred_at) <= clock.instant END)
        ), date(c.registered_on), date(c.created_at, '+8 hours')) AS last_activity_on,
        clock.today
      FROM customers c JOIN users u ON u.id = c.owner_id CROSS JOIN clock
      WHERE c.owner_id = ? AND u.is_active = 1 AND u.role = 'PRESALES'
        AND c.deleted_at IS NULL AND c.relationship_status = 'POTENTIAL'
        AND c.status NOT IN ('合同签订完成', '丢标', '中止')
    )
    SELECT id, full_name, last_activity_on,
      CAST(julianday(today) - julianday(last_activity_on) AS INTEGER) AS days
    FROM activity WHERE last_activity_on <= date(today, '-7 days')
    ORDER BY last_activity_on, id
  `).all(timestamp, timestamp, actor.id);
  return rows.map(row => ({
    id: row.id, customerName: row.full_name, lastActivityOn: row.last_activity_on, days: row.days
  }));
}

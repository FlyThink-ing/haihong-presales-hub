import nodemailer from "nodemailer";
import { randomUUID } from "node:crypto";
import { canApproveCustomerQuote, canDecideSurveyReview, canReadAllCustomersAndQuotes, canReadCustomer } from "./permissions.js";

const MAX_ATTEMPTS = 5;
const names = { QUOTE: "报价", CONTRACT: "合同", SURVEY: "调研技术评审" };
const stages = { MANAGER: "研发部经理", GENERAL_MANAGER: "综合部经理", VP: "副总经理" };
const outcomes = { APPROVED: "审核通过", REJECTED: "已退回", FEASIBLE: "可行", NOT_FEASIBLE: "不可行", CONDITIONAL: "有条件可行" };
const userSql = "SELECT id, display_name AS displayName, role, position_code AS positionCode, email FROM users WHERE is_active = 1";

function source(db, kind, id) {
  let row;
  if (kind === "QUOTE") {
    row = db.prepare(`SELECT v.*, q.customer_id, q.quote_number AS label, q.current_version_id,
      c.full_name AS customer_name, COALESCE(json_extract(v.snapshot_json, '$.project.name'), p.name) AS project_name
      FROM quote_versions v JOIN quotes q ON q.id = v.quote_id JOIN customers c ON c.id = q.customer_id
      LEFT JOIN projects p ON p.id = q.project_id WHERE v.id = ? AND q.deleted_at IS NULL AND c.deleted_at IS NULL`).get(id);
    if (!row) return null;
    if (!row.submitted_by) row.submitted_by = db.prepare(`SELECT actor_id FROM audit_logs WHERE entity_type = 'QUOTE_VERSION'
      AND entity_id = ? AND action = 'QUOTE_SUBMITTED' AND actor_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(id)?.actor_id;
    row.pendingStage = row.status.startsWith("PENDING") && row.current_version_id === id ? row.approval_stage || (row.status === "PENDING_MANAGER" ? "MANAGER" : "VP") : null;
    row.outcome = row.status === "APPROVED" ? "APPROVED" : row.status.includes("RETURNED") ? "REJECTED" : null;
    row.comment = db.prepare("SELECT comment FROM quote_approvals WHERE quote_version_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id)?.comment || "";
    row.label += ` · V${row.revision}.0`;
  } else if (kind === "CONTRACT") {
    row = db.prepare(`SELECT v.*, t.customer_id, t.current_version_id, c.full_name AS customer_name,
      p.name AS project_name, v.original_name AS label FROM uploaded_contract_versions v
      JOIN uploaded_contracts t ON t.id = v.contract_id JOIN customers c ON c.id = t.customer_id
      LEFT JOIN projects p ON p.id = t.project_id WHERE v.id = ? AND c.deleted_at IS NULL`).get(id);
    if (!row) return null;
    row.pendingStage = row.status === "PENDING" && row.current_version_id === id ? row.approval_stage : null;
    row.outcome = row.status === "APPROVED" ? "APPROVED" : row.status === "RETURNED" ? "REJECTED" : null;
    row.comment = db.prepare("SELECT comment FROM uploaded_contract_approvals WHERE version_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id)?.comment || "";
    row.label += ` · V${row.revision}.0`;
  } else if (kind === "SURVEY") {
    row = db.prepare(`SELECT v.*, r.customer_id, r.title AS label, c.full_name AS customer_name,
      p.name AS project_name FROM survey_feasibility_reviews v JOIN survey_records r ON r.id = v.survey_record_id
      JOIN customers c ON c.id = r.customer_id LEFT JOIN projects p ON p.id = r.project_id
      WHERE v.id = ? AND c.deleted_at IS NULL`).get(id);
    if (!row) return null;
    row.pendingStage = row.result ? null : "MANAGER";
    row.outcome = row.result;
    row.comment = row.reason || "";
  }
  return row || null;
}

function pendingRecipients(db, kind, row) {
  return db.prepare(`${userSql} AND role IN ('MANAGER','VP')`).all().filter(actor => kind === "SURVEY"
    ? canDecideSurveyReview(db, actor, row)
    : canApproveCustomerQuote(db, actor, row.customer_id, row.pendingStage));
}

function addJob(db, kind, row, purpose, recipientId, now = Date.now()) {
  const stage = purpose === "PENDING" ? row.pendingStage : null;
  const outcome = purpose === "RESULT" ? row.outcome : null;
  db.prepare(`INSERT OR IGNORE INTO approval_mail_outbox
    (id, event_key, kind, source_id, purpose, stage, outcome, recipient_id, next_attempt_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), `${kind}:${row.id}:${purpose}:${stage || outcome}:${recipientId}`,
      kind, row.id, purpose, stage, outcome, recipientId, now, new Date(now).toISOString());
}

// The business update and outbox entries commit together; SMTP runs later, outside this transaction.
export function withApprovalMail(db, mail, event, operation) {
  if (!mail?.enabled) return operation();
  return db.transaction(() => {
    const result = operation();
    const id = event.kind === "SURVEY" && event.action === "SUBMITTED" ? result.id : event.id;
    const row = source(db, event.kind, id);
    if (row?.pendingStage) for (const actor of pendingRecipients(db, event.kind, row)) addJob(db, event.kind, row, "PENDING", actor.id);
    else if (event.action === "DECIDED" && row?.outcome && row.submitted_by) addJob(db, event.kind, row, "RESULT", row.submitted_by);
    return result;
  })();
}

function reconcilePendingRecipients(db) {
  // Reassign notifications after a customer handover, including when the earlier email was already sent.
  for (const tracked of db.prepare("SELECT DISTINCT kind, source_id FROM approval_mail_outbox WHERE purpose = 'PENDING'").all()) {
    const row = source(db, tracked.kind, tracked.source_id);
    if (row?.pendingStage) for (const actor of pendingRecipients(db, tracked.kind, row)) addJob(db, tracked.kind, row, "PENDING", actor.id);
  }
}

export function prepareApprovalMail(db, mail, job) {
  const row = source(db, job.kind, job.source_id);
  const actor = db.prepare(`${userSql} AND id = ?`).get(job.recipient_id);
  if (!row || !actor) return { skip: "RECIPIENT_OR_SOURCE_UNAVAILABLE" };
  const pending = job.purpose === "PENDING";
  const allowed = pending
    ? row.pendingStage === job.stage && pendingRecipients(db, job.kind, row).some(item => item.id === actor.id)
    : row.outcome === job.outcome && row.submitted_by === actor.id && (job.kind === "SURVEY"
      ? canReadCustomer(db, actor, row.customer_id)
      : canReadAllCustomersAndQuotes(actor) || canReadCustomer(db, actor, row.customer_id));
  if (!allowed) return { skip: "STATE_OR_PERMISSION_CHANGED" };
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(actor.email || "")) return { error: "RECIPIENT_EMAIL_MISSING" };
  const submitter = db.prepare("SELECT display_name FROM users WHERE id = ?").get(row.submitted_by)?.display_name || "—";
  const state = pending ? `待${stages[job.stage] || "审批人"}处理` : outcomes[job.outcome] || "评审已完成";
  const section = { QUOTE: "报价管理", CONTRACT: "合同管理", SURVEY: "调研记录" }[job.kind];
  const text = [
    `${actor.displayName}，您好：`, "",
    `${names[job.kind]}${pending ? "待您处理" : "审批结果通知"}`,
    `客户：${row.customer_name}`, `项目：${row.project_name || "—"}`,
    `单据：${row.label}`, `送审人：${submitter}`, `状态：${state}`,
    ...(!pending ? [`审批意见：${row.comment || "—"}`] : []), "",
    `请登录系统，在“${section}”${pending ? "的待审批入口" : "中"}查看对应单据：`, mail.publicBaseUrl,
    "文件与审批操作均在系统内查看、处理，访问权限以当前账号为准。"
  ].join("\n");
  return { message: { from: { name: "海弘售前协同", address: mail.from }, to: actor.email,
    subject: `[海弘售前协同] ${pending ? "待审批" : "审批结果"}：${names[job.kind]} · ${row.label.replace(/[\r\n]/g, " ")}`,
    messageId: `<${job.id}@${mail.from.split("@")[1]}>`, text } };
}

export function createMailTransport(mail) {
  return nodemailer.createTransport({ host: mail.host, port: mail.port, secure: mail.secure,
    requireTLS: !mail.secure, auth: { user: mail.user, pass: mail.password },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true });
}

export function safeMailErrorCode(error) {
  return /^[A-Z][A-Z0-9_]{1,60}$/.test(error?.code || "") ? error.code : "MAIL_DELIVERY_FAILED";
}

export function startApprovalMailDispatcher({ db, mail, transport, logger = console, clock = Date.now, intervalMs = 5000 }) {
  if (!mail?.enabled) return null;
  const sender = transport || createMailTransport(mail);
  let stopped = false, active = null;
  db.prepare(`UPDATE approval_mail_outbox SET status = CASE WHEN attempts >= ? THEN 'FAILED' ELSE 'WAITING' END,
    error_code = 'PROCESS_RESTARTED' WHERE status = 'SENDING'`).run(MAX_ATTEMPTS);
  const deliver = async () => {
    reconcilePendingRecipients(db);
    for (let count = 0; count < 20 && !stopped; count++) {
      const now = clock();
      const job = db.prepare(`SELECT * FROM approval_mail_outbox WHERE status IN ('WAITING','FAILED')
        AND attempts < ? AND next_attempt_at <= ? ORDER BY created_at, rowid LIMIT 1`).get(MAX_ATTEMPTS, now);
      if (!job) break;
      const prepared = prepareApprovalMail(db, mail, job);
      if (prepared.skip) {
        db.prepare("UPDATE approval_mail_outbox SET status = 'SKIPPED', error_code = ? WHERE id = ?").run(prepared.skip, job.id);
        continue;
      }
      db.prepare("UPDATE approval_mail_outbox SET status = 'SENDING', attempts = attempts + 1, attempted_at = ? WHERE id = ?").run(new Date(now).toISOString(), job.id);
      try {
        if (prepared.error) throw Object.assign(new Error("Recipient email unavailable"), { code: prepared.error });
        const response = await sender.sendMail(prepared.message);
        if (!response.accepted?.length) throw Object.assign(new Error("SMTP did not accept recipient"), { code: "MAIL_RECIPIENT_REJECTED" });
        db.prepare("UPDATE approval_mail_outbox SET status = 'SENT', error_code = NULL, sent_at = ? WHERE id = ?").run(new Date(clock()).toISOString(), job.id);
      } catch (error) {
        const code = safeMailErrorCode(error);
        db.prepare("UPDATE approval_mail_outbox SET status = 'FAILED', error_code = ?, next_attempt_at = ? WHERE id = ?")
          .run(code, clock() + 60000 * 2 ** job.attempts, job.id);
        logger.error(`审批邮件投递失败 [${code}]，任务 ${job.id}；审批结果已保存`);
      }
    }
  };
  const run = () => {
    if (stopped || active) return active || Promise.resolve();
    active = Promise.resolve().then(deliver).catch(error => logger.error(`审批邮件队列异常 [${safeMailErrorCode(error)}]`))
      .finally(() => { active = null; });
    return active;
  };
  const timer = setInterval(() => { void run(); }, intervalMs);
  timer.unref?.();
  void run();
  return { run, async stop() { stopped = true; clearInterval(timer); await active; sender.close?.(); } };
}

export function mailStatus(db, enabled = false) {
  const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS count FROM approval_mail_outbox GROUP BY status").all().map(row => [row.status, row.count]));
  const recent = db.prepare(`SELECT m.id, m.kind, m.source_id AS sourceId, m.purpose, m.stage, m.outcome, m.status,
    m.attempts, m.error_code AS errorCode, m.created_at AS createdAt, m.sent_at AS sentAt, u.display_name AS recipientName
    FROM approval_mail_outbox m JOIN users u ON u.id = m.recipient_id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 30`).all();
  return { enabled, counts, recent };
}

export function retryFailedMail(db, id = null) {
  return db.prepare(`UPDATE approval_mail_outbox SET status = 'WAITING', attempts = 0, next_attempt_at = ?, error_code = NULL
    WHERE status = 'FAILED' ${id === null ? "" : "AND id = ?"}`).run(...(id === null ? [Date.now()] : [Date.now(), id])).changes;
}

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadMailConfig } from "../server/mail-config.js";
import { mailStatus, prepareApprovalMail, retryFailedMail, safeMailErrorCode, startApprovalMailDispatcher, withApprovalMail } from "../server/mail-notification-service.js";
import { createUploadedQuote } from "../server/quote-service.js";
import { uploadAttachment } from "../server/attachment-service.js";
import { transferCustomer } from "../server/customer-service.js";
import { uploadContractVersion } from "../server/uploaded-contract-service.js";
import { createSurveyRecord, getSurveyRecord } from "../server/survey-record-service.js";
import { addCustomerAndProject, setupBase, startTestApi } from "./test-utils.js";
import { quoteBindingPdfFixture } from "./pdf-fixtures.js";
import { shutdownApplication } from "../server/lifecycle.js";

function mailEnv() {
  return { HH_MAIL_ENABLED: "true", HH_MAIL_HOST: "smtp.example.invalid", HH_MAIL_PORT: "465", HH_MAIL_SECURE: "true",
    HH_MAIL_USER: "sender@example.invalid", HH_MAIL_PASSWORD: randomUUID(), HH_MAIL_FROM: "sender@example.invalid",
    HH_PUBLIC_BASE_URL: "https://presales.example.invalid" };
}

async function fixture(t, enabled = true) {
  const f = setupBase(), cleanup = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mail-test-"));
  const actors = [f.admin, f.salesA, f.salesB, f.salesOther, f.manager, f.managerOther, f.generalManager, f.vp];
  for (let i = 0; i < actors.length; i++) f.db.prepare("UPDATE users SET email = ? WHERE id = ?").run(`recipient-${i}@example.invalid`, actors[i].id);
  const mail = enabled ? loadMailConfig(mailEnv()) : { enabled: false };
  const config = { storagePath: root, launchProfile: "CORE", dataMode: "TEST", mail };
  const api = await startTestApi(f.db, f.admin, actors, config);
  cleanup.push(() => api.close());
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    f.db.close();
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + "hh-mail-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "邮件");
  const bytes = quoteBindingPdfFixture({ customer: customer.fullName });
  const newQuote = async (creator = f.admin) => {
    const quote = createUploadedQuote(f.db, creator, { customerId: customer.id, projectId: project.id, amountCents: 10000000,
      researchContact: "虚构研发", researchCostCents: 100000, researchPersonDaysHundredths: 500 });
    await uploadAttachment(f.db, config, creator, { targetType: "QUOTE_VERSION", targetId: quote.id }, { originalname: "虚构报价.pdf", buffer: bytes });
    return quote;
  };
  const sent = [], logs = [];
  const start = (options = {}) => {
    const worker = startApprovalMailDispatcher({ db: f.db, mail, intervalMs: 1000000,
      transport: { async sendMail(message) { sent.push(message); return { accepted: [message.to] }; } },
      logger: { error(message) { logs.push(message); } }, ...options });
    if (worker) cleanup.push(() => worker.stop());
    return worker;
  };
  return { ...f, config, mail, api, customer, project, bytes, newQuote, sent, logs, start };
}

const submit = (f, id, actor = f.salesA) => f.api.request(actor, `/api/quote-versions/${id}/submit`, "POST", { requirementSource: "QUOTE_DOCUMENT" });
const approve = (f, id, actor) => f.api.request(actor, `/api/quote-versions/${id}/decision`, "POST", { decision: "APPROVED" });

test("邮件配置默认关闭，启用时校验主机、TLS、邮箱和系统地址，错误不包含凭据", () => {
  assert.deepEqual(loadMailConfig({ HH_MAIL_PASSWORD: randomUUID() }), { enabled: false });
  const env = mailEnv();
  assert.equal(loadMailConfig(env).secure, true);
  assert.equal(loadMailConfig(env).publicBaseUrl, env.HH_PUBLIC_BASE_URL);
  for (const change of [
    { HH_MAIL_ENABLED: "yes" }, { HH_MAIL_HOST: "smtp.example.invalid/path" }, { HH_MAIL_PORT: "x" },
    { HH_MAIL_SECURE: "false" }, { HH_MAIL_PASSWORD: "" }, { HH_MAIL_USER: "invalid" },
    { HH_MAIL_FROM: "a@example.invalid\nBcc:b@example.invalid" }, { HH_PUBLIC_BASE_URL: "javascript:alert(1)" },
    { HH_PUBLIC_BASE_URL: "https://user:secret@example.invalid" }
  ]) assert.throws(() => loadMailConfig({ ...env, ...change }), error => !error.message.includes(env.HH_MAIL_PASSWORD));
  assert.equal(safeMailErrorCode(new Error(env.HH_MAIL_PASSWORD)), "MAIL_DELIVERY_FAILED");
});

test("报价逐级通知对应审批人，最终结果发实际送审人，重复或无权请求不重复排队", async t => {
  const f = await fixture(t), quote = await f.newQuote();
  assert.notEqual((await submit(f, quote.id, f.salesB)).status, 200);
  assert.equal(mailStatus(f.db).recent.length, 0);
  assert.equal((await submit(f, quote.id)).status, 200);
  assert.equal((await submit(f, quote.id)).status, 409);
  const worker = f.start();
  await worker.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].to, "recipient-4@example.invalid");
  for (const [actor, recipient] of [[f.manager, 6], [f.generalManager, 7], [f.vp, 1]]) {
    assert.equal((await approve(f, quote.id, actor)).status, 200);
    await worker.run();
    assert.equal(f.sent.at(-1).to, `recipient-${recipient}@example.invalid`);
  }
  assert.equal(f.sent.length, 4);
  assert.match(f.sent.at(-1).text, /审核通过/);
  assert.ok(f.sent.at(-1).text.includes(f.salesA.displayName));
  assert.ok(f.sent.at(-1).text.includes(f.mail.publicBaseUrl));
  assert.ok(f.sent.every(message => !message.attachments));
  assert.equal(mailStatus(f.db).counts.SENT, 4);
  const status = await f.api.request(f.admin, "/api/admin/mail-status");
  assert.equal(status.status, 200);
  assert.equal(JSON.stringify(status.body).includes(f.mail.password), false);
  assert.equal((await f.api.request(f.salesA, "/api/admin/mail-status")).status, 403);
});

test("报价退回通知实际送审人并包含原因，已处理的待审批邮件跳过", async t => {
  const f = await fixture(t), quote = await f.newQuote();
  assert.equal((await submit(f, quote.id)).status, 200);
  const result = await f.api.request(f.manager, `/api/quote-versions/${quote.id}/decision`, "POST", { decision: "REJECTED", comment: "请补充需求说明" });
  assert.equal(result.status, 200);
  const worker = f.start(); await worker.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].to, "recipient-1@example.invalid");
  assert.match(f.sent[0].text, /已退回[\s\S]*请补充需求说明/);
  assert.equal(mailStatus(f.db).counts.SKIPPED, 1);
});

test("旧报价以真实送审审计记录补充通知对象，不以创建人替代送审人", async t => {
  const f = await fixture(t), quote = await f.newQuote(f.admin);
  assert.equal((await submit(f, quote.id)).status, 200);
  f.db.prepare("UPDATE quote_versions SET submitted_by = NULL WHERE id = ?").run(quote.id);
  for (const actor of [f.manager, f.generalManager, f.vp]) assert.equal((await approve(f, quote.id, actor)).status, 200);
  const worker = f.start(); await worker.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].to, "recipient-1@example.invalid");
  assert.ok(f.sent[0].text.includes(f.salesA.displayName));
});

test("合同复用逐级通知，审批通过后通知当次合同送审人", async t => {
  const f = await fixture(t), quote = await f.newQuote();
  assert.equal((await submit(f, quote.id)).status, 200);
  for (const actor of [f.manager, f.generalManager, f.vp]) assert.equal((await approve(f, quote.id, actor)).status, 200);
  const contract = await uploadContractVersion(f.db, f.config, f.salesA, { customerId: f.customer.id, projectId: f.project.id }, { originalname: "虚构合同.pdf", buffer: f.bytes });
  assert.equal((await f.api.request(f.salesA, `/api/uploaded-contracts/${contract.id}/submit`, "POST", { quoteVersionId: quote.id })).status, 200);
  const worker = f.start(); await worker.run();
  for (const actor of [f.manager, f.generalManager, f.vp]) {
    assert.equal((await f.api.request(actor, `/api/uploaded-contracts/${contract.id}/decision`, "POST", { decision: "APPROVED" })).status, 200);
    await worker.run();
  }
  const contracts = f.sent.filter(item => item.subject.includes("合同"));
  assert.equal(contracts.length, 4);
  assert.deepEqual(contracts.map(item => item.to), [4,6,7,1].map(index => `recipient-${index}@example.invalid`));
});

test("调研通知当前研发负责人，结论通知当次送评人", async t => {
  const f = await fixture(t);
  const word = fs.readFileSync(new URL("../server/templates/quote-template-v1.docx", import.meta.url));
  const record = await createSurveyRecord(f.db, f.config, f.salesA, { customerId: f.customer.id, projectId: f.project.id, surveyedOn: "2026-12-07", conclusion: "虚构调研结论" }, [{ originalname: "调研.docx", buffer: word }]);
  const full = getSurveyRecord(f.db, f.salesA, record.id);
  const result = await f.api.request(f.salesA, `/api/survey-records/${record.id}/reviews`, "POST", {
    requestedScope: "虚构范围", expectedRevision: full.revision, attachmentVersionIds: full.attachments.items.map(item => item.currentVersionId) });
  assert.equal(result.status, 201);
  const worker = f.start(); await worker.run();
  assert.equal(f.sent[0].to, "recipient-4@example.invalid");
  assert.equal((await f.api.request(f.managerOther, `/api/survey-feasibility/${result.body.id}/decision`, "POST", { result: "FEASIBLE", reason: "无权请求" })).status, 404);
  assert.equal((await f.api.request(f.manager, `/api/survey-feasibility/${result.body.id}/decision`, "POST", { result: "NOT_FEASIBLE", reason: "需要补充条件" })).status, 200);
  await worker.run();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].to, "recipient-1@example.invalid");
  assert.match(f.sent[1].text, /不可行[\s\S]*需要补充条件/);
});

test("客户交接后改通知当前审批人，失权送审人不收到客户结果邮件", async t => {
  const f = await fixture(t), quote = await f.newQuote();
  assert.equal((await submit(f, quote.id)).status, 200);
  transferCustomer(f.db, f.admin, f.customer.id, { newOwnerId: f.salesOther.id, reason: "测试交接" });
  const worker = f.start(); await worker.run();
  assert.deepEqual(f.sent.map(item => item.to), ["recipient-5@example.invalid"]);
  assert.equal((await approve(f, quote.id, f.managerOther)).status, 200);
  assert.equal((await approve(f, quote.id, f.generalManager)).status, 200);
  assert.equal((await approve(f, quote.id, f.vp)).status, 200);
  await worker.run();
  assert.equal(f.sent.some(item => item.to === "recipient-1@example.invalid"), false);
  assert.equal(mailStatus(f.db).recent.find(item => item.purpose === "RESULT").status, "SKIPPED");
});

test("投递故障不改变审批，退避后读取最新邮箱重试，错误日志不输出 SMTP 响应或凭据", async t => {
  const f = await fixture(t), quote = await f.newQuote();
  assert.equal((await submit(f, quote.id)).status, 200);
  let offset = 0, calls = 0;
  const worker = f.start({ clock: () => Date.now() + offset, transport: { async sendMail(message) {
    if (++calls === 1) throw Object.assign(new Error(f.mail.password), { code: "ETIMEDOUT" });
    f.sent.push(message); return { accepted: [message.to] };
  } } });
  await worker.run();
  assert.equal(mailStatus(f.db).counts.FAILED, 1);
  assert.equal(f.db.prepare("SELECT status FROM quote_versions WHERE id = ?").get(quote.id).status, "PENDING_MANAGER");
  assert.equal(f.logs.join("\n").includes(f.mail.password), false);
  await worker.run(); assert.equal(calls, 1);
  f.db.prepare("UPDATE users SET email = ? WHERE id = ?").run("changed@example.invalid", f.manager.id);
  offset = 61000; await worker.run();
  assert.equal(f.sent[0].to, "changed@example.invalid");
  assert.equal(mailStatus(f.db).counts.SENT, 1);
});

test("缺少收件邮箱可查询失败原因并由管理员重试，普通成员无权重试", async t => {
  const f = await fixture(t), quote = await f.newQuote();
  f.db.prepare("UPDATE users SET email = NULL WHERE id = ?").run(f.manager.id);
  assert.equal((await submit(f, quote.id)).status, 200);
  const worker = f.start(); await worker.run();
  const job = mailStatus(f.db).recent[0];
  assert.equal(job.errorCode, "RECIPIENT_EMAIL_MISSING");
  assert.equal((await f.api.request(f.salesA, "/api/admin/mail-status/retry", "POST", { id: job.id })).status, 403);
  f.db.prepare("UPDATE users SET email = ? WHERE id = ?").run("restored@example.invalid", f.manager.id);
  assert.equal((await f.api.request(f.admin, "/api/admin/mail-status/retry", "POST", { id: job.id })).status, 200);
  await worker.run(); assert.equal(f.sent[0].to, "restored@example.invalid");
  assert.equal(retryFailedMail(f.db), 0);
});

test("关闭通知时审批仍正常且不补发历史事件；审批事务回滚不会留下邮件任务", async t => {
  const f = await fixture(t, false), quote = await f.newQuote();
  assert.equal((await submit(f, quote.id)).status, 200);
  assert.equal(mailStatus(f.db).recent.length, 0);
  assert.equal(f.start(), null);
  const enabled = loadMailConfig(mailEnv());
  assert.throws(() => withApprovalMail(f.db, enabled, { kind: "QUOTE", action: "SUBMITTED", id: quote.id }, () => {
    f.db.prepare("UPDATE customers SET short_name = 'changed' WHERE id = ?").run(f.customer.id);
    throw new Error("rollback");
  }), /rollback/);
  assert.notEqual(f.db.prepare("SELECT short_name FROM customers WHERE id = ?").get(f.customer.id).short_name, "changed");
  assert.equal(mailStatus(f.db).recent.length, 0);
});

test("关停等待在途邮件保存状态后才关闭数据库", async () => {
  const events = [];
  let finishMail;
  const done = new Promise(resolve => { finishMail = resolve; });
  shutdownApplication({ mailDispatcher: { stop() { events.push("mail.stop"); return done; } },
    server: { close(callback) { events.push("server.close"); callback(); } }, db: { close() { events.push("db.close"); } }, exit() { events.push("exit"); } });
  assert.deepEqual(events, ["mail.stop", "server.close"]);
  finishMail(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["mail.stop", "server.close", "db.close", "exit"]);
});

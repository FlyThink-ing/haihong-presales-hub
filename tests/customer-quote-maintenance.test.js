import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Document, Packer, Paragraph } from "docx";
import { createDatabase } from "../server/database.js";
import { getCustomer } from "../server/customer-service.js";
import { uploadAttachment } from "../server/attachment-service.js";
import { storeFile } from "../server/file-service.js";
import { recordPendingQuoteHandoffs } from "../server/quote-handoff-service.js";
import { createContact, createFollowup } from "../server/customer-activity-service.js";
import { createCustomerDictionaryOption } from "../server/customer-dictionary-service.js";
import { createQuote, decideQuote, listPendingQuotes } from "../server/quote-service.js";
import { sha256 } from "../server/security.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";

test("新增与编辑客户保存多选行业、自填行业和客户群体，行业筛选按单项提供", async () => {
  const f = setupBase();
  createCustomerDictionaryOption(f.db, f.admin, { kind: "SOURCE", value: "虚构来源" });
  createCustomerDictionaryOption(f.db, f.admin, { kind: "TYPE", value: "虚构类型" });
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA], { launchProfile: "CORE" });
  try {
    const response = await api.request(f.salesA, "/api/customers", "POST", {
      fullName: "虚构多行业客户", registeredOn: "2026-11-24", status: "初期接洽", source: "虚构来源",
      customerType: "虚构类型", industries: ["乘用车整车厂", "自填行业", "乘用车整车厂"], customerGroup: "虚构客户群体",
      province: "河南省", city: "鹤壁市", district: "示例区", address: "虚构详细地址", longitude: "114", latitude: "35",
      needSummary: "虚构需求", summary: "虚构总结", notes: "虚构备注"
    });
    assert.equal(response.status, 201);
    assert.deepEqual(response.body.industries, ["乘用车整车厂", "自填行业"]);
    assert.equal(response.body.customerGroup, "虚构客户群体");
    assert.equal(response.body.longitude, 114);
    const id = response.body.id;
    const updated = await api.request(f.salesA, `/api/customers/${id}`, "PATCH", { industries: ["商用车整车厂", "保留自填项"], customerGroup: "调整后的群体" });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.industries, ["商用车整车厂", "保留自填项"]);
    assert.equal(updated.body.summary, "虚构总结");
    assert.equal(updated.body.address, "虚构详细地址");
    assert.equal(updated.body.district, "示例区");
    assert.equal(updated.body.notes, "虚构备注");
    assert.equal(updated.body.longitude, 114);
    assert.equal(updated.body.latitude, 35);
    const directory = await api.request(f.admin, "/api/customers?industry=" + encodeURIComponent("保留自填项"));
    assert.deepEqual(directory.body.items.map(item => item.id), [id]);
    assert.ok(directory.body.filterOptions.industries.includes("商用车整车厂"));
    assert.ok(!directory.body.filterOptions.industries.includes("商用车整车厂、保留自填项"));
    assert.equal((await api.request(f.salesA, `/api/customers/${id}`, "PATCH", { industries: "错误输入" })).status, 400);
  } finally { await api.close(); f.db.close(); }
});

test("软删除阻止原件、审批快照和导出文件访问，磁盘原件及审批留痕保留", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-deletion-"));
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.manager], { storagePath, launchProfile: "FULL" });
  t.after(async () => { await api.close(); f.db.close(); fs.rmSync(storagePath, { recursive: true, force: true }); });
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "删除文件权限");
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id, "DELETE-FILES"));
  const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("虚构留存原件")] }] }));
  const upload = (targetType, targetId) => uploadAttachment(f.db, { storagePath }, f.salesA, { targetType, targetId }, {
    originalname: "虚构原件.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: bytes
  });
  const customerAttachment = await upload("CUSTOMER", customer.id);
  const quoteAttachment = await upload("QUOTE_VERSION", quote.id);
  submitDemoQuote(f.db, f.salesA, quote.id, {}, { storagePath });
  const snapshotId = f.db.prepare("SELECT id FROM business_attachment_snapshots WHERE snapshot_owner_id = ?").get(quote.id).id;
  const exported = storeFile(f.db, { storagePath }, f.salesA, {
    entityType: "QUOTE_VERSION", entityId: quote.id, category: "APPROVED_QUOTE_DOCX", originalName: "虚构导出.docx", buffer: bytes
  });
  const originalRows = f.db.prepare("SELECT * FROM stored_files ORDER BY id").all();
  const originalSnapshots = f.db.prepare("SELECT * FROM business_attachment_snapshots ORDER BY id").all();
  assert.equal((await api.request(f.admin, `/api/attachments/${customerAttachment.id}/download`)).status, 200);
  assert.equal((await api.request(f.admin, `/api/quotes/${quote.quoteId}`, "DELETE")).status, 204);
  recordPendingQuoteHandoffs(f.db, f.admin, [customer.id], null, { reason: "虚构人员调整", changeType: "MANAGER_CHANGED" });
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM quote_manager_handoffs").get().count, 0);
  for (const actor of [f.admin, f.salesA, f.manager]) {
    for (const url of [`/api/attachments/${quoteAttachment.id}/download`, `/api/attachment-snapshots/${snapshotId}/preview`, `/api/files/${exported.id}/download`]) {
      assert.equal((await api.request(actor, url)).status, 404, `${actor.role} ${url}`);
    }
  }
  assert.equal((await api.request(f.admin, `/api/attachments/${customerAttachment.id}/download`)).status, 200);
  assert.equal((await api.request(f.admin, `/api/customers/${customer.id}`, "DELETE")).status, 204);
  assert.equal((await api.request(f.admin, `/api/attachments/${customerAttachment.id}/preview`)).status, 404);
  assert.deepEqual(f.db.prepare("SELECT * FROM stored_files ORDER BY id").all(), originalRows);
  for (const row of originalRows) assert.equal(sha256(fs.readFileSync(path.join(storagePath, row.storage_key))), row.sha256);
  assert.deepEqual(f.db.prepare("SELECT * FROM business_attachment_snapshots ORDER BY id").all(), originalSnapshots);
});

test("旧库重复升级保留客户原值、历史报价和密码摘要", async () => {
  const f = setupBase();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-maintenance-migration-"));
  const filename = path.join(root, "legacy.db");
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "旧库保留");
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id, "LEGACY"));
  f.db.prepare("UPDATE customers SET industry = '历史原行业', industries_json = NULL WHERE id = ?").run(customer.id);
  for (const [table, column] of [["customers", "industries_json"], ["customers", "customer_group"], ["customers", "deleted_at"], ["customers", "deleted_by"], ["quotes", "deleted_at"], ["quotes", "deleted_by"]]) {
    f.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  const userHashes = f.db.prepare("SELECT id, password_hash FROM users ORDER BY id").all();
  const priorQuote = f.db.prepare("SELECT * FROM quote_versions WHERE id = ?").get(quote.id);
  await f.db.backup(filename);
  f.db.close();
  try {
    for (let i = 0; i < 2; i++) {
      const migrated = createDatabase(filename);
      try {
        assert.deepEqual(getCustomer(migrated, f.admin, customer.id).industries, ["历史原行业"]);
        assert.equal(getCustomer(migrated, f.admin, customer.id).customerGroup, null);
        assert.deepEqual(migrated.prepare("SELECT * FROM quote_versions WHERE id = ?").get(quote.id), priorQuote);
        assert.deepEqual(migrated.prepare("SELECT id, password_hash FROM users ORDER BY id").all(), userHashes);
        assert.deepEqual(migrated.pragma("foreign_key_check"), []);
      } finally { migrated.close(); }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("研发信息必填，金额按分保存，校验失败不创建报价", async () => {
  const f = setupBase();
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "研发信息");
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA], { launchProfile: "CORE" });
  try {
    const input = { customerId: customer.id, projectId: project.id, amountCents: 100000, researchContact: "虚构研发人员", researchCostCents: 123456, researchPersonDaysHundredths: 1250 };
    for (const [change, code] of [
      [{ researchContact: "" }, "QUOTE_RESEARCH_CONTACT_REQUIRED"],
      [{ researchCostCents: null }, "QUOTE_RESEARCH_COST_REQUIRED"],
      [{ researchCostCents: -1 }, "QUOTE_RESEARCH_COST_INVALID"],
      [{ researchCostCents: 0.5 }, "QUOTE_RESEARCH_COST_INVALID"],
      [{ researchPersonDaysHundredths: undefined }, "QUOTE_RESEARCH_PERSON_DAYS_REQUIRED"],
      [{ researchPersonDaysHundredths: null }, "QUOTE_RESEARCH_PERSON_DAYS_REQUIRED"],
      [{ researchPersonDaysHundredths: "" }, "QUOTE_RESEARCH_PERSON_DAYS_REQUIRED"],
      [{ researchPersonDaysHundredths: -1 }, "QUOTE_RESEARCH_PERSON_DAYS_INVALID"],
      [{ researchPersonDaysHundredths: 0.5 }, "QUOTE_RESEARCH_PERSON_DAYS_INVALID"],
      [{ researchPersonDaysHundredths: "abc" }, "QUOTE_RESEARCH_PERSON_DAYS_INVALID"]
    ]) {
      const failed = await api.request(f.salesA, "/api/uploaded-quotes", "POST", { ...input, ...change });
      assert.equal(failed.status, 400);
      assert.equal(failed.body.error.code, code);
    }
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM quotes").get().count, 0);
    const created = await api.request(f.salesA, "/api/uploaded-quotes", "POST", input);
    assert.equal(created.status, 201);
    assert.equal(created.body.metadata.researchContact, input.researchContact);
    assert.equal(created.body.metadata.researchCostCents, 123456);
    assert.equal(created.body.metadata.researchPersonDaysHundredths, 1250);
    const clearedDays = await api.request(f.salesA, `/api/uploaded-quotes/${created.body.id}`, "PATCH", { amountCents: input.amountCents, expectedDraftEtag: 0, researchPersonDaysHundredths: null });
    assert.equal(clearedDays.status, 400);
    assert.equal(clearedDays.body.error.code, "QUOTE_RESEARCH_PERSON_DAYS_REQUIRED");
    const updated = await api.request(f.salesA, `/api/uploaded-quotes/${created.body.id}`, "PATCH", { amountCents: input.amountCents, expectedDraftEtag: 0, researchContact: "另一研发人员", researchCostCents: 0, researchPersonDaysHundredths: 0 });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.metadata.researchCostCents, 0);
    assert.equal(updated.body.metadata.researchPersonDaysHundredths, 0);
    assert.equal(updated.body.draftEtag, 1);
    assert.equal((await api.request(f.salesA, `/api/uploaded-quotes/${created.body.id}`, "PATCH", { amountCents: input.amountCents, expectedDraftEtag: 0, researchContact: "覆盖", researchCostCents: 200 })).status, 409);
  } finally { await api.close(); f.db.close(); }
});

test("重置密码保留审批和备注，管理员删除单据移除访问并保留原记录", async () => {
  const f = setupBase();
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "删除留痕");
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id, "DELETE"));
  createContact(f.db, f.salesA, customer.id, { name: "虚构联系人" });
  createFollowup(f.db, f.salesA, customer.id, { method: "ONSITE", occurredAt: "2026-11-24", content: "虚构拜访", nextAction: "虚构行动" });
  const api = await startTestApi(f.db, f.admin, [f.admin, f.salesA, f.manager, f.generalManager, f.vp], { launchProfile: "CORE" });
  try {
    submitDemoQuote(f.db, f.salesA, quote.id);
    decideQuote(f.db, f.manager, quote.id, { decision: "APPROVED", comment: "研发审核备注" });
    decideQuote(f.db, f.generalManager, quote.id, { decision: "APPROVED", comment: "综合审核备注" });
    decideQuote(f.db, f.vp, quote.id, { decision: "APPROVED", comment: "终审备注" });
    const approvalData = () => JSON.stringify([
      f.db.prepare("SELECT * FROM quote_approvals ORDER BY rowid").all(),
      f.db.prepare("SELECT * FROM quote_approval_snapshots ORDER BY rowid").all()
    ]);
    const before = approvalData();
    const temporaryPassword = randomBytes(20).toString("base64url") + "Aa9!";
    assert.equal((await api.request(f.admin, `/api/users/${f.manager.id}/reset-password`, "POST", { newPassword: temporaryPassword })).status, 200);
    assert.equal((await api.request(f.manager, "/api/auth/session")).status, 401);
    assert.equal(approvalData(), before);
    const view = await api.request(f.admin, `/api/quote-versions/${quote.id}`);
    assert.deepEqual(view.body.approvals.map(item => item.comment), ["研发审核备注", "综合审核备注", "终审备注"]);
    for (const actor of [f.salesA, f.generalManager, f.vp]) {
      assert.equal((await api.request(actor, `/api/quotes/${quote.quoteId}`, "DELETE")).status, 403);
      assert.equal((await api.request(actor, `/api/customers/${customer.id}`, "DELETE")).status, 403);
    }
    assert.equal((await api.request(f.admin, `/api/quotes/${quote.quoteId}`, "DELETE")).status, 204);
    assert.equal((await api.request(f.admin, `/api/quotes/${quote.quoteId}`, "DELETE")).status, 204);
    assert.equal((await api.request(f.admin, `/api/quote-versions/${quote.id}`)).status, 404);
    assert.equal(approvalData(), before);
    assert.deepEqual((await api.request(f.admin, "/api/quotes")).body.items, []);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM audit_logs WHERE action = 'QUOTE_DELETED'").get().count, 1);
    const pending = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id, "PARENT-DELETE"));
    submitDemoQuote(f.db, f.salesA, pending.id);
    assert.equal((await api.request(f.admin, `/api/customers/${customer.id}`, "DELETE")).status, 204);
    assert.equal((await api.request(f.admin, `/api/customers/${customer.id}`, "DELETE")).status, 204);
    assert.equal((await api.request(f.admin, `/api/customers/${customer.id}/core-workspace`)).status, 404);
    assert.equal((await api.request(f.salesA, `/api/quote-versions/${pending.id}`)).status, 404);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM contacts").get().count, 1);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM followups").get().count, 1);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM quote_versions").get().count, 2);
    assert.deepEqual(listPendingQuotes(f.db, f.manager), []);
    assert.deepEqual((await api.request(f.admin, "/api/customers")).body.items, []);
    assert.deepEqual((await api.request(f.admin, "/api/quotes")).body.items, []);
    assert.equal(approvalData(), before);
    assert.deepEqual(f.db.pragma("foreign_key_check"), []);
  } finally { await api.close(); f.db.close(); }
});

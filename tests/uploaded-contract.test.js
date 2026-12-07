import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { Document, Packer, Paragraph } from "docx";
import { createBackup, verifyBackupBatch } from "../server/backup-service.js";
import { transferCustomer } from "../server/customer-service.js";
import { createQuote, decideQuote } from "../server/quote-service.js";
import { uploadContractVersion } from "../server/uploaded-contract-service.js";
import { submitDemoQuote } from "../scripts/demo-survey-review.js";
import { quotePdfFixture } from "./pdf-fixtures.js";
import { addCustomerAndProject, sampleQuoteInput, setupBase, startTestApi } from "./test-utils.js";

function contractForm({ customerId, projectId, content, name = "虚构合同.pdf", type = "application/pdf", note = "" }) {
  const form = new FormData();
  if (customerId) form.set("customerId", customerId);
  if (projectId) form.set("projectId", projectId);
  if (note) form.set("note", note);
  form.set("file", new Blob([content], { type }), name);
  return form;
}

test("上传合同按报价三级审批，退回新版本保留原文件与意见", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-uploaded-contract-"));
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "合同审批");
  const actors = [f.admin, f.manager, f.managerOther, f.generalManager, f.vp, f.salesA, f.salesB];
  const api = await startTestApi(f.db, f.admin, actors, { storagePath, launchProfile: "CORE" });
  t.after(async () => { await api.close(); f.db.close(); fs.rmSync(storagePath, { recursive: true, force: true }); });
  const pdfOne = quotePdfFixture(["虚构合同第一版"]);
  const pdfTwo = quotePdfFixture(["虚构合同第二版"]);
  assert.equal((await api.request(f.salesA, "/vendor/pdfjs/pdf.mjs")).status, 200);
  assert.equal((await api.request(f.salesA, "/vendor/pdfjs/pdf.worker.mjs")).status, 200);

  const forbidden = await api.request(f.salesB, "/api/uploaded-contracts", "POST", contractForm({ customerId: customer.id, projectId: project.id, content: pdfOne }));
  assert.equal(forbidden.status, 403);
  const upload = await api.request(f.salesA, "/api/uploaded-contracts", "POST", contractForm({ customerId: customer.id, projectId: project.id, content: pdfOne, note: "虚构说明" }));
  assert.equal(upload.status, 201);
  const first = upload.body;
  assert.equal(first.status, "DRAFT");
  assert.equal(first.versionLabel, "V1.0");
  assert.equal(first.customer.id, customer.id);
  assert.equal(first.note, "虚构说明");
  assert.equal(Object.hasOwn(first.file, "storageKey"), false);
  const workspace = await api.request(f.salesA, `/api/customers/${customer.id}/core-workspace`);
  assert.equal(workspace.body.uploadedContracts[0].id, first.id);
  assert.deepEqual((await api.request(f.salesA, `/api/uploaded-contracts/${first.id}/preview`)).body, pdfOne);
  assert.equal((await api.request(f.salesB, `/api/uploaded-contracts/${first.id}/preview`)).status, 404);
  assert.equal((await api.request(f.vp, "/api/uploaded-contracts")).body.items.length, 1);
  assert.equal((await api.request(f.salesB, "/api/uploaded-contracts")).body.items.length, 0);

  const submitRoute = `/api/uploaded-contracts/${first.id}/submit`;
  assert.equal((await api.request(f.salesA, submitRoute, "POST", {})).body.error.code, "CONTRACT_APPROVED_QUOTE_REQUIRED");
  const quote = createQuote(f.db, f.salesA, sampleQuoteInput(customer.id, project.id));
  const quoteVersionId = quote.id;
  submitDemoQuote(f.db, f.salesA, quote.id);
  assert.equal((await api.request(f.salesA, submitRoute, "POST", { quoteVersionId })).body.error.code, "CONTRACT_APPROVED_QUOTE_INVALID");
  for (const reviewer of [f.manager, f.generalManager, f.vp]) decideQuote(f.db, reviewer, quote.id, { decision: "APPROVED" });
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${first.id}/approved-quotes`)).body.items[0].versionId, quoteVersionId);
  const submitted = await api.request(f.salesA, submitRoute, "POST", { quoteVersionId });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.currentApprovalStage, "MANAGER");
  assert.equal(submitted.body.quoteReference.versionId, quoteVersionId);
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${first.id}/versions`, "POST", contractForm({ content: pdfTwo }))).status, 409);
  assert.equal((await api.request(f.generalManager, `/api/uploaded-contracts/${first.id}/decision`, "POST", { decision: "APPROVED" })).status, 403);
  assert.equal((await api.request(f.manager, `/api/uploaded-contracts/${first.id}/decision`, "POST", { decision: "REJECTED", comment: "" })).status, 400);
  const rejected = await api.request(f.manager, `/api/uploaded-contracts/${first.id}/decision`, "POST", { decision: "REJECTED", comment: "虚构退回原因" });
  assert.equal(rejected.body.status, "RETURNED");
  assert.equal(rejected.body.approvals[0].comment, "虚构退回原因");

  const retry = await api.request(f.salesA, `/api/uploaded-contracts/${first.id}/versions`, "POST", contractForm({ content: pdfTwo, note: "虚构修改说明" }));
  assert.equal(retry.status, 201);
  const second = retry.body;
  assert.equal(second.versionLabel, "V2.0");
  assert.equal(second.history.find(item => item.id === first.id).approvals[0].comment, "虚构退回原因");
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${first.id}/versions`, "POST", contractForm({ content: pdfOne }))).status, 409);
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${first.id}`)).body.approvals[0].comment, "虚构退回原因");
  assert.deepEqual((await api.request(f.salesA, `/api/uploaded-contracts/${first.id}/download`)).body, pdfOne);
  assert.deepEqual((await api.request(f.salesA, `/api/uploaded-contracts/${second.id}/download`)).body, pdfTwo);
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${second.id}/submit`, "POST", { quoteVersionId })).status, 200);
  assert.equal((await api.request(f.managerOther, `/api/uploaded-contracts/${second.id}/decision`, "POST", { decision: "APPROVED" })).status, 403);
  assert.equal((await api.request(f.manager, `/api/uploaded-contracts/${second.id}/decision`, "POST", { decision: "APPROVED" })).body.currentApprovalStage, "GENERAL_MANAGER");
  assert.equal((await api.request(f.manager, `/api/uploaded-contracts/${second.id}/decision`, "POST", { decision: "APPROVED" })).status, 403);
  assert.equal((await api.request(f.generalManager, `/api/uploaded-contracts/${second.id}/decision`, "POST", { decision: "APPROVED" })).body.currentApprovalStage, "VP");
  const approved = await api.request(f.vp, `/api/uploaded-contracts/${second.id}/decision`, "POST", { decision: "APPROVED" });
  assert.equal(approved.body.status, "APPROVED");
  assert.deepEqual(approved.body.approvals.map(item => item.stage), ["MANAGER", "GENERAL_MANAGER", "VP"]);
  assert.equal(approved.body.history.length, 2);
  assert.equal((await api.request(f.vp, `/api/uploaded-contracts/${second.id}/decision`, "POST", { decision: "APPROVED" })).status, 409);
});

test("上传合同文件随数据库备份并校验缺失引用", async () => {
  const f = setupBase();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-uploaded-contract-backup-"));
  const databasePath = path.join(root, "runtime", "data", "test.db");
  const storagePath = path.join(root, "runtime", "storage");
  const backupPath = path.join(root, "backups");
  let diskDb;
  try {
    const { customer, project } = addCustomerAndProject(f.db, f.salesA, "合同备份");
    const pdf = quotePdfFixture(["虚构合同备份"]);
    const created = await uploadContractVersion(f.db, { storagePath }, f.salesA, { customerId: customer.id, projectId: project.id }, { originalname: "虚构合同.pdf", mimetype: "application/pdf", buffer: pdf });
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    await f.db.backup(databasePath);
    diskDb = new Database(databasePath);
    const result = await createBackup({ db: diskDb, databasePath, storagePath, backupPath, reason: "虚构合同备份测试" });
    const file = result.manifest.files.find(item => item.referenceTypes.includes("uploaded_contract_versions"));
    assert.ok(file);
    assert.equal(file.sha256, created.file.sha256);
    assert.equal((await verifyBackupBatch(result.batchPath)).validation.foreignKeyErrors, 0);
    const row = diskDb.prepare(`SELECT storage_key FROM uploaded_contract_versions WHERE id = ?`).get(created.id);
    fs.rmSync(path.join(storagePath, ...row.storage_key.split("/")));
    await assert.rejects(() => createBackup({ db: diskDb, databasePath, storagePath, backupPath, reason: "虚构文件缺失测试" }), error => error.code === "BACKUP_REFERENCED_FILE_MISSING");
  } finally {
    diskDb?.close();
    f.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("合同格式、文件摘要和客户转让权限在服务端生效", async t => {
  const f = setupBase();
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-uploaded-contract-"));
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "合同权限");
  const api = await startTestApi(f.db, f.admin, [f.admin, f.manager, f.salesA, f.salesB], { storagePath, launchProfile: "CORE" });
  t.after(async () => { await api.close(); f.db.close(); fs.rmSync(storagePath, { recursive: true, force: true }); });
  const invalid = await api.request(f.salesA, "/api/uploaded-contracts", "POST", contractForm({ customerId: customer.id, projectId: project.id, content: Buffer.from("not-pdf") }));
  assert.equal(invalid.status, 415);
  assert.equal(f.db.prepare(`SELECT COUNT(*) AS count FROM uploaded_contract_versions`).get().count, 0);
  const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("虚构合同正文")] }] }));
  const upload = await api.request(f.salesA, "/api/uploaded-contracts", "POST", contractForm({ customerId: customer.id, projectId: project.id, content: docx, name: "虚构合同.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
  assert.equal(upload.status, 201);
  const id = upload.body.id;
  const preview = await api.request(f.salesA, `/api/uploaded-contracts/${id}/preview`);
  assert.equal(preview.status, 200);
  assert.match(preview.body.toString(), /虚构合同正文/);
  transferCustomer(f.db, f.manager, customer.id, { newOwnerId: f.salesB.id, reason: "虚构负责人交接" });
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${id}`)).status, 404);
  assert.equal((await api.request(f.salesB, `/api/uploaded-contracts/${id}`)).status, 200);
  assert.equal((await api.request(f.salesA, `/api/uploaded-contracts/${id}/submit`, "POST", {})).status, 404);
  const row = f.db.prepare(`SELECT storage_key FROM uploaded_contract_versions WHERE id = ?`).get(id);
  fs.writeFileSync(path.join(storagePath, ...row.storage_key.split("/")), "虚构篡改");
  const changed = await api.request(f.salesB, `/api/uploaded-contracts/${id}/submit`, "POST", {});
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "UPLOADED_CONTRACT_FILE_CHANGED");
});

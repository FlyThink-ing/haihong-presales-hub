import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import { uploadAttachment } from "../server/attachment-service.js";
import { transferCustomer } from "../server/customer-service.js";
import { createDatabase } from "../server/database.js";
import { createSurveyRecord, listSurveyRecords } from "../server/survey-record-service.js";
import { quotePdfFixture } from "./pdf-fixtures.js";
import { addCustomerAndProject, setupBase, startTestApi } from "./test-utils.js";

const docx = text => Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph(text)] }] }));
const recordData = (customerId, projectId) => ({ customerId, ...(projectId ? { projectId } : {}), surveyedOn: "2026-11-29", conclusion: "确认首期范围", pendingItems: "待补接口清单" });

function storage(t) {
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-survey-record-"));
  t.after(() => fs.rmSync(storagePath, { recursive: true, force: true }));
  return { storagePath };
}

test("CORE 调研归档支持两个入口、筛选、附件历史和客户权限", async t => {
  const f = setupBase();
  t.after(() => f.db.close());
  const config = storage(t);
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "调研");
  const outside = addCustomerAndProject(f.db, f.salesOther, "调研范围外");
  const api = await startTestApi(f.db, f.admin, [f.salesA, f.salesB, f.manager, f.managerOther], { ...config, launchProfile: "CORE" });
  t.after(() => api.close());
  const firstBytes = await docx("虚构 Word 调研稿");
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("调研").addRow(["虚构 Excel 调研表"]);
  const excelBytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const pdfBytes = quotePdfFixture(["Survey attachment"]);
  const form = new FormData();
  for (const [key, value] of Object.entries(recordData(customer.id, project.id))) form.set(key, value);
  form.set("requestKey", "test-create-survey-once");
  form.append("files", new Blob([firstBytes]), "现场调研.docx");
  form.append("files", new Blob([excelBytes]), "现场清单.xlsx");
  form.append("files", new Blob([pdfBytes]), "现场资料.pdf");
  const response = await api.request(f.salesA, "/api/survey-records", "POST", form);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const item = response.body;
  assert.equal(item.title, "调研记录");
  assert.equal(item.project.id, project.id);
  assert.equal(item.attachmentCount, 3);
  assert.deepEqual(new Set(item.attachments.items.map(file => file.currentVersion.originalName)), new Set(["现场调研.docx", "现场清单.xlsx", "现场资料.pdf"]));
  const pdf = item.attachments.items.find(file => file.currentVersion.originalName.endsWith(".pdf"));
  assert.deepEqual((await api.request(f.salesA, `/api/attachments/${pdf.id}/preview`)).body, pdfBytes);
  assert.deepEqual((await api.request(f.salesA, `/api/attachments/${pdf.id}/download`)).body, pdfBytes);
  assert.equal((await api.request(f.managerOther, `/api/attachments/${pdf.id}/download`)).status, 404);
  assert.equal((await api.request(f.salesA, "/api/survey-records", "POST", form)).body.id, item.id);
  assert.equal((await api.request(f.salesA, "/api/survey-records?query=虚构客户调研&from=2026-11-29&to=2026-11-29")).body.items[0].id, item.id);
  assert.equal((await api.request(f.salesA, "/api/survey-records?from=2026-11-30")).body.items.length, 0);
  assert.equal((await api.request(f.salesA, "/api/survey-records?from=2026-11-30&to=2026-11-29")).status, 400);
  assert.equal((await api.request(f.salesA, `/api/customers/${customer.id}/core-workspace`)).body.surveyRecords[0].id, item.id);
  const detail = `/api/survey-records/${item.id}`;
  assert.equal((await api.request(f.manager, detail)).body.canEdit, false);
  assert.equal((await api.request(f.managerOther, detail)).status, 404);
  const edit = { ...recordData(customer.id), projectId: project.id, expectedRevision: item.revision };
  assert.equal((await api.request(f.manager, detail, "PATCH", edit)).status, 403);
  assert.equal((await api.request(f.salesA, detail, "PATCH", { ...edit, projectId: outside.project.id })).status, 400);
  const legacy = (await api.request(f.salesA, detail, "PATCH", { ...edit, title: "虚构历史调研主题" })).body;
  assert.equal(legacy.project.id, project.id);
  assert.equal((await api.request(f.salesA, detail, "PATCH", edit)).status, 409);
  const updated = await api.request(f.salesA, detail, "PATCH", { ...recordData(outside.customer.id), conclusion: "确认补充事项", expectedRevision: legacy.revision });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.customer.id, customer.id);
  assert.equal(updated.body.conclusion, "确认补充事项");
  assert.equal(updated.body.title, legacy.title);
  assert.equal(updated.body.project.id, project.id);

  const first = item.attachments.items.find(file => file.currentVersion.originalName.endsWith(".docx"));
  const replacement = new FormData();
  for (const [key, value] of Object.entries({ targetType: "SURVEY_RECORD", targetId: item.id, attachmentId: first.id, expectedCurrentVersionId: first.currentVersionId })) replacement.set(key, value);
  const secondBytes = await docx("虚构 Word 调研修订稿");
  replacement.set("file", new Blob([secondBytes]), "现场调研更新.docx");
  const replaced = await api.request(f.salesA, "/api/attachments/upload", "POST", replacement);
  assert.equal(replaced.status, 201);
  assert.equal(replaced.body.versions.length, 2);
  const download = `/api/attachments/${first.id}/download`;
  assert.deepEqual((await api.request(f.salesA, `${download}?versionId=${first.currentVersionId}`)).body, firstBytes);
  assert.deepEqual((await api.request(f.salesA, download)).body, secondBytes);
  assert.equal((await api.request(f.salesA, "/api/surveys")).body.error.code, "MODULE_DISABLED");
  transferCustomer(f.db, f.admin, customer.id, { newOwnerId: f.salesB.id, reason: "虚构转让" });
  assert.equal((await api.request(f.salesA, detail)).status, 404);
  assert.equal((await api.request(f.salesA, download)).status, 404);
  assert.equal((await api.request(f.salesB, detail)).body.canEdit, true);
  assert.deepEqual((await api.request(f.salesB, download)).body, secondBytes);
});

test("新调研附件校验或归档失败时，记录、版本和文件一起回滚", async t => {
  const f = setupBase();
  t.after(() => f.db.close());
  const config = storage(t);
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "调研回滚");
  const input = recordData(customer.id, project.id);
  const first = { originalname: "虚构.docx", buffer: await docx("虚构调研"), mimetype: "application/octet-stream" };
  await assert.rejects(createSurveyRecord(f.db, config, f.salesA, input, [first, { ...first, originalname: "虚构.pptx" }]), { code: "SURVEY_RECORD_ATTACHMENT_FORMAT_INVALID" });
  assert.equal(fs.readdirSync(config.storagePath).length, 0);
  f.db.exec(`CREATE TRIGGER reject_second_survey_attachment BEFORE INSERT ON business_attachments
    WHEN NEW.target_type = 'SURVEY_RECORD' AND EXISTS (SELECT 1 FROM business_attachments WHERE target_id = NEW.target_id)
    BEGIN SELECT raise(ABORT, 'test failure'); END`);
  await assert.rejects(createSurveyRecord(f.db, config, f.salesA, input, [first, first]), /test failure/);
  assert.deepEqual(listSurveyRecords(f.db, f.salesA), []);
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM stored_files").get().count, 0);
  assert.equal(fs.readdirSync(path.join(config.storagePath, "attachments")).length, 0);
});

test("旧附件表升级后保留文件版本和外键，并能保存新的调研附件", async t => {
  const f = setupBase();
  t.after(() => f.db.close());
  const config = storage(t);
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "调研升级");
  const file = { originalname: "虚构.docx", buffer: await docx("虚构历史附件"), mimetype: "application/octet-stream" };
  const old = await uploadAttachment(f.db, config, f.salesA, { targetType: "CUSTOMER", targetId: customer.id }, file);
  const filename = path.join(config.storagePath, "legacy.sqlite");
  await f.db.backup(filename);
  const previous = new Database(filename);
  try {
    const definition = previous.prepare("SELECT sql FROM sqlite_master WHERE name = 'business_attachments'").get().sql;
    previous.pragma("foreign_keys = OFF");
    previous.exec(`${definition.replace("business_attachments", "previous_attachments").replace(",'SURVEY_RECORD'", "")};
      INSERT INTO previous_attachments SELECT * FROM business_attachments;
      DROP TABLE business_attachments;
      ALTER TABLE previous_attachments RENAME TO business_attachments;
      DROP TABLE survey_records;`);
  } finally { previous.close(); }
  const migrated = createDatabase(filename);
  try {
    assert.deepEqual(migrated.pragma("foreign_key_check"), []);
    assert.equal(migrated.prepare("SELECT attachment_id FROM business_attachment_versions WHERE id = ?").get(old.currentVersionId).attachment_id, old.id);
    const created = await createSurveyRecord(migrated, config, f.salesA, recordData(customer.id, project.id), [file]);
    assert.equal(created.attachments.items.length, 1);
    assert.deepEqual(migrated.pragma("foreign_key_check"), []);
  } finally { migrated.close(); }
});

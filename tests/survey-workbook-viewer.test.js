import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import { createApp } from "../server/app.js";
import { uploadAttachment } from "../server/attachment-service.js";
import { resetUserPassword } from "../server/auth-service.js";
import { submitSurveyReview } from "../server/survey-feasibility-service.js";
import { createSurveyRecord } from "../server/survey-record-service.js";
import { quotePdfFixture } from "./pdf-fixtures.js";
import { addCustomerAndProject, completeResetLogin, setupBase } from "./test-utils.js";

test("Excel 原件签名只授权指定版本和本次会话，退出后拒绝取件", async t => {
  const f = setupBase();
  t.after(() => f.db.close());
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-survey-workbook-"));
  t.after(() => fs.rmSync(storagePath, { recursive: true, force: true }));
  const jwtSecret = randomBytes(32).toString("hex");
  const config = { storagePath, launchProfile: "CORE", sessionHours: 1, workbookViewer: { origin: "https://office.example.invalid", storageOrigin: "https://presales.example.invalid", jwtSecret } };
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "Excel 原件");
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("调研").addRow(["测试文件"]);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const record = await createSurveyRecord(f.db, config, f.salesA, { customerId: customer.id, projectId: project.id, surveyedOn: "2026-11-30", conclusion: "虚构附件" }, [{ originalname: "调研.xlsx", buffer }]);
  const temporary = randomBytes(18).toString("base64url") + "aA1!";
  resetUserPassword(f.db, f.admin, f.salesA.id, temporary);
  const { token } = completeResetLogin(f.db, f.salesA.username, temporary);
  const server = createApp({ db: f.db, config }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = `${base}/api/attachments/${record.attachments.items[0].id}/preview?viewer=workbook`;
  assert.equal((await fetch(route)).status, 401);
  const response = await fetch(route, { headers: { cookie: `hh_session=${token}` } });
  assert.equal(response.status, 200);
  const bootstrap = JSON.parse(Buffer.from((await response.text()).match(/data-config="([\w-]+)"/)[1], "base64url").toString());
  assert.equal(bootstrap.editorConfig.mode, "view");
  assert.equal(bootstrap.document.permissions.edit, false);
  assert.equal(bootstrap.document.permissions.download, false);
  const source = base + new URL(bootstrap.document.url).pathname;
  assert.equal((await fetch(source)).status, 404);
  const authorization = (url, operation, key = jwtSecret) => {
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ payload: { url }, operation })}`;
    return `Bearer ${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
  };
  assert.equal((await fetch(source, { headers: { Authorization: authorization(bootstrap.document.url, "callback") } })).status, 404);
  assert.equal((await fetch(source, { headers: { Authorization: authorization(`${bootstrap.document.url}x`, "download") } })).status, 404);
  assert.equal((await fetch(source, { headers: { Authorization: authorization(bootstrap.document.url, "download", randomBytes(32)) } })).status, 404);
  const headers = { Authorization: authorization(bootstrap.document.url, "download") };
  const download = await fetch(source, { headers });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), buffer);
  f.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(f.salesA.id);
  assert.equal((await fetch(source, { headers })).status, 404);
});

test("调研 Word 原件和 PDF 在当前附件与送评快照中均按权限查看和下载", async t => {
  const f = setupBase();
  t.after(() => f.db.close());
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-survey-documents-"));
  t.after(() => fs.rmSync(storagePath, { recursive: true, force: true }));
  const jwtSecret = randomBytes(32).toString("hex");
  const config = { storagePath, launchProfile: "CORE", sessionHours: 1, workbookViewer: { origin: "https://office.example.invalid", storageOrigin: "https://presales.example.invalid", jwtSecret } };
  const { customer, project } = addCustomerAndProject(f.db, f.salesA, "文件原件");
  const docx = text => Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph(text)] }] }));
  const originalWord = await docx("原始调研文件");
  const updatedWord = await docx("更新后的调研文件");
  const originalPdf = quotePdfFixture(["Original survey"]);
  const updatedPdf = quotePdfFixture(["Updated survey"]);
  const record = await createSurveyRecord(f.db, config, f.salesA, { customerId: customer.id, projectId: project.id, surveyedOn: "2026-11-30", conclusion: "虚构调研" }, [
    { originalname: "需求.docx", buffer: originalWord }, { originalname: "现场.pdf", buffer: originalPdf }
  ]);
  const review = submitSurveyReview(f.db, f.salesA, record.id, { requestedScope: "虚构范围", expectedRevision: record.revision,
    attachmentVersionIds: record.attachments.items.map(item => item.currentVersionId) });
  const word = record.attachments.items.find(item => item.currentVersion.originalName.endsWith(".docx"));
  const pdf = record.attachments.items.find(item => item.currentVersion.originalName.endsWith(".pdf"));
  for (const [item, name, buffer] of [[word, "需求更新.docx", updatedWord], [pdf, "现场更新.pdf", updatedPdf]]) {
    await uploadAttachment(f.db, config, f.salesA, { targetType: "SURVEY_RECORD", targetId: record.id, attachmentId: item.id,
      expectedCurrentVersionId: item.currentVersionId }, { originalname: name, buffer });
  }

  const cookies = {};
  for (const actor of [f.salesA, f.manager, f.salesOther]) {
    const temporary = randomBytes(18).toString("base64url") + "aA1!";
    resetUserPassword(f.db, f.admin, actor.id, temporary);
    cookies[actor.id] = `hh_session=${completeResetLogin(f.db, actor.username, temporary).token}`;
  }
  const server = createApp({ db: f.db, config }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const snapshotWord = review.attachments.find(item => item.originalName.endsWith(".docx"));
  const snapshotPdf = review.attachments.find(item => item.originalName.endsWith(".pdf"));
  const entries = [
    { root: `/api/attachments/${word.id}`, cookie: cookies[f.salesA.id], buffer: updatedWord, word: true },
    { root: `/api/attachment-snapshots/${snapshotWord.id}`, cookie: cookies[f.manager.id], buffer: originalWord, word: true },
    { root: `/api/attachments/${pdf.id}`, cookie: cookies[f.salesA.id], buffer: updatedPdf },
    { root: `/api/attachment-snapshots/${snapshotPdf.id}`, cookie: cookies[f.manager.id], buffer: originalPdf }
  ];
  for (const entry of entries) {
    const headers = { cookie: entry.cookie };
    const download = await fetch(`${base}${entry.root}/download`, { headers });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), entry.buffer);
    assert.equal((await fetch(`${base}${entry.root}/download`, { headers: { cookie: cookies[f.salesOther.id] } })).status, 404);
    const preview = await fetch(`${base}${entry.root}/preview${entry.word ? "?viewer=office" : ""}`, { headers });
    assert.equal(preview.status, 200);
    if (!entry.word) {
      assert.match(preview.headers.get("content-type"), /^application\/pdf/);
      assert.deepEqual(Buffer.from(await preview.arrayBuffer()), entry.buffer);
      continue;
    }
    const html = await preview.text();
    assert.doesNotMatch(html, /系统生成的在线内容预览/);
    const bootstrap = JSON.parse(Buffer.from(html.match(/data-config="([\w-]+)"/)[1], "base64url").toString());
    assert.equal(bootstrap.documentType, "word");
    assert.equal(bootstrap.document.fileType, "docx");
    assert.equal(bootstrap.editorConfig.mode, "view");
    assert.equal(bootstrap.document.permissions.edit, false);
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ payload: { url: bootstrap.document.url }, operation: "download" })}`;
    const signature = createHmac("sha256", jwtSecret).update(payload).digest("base64url");
    const source = `${base}${new URL(bootstrap.document.url).pathname}`;
    assert.equal((await fetch(source)).status, 404);
    const file = await fetch(source, { headers: { Authorization: `Bearer ${payload}.${signature}` } });
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), entry.buffer);
  }

  const noOffice = createApp({ db: f.db, config: { ...config, workbookViewer: null } }).listen(0, "127.0.0.1");
  await new Promise(resolve => noOffice.once("listening", resolve));
  t.after(() => new Promise(resolve => noOffice.close(resolve)));
  const noOfficeBase = `http://127.0.0.1:${noOffice.address().port}`;
  const unavailable = await fetch(`${noOfficeBase}/api/attachments/${word.id}/preview?viewer=office`, { headers: { cookie: cookies[f.salesA.id] } });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, "OFFICE_VIEWER_UNAVAILABLE");
});

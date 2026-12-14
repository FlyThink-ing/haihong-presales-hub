import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { quoteReturnUsageHelp } from "../web/usage-help.js";

const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
function load(names, values = {}) {
  const context = vm.createContext(values);
  for (const name of ["escapeHtml", ...names]) {
    const fn = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))?.[0];
    assert.ok(fn, name);
    vm.runInContext(fn, context);
  }
  return context;
}

test("预览下载使用实际附件版本，多文件统一列出，文件名和地址安全转义", () => {
  const context = load(["fileDownloadActions", "attachmentItemsFor", "quotePreviewOptions", "recordFilePreview", "recordPdfPreview", "quoteInlineAttachments"]);
  context.quote = { id: "q", attachments: { mode: "CURRENT", items: [
    { id: "a", targetType: "QUOTE_VERSION", targetId: "q", currentVersion: { id: "v 1", originalName: '报价<一>.pdf', mimeType: "application/pdf" } },
    { id: "b", targetType: "QUOTE_VERSION", targetId: "q", currentVersion: { id: "v2", originalName: "源文件.docx" } },
    { id: "other", targetType: "QUOTE_VERSION", targetId: "other", currentVersion: {} }
  ] } };
  const options = vm.runInContext("quotePreviewOptions(quote)", context);
  assert.equal(options.maximizable, true);
  assert.match(options.headerActions, /<details/);
  assert.match(options.headerActions, /\/api\/attachments\/a\/download\?versionId=v%201/);
  assert.match(options.headerActions, /报价&lt;一&gt;\.pdf/);
  assert.match(options.headerActions, /源文件\.docx/);
  assert.doesNotMatch(options.headerActions, /other/);
  const body = vm.runInContext('quoteInlineAttachments(quote.attachments, "q")', context);
  assert.match(body, /\/api\/attachments\/a\/preview\?versionId=v%201/);
  assert.match(body, /\/api\/attachments\/b\/preview\?versionId=v2/);
  context.quote.attachments = { mode: "SNAPSHOT", items: [{ id: "frozen", targetType: "QUOTE_VERSION", targetId: "q", originalName: "送审.pdf" }] };
  const snapshot = vm.runInContext("quotePreviewOptions(quote).headerActions", context);
  assert.match(snapshot, /\/api\/attachment-snapshots\/frozen\/download/);
  assert.doesNotMatch(snapshot, /<details|versionId=|\/api\/attachments\//);
  assert.equal(vm.runInContext("fileDownloadActions([])", context), "");
});

test("调研和通用附件预览的下载与放大相邻，历史版本和审批快照地址一致", () => {
  const dialogs = [];
  const context = load(["fileDownloadActions", "openSurveyPdf", "openSurveyOffice", "previewAttachment"], {
    state: { runtime: { surveyWorkbookSource: false } }, openDialog: (title, body, options) => dialogs.push({ title, body, options })
  });
  vm.runInContext('previewAttachment("a", "old", "application/pdf", "报价.pdf")', context);
  assert.match(dialogs[0].body, /\/api\/attachments\/a\/preview\?versionId=old/);
  assert.match(dialogs[0].options.headerActions, /\/api\/attachments\/a\/download\?versionId=old/);
  vm.runInContext('previewAttachment("frozen", "", "image/png", "现场图.png", true)', context);
  assert.match(dialogs[1].body, /\/api\/attachment-snapshots\/frozen\/preview/);
  assert.match(dialogs[1].options.headerActions, /\/api\/attachment-snapshots\/frozen\/download/);
  vm.runInContext('openSurveyOffice("a", "excel", "old")', context);
  assert.match(dialogs[2].options.headerActions, /\/api\/attachments\/a\/download\?versionId=old/);
  vm.runInContext('previewAttachment("word", "old", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "历史附件.docx")', context);
  assert.match(dialogs[3].body, /<iframe[^>]*\/api\/attachments\/word\/preview\?versionId=old/);
  assert.match(dialogs[3].options.headerActions, /\/api\/attachments\/word\/download\?versionId=old/);
  for (const { options } of dialogs) assert.equal(options.maximizable, true);
  const open = source.slice(source.indexOf("function openDialog("), source.indexOf("function closeDialog("));
  assert.match(open, /\$\{headerActions\}\$\{maximizeButton\}\$\{closeButton\}/);
});

test("报价查看、送审及审批共用预览工具栏，合同工具栏下载对应的版本原件", async () => {
  const quote = { id: "q", sourceKind: "UPLOADED", status: "APPROVED", submittedAt: "2026-12-14T00:00:00Z", project: { name: "原项目" }, displayProject: { name: "新项目" }, attachments: { mode: "SNAPSHOT", items: [{ id: "frozen", targetType: "QUOTE_VERSION", targetId: "q", originalName: "报价.pdf" }] } };
  let dialog;
  const context = load(["fileDownloadActions", "attachmentItemsFor", "quotePreviewOptions", "quoteProjectPanel", "openQuoteView"], {
    api: async route => route.endsWith("/document-review") ? { review: null } : quote,
    state: { user: { role: "ADMIN" } }, openDialog: (title, body, options) => { dialog = { body, options }; },
    quotePaperContent: () => "原件", quoteBindingPanel: () => "", quoteHandoffSection: () => "", quoteReturnUsageHelp, quoteApprovalTimeline: () => ""
  });
  await vm.runInContext('openQuoteView("q")', context);
  assert.match(dialog.body, /<strong>新项目<\/strong><small>送审时项目名称：原项目<\/small>/);
  assert.equal(dialog.options.maximizable, true);
  assert.match(dialog.options.headerActions, /\/api\/attachment-snapshots\/frozen\/download/);
  for (const name of ["openUploadedQuoteSubmitDialog", "openQuoteSubmitDialog", "openQuoteDecisionDialog"]) {
    const fn = source.match(new RegExp(`async function ${name}\\([\\s\\S]*?\\n\\}`))?.[0];
    assert.match(fn, /\.\.\.quotePreviewOptions\(quote\)/);
  }
  const contract = source.match(/async function openUploadedContractView\([\s\S]*?\n\}/)?.[0];
  assert.match(contract, /headerActions: fileDownloadActions\(\[\{ name: contract.file.originalName, url: `\/api\/uploaded-contracts\/\$\{encodeURIComponent\(contract.id\)\}\/download` \}\]\)/);
});

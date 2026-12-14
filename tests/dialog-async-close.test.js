import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const helpers = ["openDialog", "requestCloseDialog"].map(name => source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join("\n");

function dialogFixture() {
  const events = [];
  const button = { dataset: {}, disabled: false, textContent: "保存", addEventListener(_type, callback) { this.click = callback; } };
  const error = { textContent: "" };
  const context = vm.createContext({
    document: { querySelector: selector => selector === "#dialog-submit" ? button : selector === "#dialog-error" ? error : null },
    dialogRoot: { firstElementChild: null, innerHTML: "", querySelector: () => null }, escapeHtml: value => String(value), setTimeout() {},
    initializeInlinePdfViewers() {}, closeDialog() { events.push("close"); },
    showToast(message) { events.push(message); }, confirmInApp: async () => false
  });
  vm.runInContext(`let activeDraftAutosave = null; const dialogStack = [];\n${helpers}\nfunction setAutosave(value) { activeDraftAutosave = value; }`, context);
  return { context, button, events, error };
}

test("手工提交未结束时不关闭弹窗，提交失败后保留错误并恢复关闭能力", async () => {
  const f = dialogFixture();
  let rejectSave;
  const pending = new Promise((_resolve, reject) => { rejectSave = reject; });
  f.context.save = () => pending;
  vm.runInContext('openDialog("保存测试", "表单", {onSubmit:save})', f.context);
  const saving = f.button.click();
  await vm.runInContext("requestCloseDialog()", f.context);
  assert.equal(f.events.includes("close"), false);
  rejectSave(new Error("synthetic save failed"));
  await saving;
  assert.equal(f.error.textContent, "synthetic save failed");
  await vm.runInContext("requestCloseDialog()", f.context);
  assert.equal(f.events.filter(event => event === "close").length, 1);
});

test("表单校验禁用提交按钮时仍允许关闭，不把校验状态当作保存中", async () => {
  const f = dialogFixture();
  f.button.disabled = true;
  await vm.runInContext("requestCloseDialog()", f.context);
  assert.deepEqual(f.events, ["close"]);
});

test("等待自动保存期间切换了弹窗，旧的关闭请求不关闭新窗口", async () => {
  const f = dialogFixture();
  let finish;
  const saving = new Promise(resolve => { finish = resolve; });
  f.context.previous = { getState: () => ({ pending: true }), flush: () => saving };
  vm.runInContext("setAutosave(previous)", f.context);
  const closing = vm.runInContext("requestCloseDialog()", f.context);
  vm.runInContext("setAutosave(null)", f.context);
  finish();
  await closing;
  assert.equal(f.events.includes("close"), false);
});

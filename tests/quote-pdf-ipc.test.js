import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { parseQuotePdf } from "../server/quote-pdf-parser.js";
import { quotePdfFixture } from "./pdf-fixtures.js";

// Execute the worker with controlled PDF/IPC boundaries; retain its actual lifecycle code.
const workerUrl = new URL("../server/quote-pdf-worker.js", import.meta.url).href;
const workerBody = fs.readFileSync(new URL(workerUrl), "utf8")
  .replace(/^import .*;\r?\n/gm, "")
  .replaceAll("import.meta.url", "workerUrl");

function controlledWorker(layout) {
  const events = [];
  const messages = [];
  let sent;
  const sending = new Promise(resolve => { sent = resolve; });
  const process = {
    connected: true,
    once(event, listener) {
      assert.equal(event, "message");
      listener({ buffer: Buffer.from("synthetic PDF input") });
    },
    send(message, callback) {
      events.push("send");
      messages.push(message);
      sent(callback);
      return false; // The transport is backpressured; its write has not finished.
    },
    disconnect() {
      events.push("disconnect");
      process.connected = false;
    }
  };
  const context = vm.createContext({
    path, fileURLToPath, workerUrl, process,
    pdfjs: { getDocument: () => ({
      promise: Promise.resolve({ numPages: 1, getPage: async () => ({
        getTextContent: async () => ({ items: [] }), cleanup() {}
      }) }),
      destroy: async () => { events.push("destroy"); }
    }) },
    buildPdfLayout: () => layout
  });
  const completion = vm.runInContext(`(async () => {\n${workerBody}\n})()`, context);
  // Tests release the send callback explicitly; attach rejection handling immediately.
  completion.catch(() => {});
  return { sending, completion, events, messages, process };
}

test("大解析结果在发送完成回调前保持 IPC 连接，完成后清理退出", async () => {
  const units = Array.from({ length: 500 }, (_, index) => ({ index, text: `虚构需求 ${index} ${"测试内容".repeat(100)}` }));
  const layout = { format: "PDF", units, lines: [], emailEnd: 499, limitations: [] };
  assert.ok(serialize(layout).byteLength > 256 * 1024);
  const worker = controlledWorker(layout);
  const completeSend = await worker.sending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(worker.process.connected, true, "大消息尚未发送完成，不能先关闭通道");
  assert.equal(typeof completeSend, "function");
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.messages[0].result, layout);
  completeSend(null);
  await worker.completion;
  assert.equal(worker.process.connected, false);
  assert.equal(worker.events.filter(event => event === "destroy").length, 1);
  assert.equal(worker.events.filter(event => event === "disconnect").length, 1);
});

test("解析错误也等待发送完成回调，保留原有安全错误码", async () => {
  const worker = controlledWorker({ units: [], lines: [], emailEnd: null });
  const completeSend = await worker.sending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(worker.process.connected, true);
  assert.equal(worker.messages[0].ok, false);
  assert.equal(worker.messages[0].code, "QUOTE_PDF_NO_TEXT");
  completeSend(null);
  await worker.completion;
  assert.equal(worker.process.connected, false);
  assert.equal(worker.messages.length, 1);
});

test("IPC 写入失败不重复发送，连接已断开时不重复关闭", async () => {
  const worker = controlledWorker({ units: [{ text: "虚构报价" }], lines: [], emailEnd: null });
  const completeSend = await worker.sending;
  assert.equal(typeof completeSend, "function");
  worker.process.connected = false;
  completeSend(new Error("synthetic IPC write failure"));
  await assert.rejects(worker.completion, /synthetic IPC write failure/);
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.events.filter(event => event === "destroy").length, 1);
  assert.equal(worker.events.includes("disconnect"), false);
});

test("真实子进程完整返回超过 IPC 小消息规模的合成 PDF 解析结果", async () => {
  const lines = Array.from({ length: 350 }, (_, index) => ({
    text: `虚构需求${index}：${"测试范围说明".repeat(12)}`, x: 40, y: 800 - index * 2.1
  }));
  const result = await parseQuotePdf(quotePdfFixture(lines));
  assert.equal(result.format, "PDF");
  assert.ok(serialize(result).byteLength > 128 * 1024);
  assert.ok(result.units.some(unit => unit.text.includes("虚构需求0：")));
  assert.ok(result.units.some(unit => unit.text.includes("虚构需求349：")));
});

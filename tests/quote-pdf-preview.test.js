import assert from "node:assert/strict";
import test from "node:test";
import { initializeInlinePdfViewers, disposeInlinePdfViewers } from "../web/quote-pdf-preview.js";

test("PDF 原件在页面内逐页渲染，滚出范围释放画布，关闭弹窗销毁任务", async () => {
  const previous = globalThis.IntersectionObserver;
  let observer, destroyed = false, options;
  const cleanupCalls = [];
  class Observer {
    constructor(callback) { this.callback = callback; this.nodes = []; observer = this; }
    observe(node) { this.nodes.push(node); queueMicrotask(() => this.callback([{ target: node, isIntersecting: true }])); }
    disconnect() { this.disconnected = true; }
    emit(node, isIntersecting) { this.callback([{ target: node, isIntersecting }]); }
  }
  globalThis.IntersectionObserver = Observer;
  const status = { textContent: "" }, container = { children: [], append(node) { this.children.push(node); } };
  const document = { createElement(type) {
    return type === "canvas" ? { width: 0, height: 0, setAttribute() {}, getContext: () => ({}), remove() { this.removed = true; } }
      : { style: {}, dataset: {}, textContent: "", replaceChildren(canvas) { this.canvas = canvas; } };
  } };
  const host = { dataset: { pdfUrl: "/api/attachments/fake/preview" }, ownerDocument: document,
    querySelector(selector) { return selector === "[data-pdf-status]" ? status : container; } };
  const root = { querySelectorAll: () => [host] };
  const pdfjs = { GlobalWorkerOptions: {}, getDocument(input) {
    options = input;
    return { promise: Promise.resolve({ numPages: 2, getPage: async number => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel() {} }), cleanup: () => cleanupCalls.push(number)
    }) }), destroy: async () => { destroyed = true; } };
  } };
  try {
    initializeInlinePdfViewers(root, { loadLibrary: async () => pdfjs });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(status.textContent, "共 2 页");
    assert.equal(options.url, host.dataset.pdfUrl);
    assert.equal(options.isEvalSupported, false);
    assert.equal(options.enableXfa, false);
    assert.equal(pdfjs.GlobalWorkerOptions.workerSrc, "/vendor/pdfjs/legacy/pdf.worker.mjs");
    assert.equal(container.children.length, 2);
    assert.ok(container.children[0].canvas.width > 0);
    const firstCanvas = container.children[0].canvas;
    observer.emit(container.children[0], false);
    assert.equal(firstCanvas.width, 0);
    assert.ok(cleanupCalls.includes(1));
    disposeInlinePdfViewers(root);
    await Promise.resolve();
    assert.equal(observer.disconnected, true);
    assert.equal(destroyed, true);
  } finally {
    globalThis.IntersectionObserver = previous;
  }
});

test("预览组件加载失败时保留权限受控的原件打开和下载入口，关闭后清理", async () => {
  const status = { textContent: "" };
  const container = {};
  const host = { dataset: { pdfUrl: "/api/attachments/controlled-file/preview" },
    ownerDocument: { createElement() { return { children: [], append(...nodes) { this.children.push(...nodes); }, remove() { this.removed = true; } }; } },
    querySelector(selector) { return selector === "[data-pdf-status]" ? status : container; },
    append(node) { this.fallback = node; } };
  const root = { querySelectorAll: () => [host] };
  initializeInlinePdfViewers(root, { loadLibrary: async () => { throw new TypeError("Unsupported browser capability"); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(status.textContent, /可打开原件或下载查看/);
  const [open, download] = host.fallback.children;
  assert.equal(open.href, host.dataset.pdfUrl);
  assert.equal(open.target, "_blank");
  assert.equal(open.rel, "noopener noreferrer");
  assert.equal(download.href, host.dataset.pdfUrl);
  assert.equal(download.download, "");
  disposeInlinePdfViewers(root);
  assert.equal(host.fallback.removed, true);
});

test("调研 PDF 超过 100 页时分批加载，后续页面仍可查看", async () => {
  const previous = globalThis.IntersectionObserver;
  let observer;
  class Observer {
    constructor(callback) { this.callback = callback; this.nodes = []; observer = this; }
    observe(node) { this.nodes.push(node); }
    disconnect() {}
  }
  globalThis.IntersectionObserver = Observer;
  const status = { textContent: "" };
  const container = { children: [], append(node) { this.children.push(node); } };
  const document = { createElement(type) {
    if (type === "button") return { addEventListener(_type, callback) { this.click = callback; }, remove() { this.removed = true; } };
    if (type === "canvas") return { width: 0, height: 0, setAttribute() {}, getContext: () => ({}), remove() {} };
    return { style: {}, dataset: {}, replaceChildren(canvas) { this.canvas = canvas; } };
  } };
  const host = { dataset: { pdfUrl: "/api/attachments/fake/preview", pdfBatched: "true" }, ownerDocument: document,
    querySelector(selector) { return selector === "[data-pdf-status]" ? status : container; }, append(node) { this.button = node; } };
  const root = { querySelectorAll: () => [host] };
  const pdfjs = { GlobalWorkerOptions: {}, getDocument() {
    return { promise: Promise.resolve({ numPages: 205, getPage: async () => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
      render: () => ({ promise: Promise.resolve(), cancel() {} }), cleanup() {}
    }) }), destroy: async () => {} };
  } };
  try {
    initializeInlinePdfViewers(root, { loadLibrary: async () => pdfjs });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(status.textContent, "共 205 页");
    assert.equal(container.children.length, 100);
    host.button.click();
    assert.equal(container.children.length, 200);
    host.button.click();
    assert.equal(container.children.length, 205);
    assert.equal(host.button.removed, true);
    const last = container.children[204];
    observer.callback([{ target: last, isIntersecting: true }]);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(last.canvas.width > 0);
    disposeInlinePdfViewers(root);
  } finally {
    globalThis.IntersectionObserver = previous;
  }
});

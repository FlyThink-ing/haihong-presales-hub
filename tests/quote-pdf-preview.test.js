import assert from "node:assert/strict";
import test from "node:test";
import { initializeInlinePdfViewers, disposeInlinePdfViewers, refreshInlinePdfViewers } from "../web/quote-pdf-preview.js";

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

test("PDF 页数与按钮共用工具栏，点击按 10% 调整到 20%–120%，滚轮不改变比例", async () => {
  const previous = globalThis.IntersectionObserver;
  const previousPixelRatio = globalThis.devicePixelRatio;
  globalThis.IntersectionObserver = undefined;
  globalThis.devicePixelRatio = 2;
  const dialog = { maximized: false, classList: { contains: () => dialog.maximized } };
  let viewport, pages;
  class Element {
    constructor(type) {
      this.type = type; this.children = []; this.dataset = {}; this.attributes = {}; this.listeners = new Map();
      this.scrollLeft = 0; this.scrollTop = 0;
      this.style = { setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; } };
    }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node); } }
    before(node) { node.remove(); node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node); }
    replaceWith(node) { node.remove(); this.before(node); this.remove(); }
    replaceChildren(...nodes) { for (const node of [...this.children]) node.remove(); this.append(...nodes); }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    setAttribute(name, value) { this.attributes[name] = value; }
    getContext() { return {}; }
    get clientWidth() { return this === pages || this.parent === pages ? 1600 * Number(pages.style["--pdf-zoom"] || 1) : 1600; }
    get clientHeight() { return 420; }
    getBoundingClientRect() {
      if (this === pages) return { left: 20 - viewport.scrollLeft, top: 100 - viewport.scrollTop, width: this.clientWidth, height: this.clientWidth * 4 / 3 };
      return { left: 20, top: 100, width: 1600, height: 420 };
    }
    addEventListener(type, handler, options) { this.listeners.set(type, { handler, options }); }
    removeEventListener(type) { this.listeners.delete(type); }
    wheel(deltaY, deltaMode = 0) {
      const event = { deltaY, deltaMode, clientX: 320, clientY: 300, prevented: false, preventDefault() { this.prevented = true; } };
      this.listeners.get("wheel")?.handler(event); return event;
    }
    click() { this.listeners.get("click")?.handler(); }
  }
  const status = new Element("span"); pages = new Element("div");
  const host = new Element("div");
  host.ownerDocument = { createElement: type => new Element(type) };
  host.dataset.pdfUrl = "/api/attachments/version/preview";
  host.closest = () => dialog;
  host.querySelector = selector => selector === "[data-pdf-status]" ? status : pages;
  host.append(status, pages);
  const root = { querySelectorAll: () => [host] };
  let loads = 0, renders = 0, destroyed = false;
  const library = { GlobalWorkerOptions: {}, getDocument() {
    loads++;
    return { promise: Promise.resolve({ numPages: 1, getPage: async () => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 600 * scale }),
      render: () => { renders++; return { promise: Promise.resolve(), cancel() {} }; }, cleanup() {}
    }) }), destroy: async () => { destroyed = true; } };
  } };
  try {
    initializeInlinePdfViewers(root, { loadLibrary: async () => library });
    await new Promise(resolve => setImmediate(resolve));
    viewport = host.children.find(node => node.className === "quote-pdf-viewport");
    const toolbar = host.children.find(node => node.className === "quote-pdf-toolbar");
    const controls = toolbar.children.find(node => node.className === "quote-pdf-zoom");
    const [minus, reset, plus] = controls.children;
    assert.equal(status.parent, toolbar);
    assert.equal(toolbar.children.length, 2);
    assert.equal(viewport.listeners.has("wheel"), false);
    assert.equal(viewport.wheel(-100).prevented, false);
    assert.equal(reset.textContent, "100%");
    const initialCanvas = pages.children[0].children[0];
    for (const expected of [90, 80, 70, 60, 50, 40, 30, 20]) {
      minus.click(); assert.equal(reset.textContent, `${expected}%`);
    }
    assert.equal(minus.disabled, true);
    minus.click(); assert.equal(reset.textContent, "20%");
    assert.equal(pages.style["--pdf-zoom"], "0.2");
    assert.equal(viewport.wheel(-100).prevented, false);
    assert.equal(reset.textContent, "20%");
    reset.click(); assert.equal(reset.textContent, "100%");
    plus.click(); assert.equal(reset.textContent, "110%");
    plus.click(); assert.equal(reset.textContent, "120%");
    assert.equal(plus.disabled, true);
    plus.click(); assert.equal(reset.textContent, "120%");
    assert.equal(pages.style["--pdf-zoom"], "1.2");
    dialog.maximized = true; refreshInlinePdfViewers(root);
    assert.equal(viewport.wheel(-100).prevented, false);
    assert.equal(viewport.wheel(100, 1).prevented, false);
    assert.equal(reset.textContent, "120%");
    await new Promise(resolve => setTimeout(resolve, 190));
    assert.equal(loads, 1);
    assert.ok(renders >= 2);
    assert.equal(initialCanvas.width, 0);
    const zoomedCanvas = pages.children[0].children[0];
    assert.ok(zoomedCanvas.width > 900);
    assert.ok(zoomedCanvas.width * zoomedCanvas.height <= 6000000);
    assert.ok(Math.max(zoomedCanvas.width, zoomedCanvas.height) <= 2500);
    reset.click(); assert.equal(reset.textContent, "100%");
    assert.equal(plus.disabled, false);
    assert.equal(minus.disabled, false);
    plus.click(); assert.equal(reset.textContent, "110%");
    dialog.maximized = false; refreshInlinePdfViewers(root);
    assert.equal(reset.textContent, "100%");
    assert.equal(viewport.scrollLeft, 0);
    assert.equal(viewport.wheel(-100).prevented, false);
    plus.click();
    const renderCount = renders;
    disposeInlinePdfViewers(root);
    await new Promise(resolve => setTimeout(resolve, 190));
    assert.equal(renders, renderCount);
    assert.equal(viewport.listeners.size, 0);
    assert.equal(destroyed, true);
    assert.equal(pages.parent, host);
    assert.equal(status.parent, host);
    assert.equal(pages.style["--pdf-zoom"], undefined);
  } finally {
    disposeInlinePdfViewers(root);
    globalThis.IntersectionObserver = previous;
    globalThis.devicePixelRatio = previousPixelRatio;
  }
});

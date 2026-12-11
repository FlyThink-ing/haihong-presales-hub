const activePreviews = new WeakMap();
let pdfLibrary;

async function loadPdfLibrary() {
  if (!pdfLibrary) pdfLibrary = import("/vendor/pdfjs/legacy/pdf.mjs").catch(error => { pdfLibrary = undefined; throw error; });
  return pdfLibrary;
}

function initializePdfZoom(host, container, status, state) {
  const dialog = host.closest?.(".dialog");
  if (!dialog) return;
  const viewport = host.ownerDocument.createElement("div");
  viewport.className = "quote-pdf-viewport";
  if (host.dataset.quoteOriginal !== undefined) {
    viewport.tabIndex = 0;
    viewport.setAttribute("role", "region");
    viewport.setAttribute("aria-label", `连续滚动查看报价原件：${host.dataset.quotePdfPreviewLabel || "PDF"}`);
  }
  container.before(viewport);
  viewport.append(container);
  const controls = host.ownerDocument.createElement("div");
  controls.className = "quote-pdf-zoom";
  const button = (label, text) => {
    const element = host.ownerDocument.createElement("button");
    element.type = "button"; element.className = "button small";
    element.setAttribute("aria-label", label); element.title = label; element.textContent = text;
    return element;
  };
  const minus = button("缩小 PDF", "−");
  const reset = button("重置 PDF 缩放", "100%");
  const plus = button("放大 PDF", "+");
  controls.append(minus, reset, plus);
  const toolbar = host.ownerDocument.createElement("div");
  toolbar.className = "quote-pdf-toolbar";
  status.before(toolbar);
  toolbar.append(status, controls);
  let zoom = 100;
  const setZoom = value => {
    const next = Math.max(20, Math.min(120, Math.round(value)));
    if (state.stopped || next === zoom) return;
    const rect = viewport.getBoundingClientRect();
    const before = container.getBoundingClientRect();
    const x = rect.left + viewport.clientWidth / 2;
    const y = rect.top + viewport.clientHeight / 2;
    const relativeX = before.width ? (x - before.left) / before.width : 0;
    const relativeY = before.height ? (y - before.top) / before.height : 0;
    zoom = next;
    container.style.setProperty("--pdf-zoom", String(zoom / 100));
    reset.textContent = `${zoom}%`;
    minus.disabled = zoom <= 20; plus.disabled = zoom >= 120;
    const after = container.getBoundingClientRect();
    viewport.scrollLeft += after.left + relativeX * after.width - x;
    viewport.scrollTop += after.top + relativeY * after.height - y;
    state.scheduleRedraw?.();
  };
  const onMinus = () => setZoom(zoom - 10);
  const onPlus = () => setZoom(zoom + 10);
  const onReset = () => setZoom(100);
  minus.addEventListener("click", onMinus); plus.addEventListener("click", onPlus); reset.addEventListener("click", onReset);
  state.refreshZoom = () => {
    if (!dialog.classList.contains("is-maximized")) { setZoom(100); viewport.scrollLeft = 0; }
    state.scheduleRedraw?.();
  };
  state.disposeZoom = () => {
    minus.removeEventListener("click", onMinus); plus.removeEventListener("click", onPlus); reset.removeEventListener("click", onReset);
    controls.remove(); toolbar.replaceWith(status); viewport.replaceWith(container); container.style.removeProperty("--pdf-zoom");
  };
}

// Render the original PDF locally on the page. Only nearby pages retain their canvas.
export function initializeInlinePdfViewers(root, { loadLibrary = loadPdfLibrary } = {}) {
  for (const host of root.querySelectorAll("[data-quote-pdf-preview]")) {
    if (activePreviews.has(host)) continue;
    const state = { stopped: false, task: null, document: null, observer: null, pages: [], queue: [], running: 0 };
    activePreviews.set(host, state);
    const status = host.querySelector("[data-pdf-status]");
    const container = host.querySelector("[data-pdf-pages]");
    initializePdfZoom(host, container, status, state);
    const showFallback = () => {
      if (state.stopped || state.fallback) return;
      const actions = host.ownerDocument.createElement("div");
      actions.className = "quote-pdf-fallback";
      const open = host.ownerDocument.createElement("a");
      open.className = "button small"; open.textContent = "打开 PDF 原件";
      open.href = host.dataset.pdfUrl; open.target = "_blank"; open.rel = "noopener noreferrer";
      const download = host.ownerDocument.createElement("a");
      download.className = "button small"; download.textContent = "下载 PDF";
      download.href = host.dataset.pdfUrl; download.download = "";
      actions.append(open, download); host.append(actions); state.fallback = actions;
    };
    const fail = () => {
      if (state.stopped) return;
      status.textContent = "PDF 预览暂时无法加载，可打开原件或下载查看。";
      showFallback();
    };
    const drain = () => {
      while (!state.stopped && state.running < 2 && state.queue.length) {
        const entry = state.queue.shift();
        if (!entry.wanted || entry.canvas || entry.rendering) continue;
        entry.rendering = true; state.running++;
        void (async () => {
          const page = await state.document.getPage(entry.number);
          if (state.stopped || !entry.wanted) { page.cleanup(); return; }
          const base = page.getViewport({ scale: 1 });
          const desiredScale = Math.max(1.5, (entry.node.clientWidth || 0) * Math.min(globalThis.devicePixelRatio || 1, 2) / base.width);
          const scale = Math.min(desiredScale, 2500 / Math.max(base.width, base.height), Math.sqrt(6000000 / (base.width * base.height)));
          const viewport = page.getViewport({ scale });
          const canvas = host.ownerDocument.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(viewport.width)); canvas.height = Math.max(1, Math.floor(viewport.height));
          canvas.setAttribute("aria-label", `PDF 第 ${entry.number} 页`);
          entry.node.style.aspectRatio = `${base.width} / ${base.height}`;
          entry.node.replaceChildren(canvas);
          entry.canvas = canvas; entry.page = page;
          entry.renderTask = page.render({ canvasContext: canvas.getContext("2d"), viewport });
          await entry.renderTask.promise;
          entry.renderTask = null;
          if (!entry.wanted || state.stopped) release(entry);
        })().catch(error => {
          release(entry);
          if (error?.name !== "RenderingCancelledException" && !state.stopped) {
            entry.node.textContent = `第 ${entry.number} 页无法显示，请刷新页面重试。`;
            showFallback();
          }
        }).finally(() => {
          entry.rendering = false; state.running--;
          if (entry.redraw && !state.stopped && entry.wanted) { entry.redraw = false; release(entry); state.queue.push(entry); }
          drain();
        });
      }
    };
    const release = entry => {
      try { entry.renderTask?.cancel(); } catch { /* The page may have just completed. */ }
      entry.renderTask = null;
      try { entry.page?.cleanup(); } catch { /* A cancelled renderer may still be unwinding. */ }
      entry.page = null;
      if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0; entry.canvas.remove(); entry.canvas = null; }
    };
    state.scheduleRedraw = () => {
      clearTimeout(state.redrawTimer);
      state.redrawTimer = setTimeout(() => {
        if (state.stopped) return;
        for (const entry of state.pages) {
          if (!entry.wanted) continue;
          if (entry.rendering) entry.redraw = true;
          else { release(entry); state.queue.push(entry); }
        }
        drain();
      }, 150);
    };
    void (async () => {
      const pdfjs = await loadLibrary();
      if (state.stopped) return;
      pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/legacy/pdf.worker.mjs";
      state.task = pdfjs.getDocument({ url: host.dataset.pdfUrl, withCredentials: true, isEvalSupported: false, enableXfa: false, useWasm: false,
        disableRange: true, disableStream: true, cMapUrl: "/vendor/pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: "/vendor/pdfjs/standard_fonts/" });
      state.document = await state.task.promise;
      if (state.stopped) return;
      const batched = host.dataset.pdfBatched === "true";
      if (!Number.isInteger(state.document.numPages) || state.document.numPages < 1 || (state.document.numPages > 100 && !batched)) throw new Error("PDF page limit");
      status.textContent = `共 ${state.document.numPages} 页${host.dataset.quoteOriginal !== undefined ? " · 上下滚动查看" : ""}`;
      const lookup = new Map();
      if (typeof IntersectionObserver === "function") {
        state.observer = new IntersectionObserver(entries => {
          for (const visible of entries) {
            const entry = lookup.get(visible.target);
            entry.wanted = visible.isIntersecting;
            if (entry.wanted) { state.queue.push(entry); }
            else if (!entry.rendering) release(entry);
          }
          drain();
        }, { rootMargin: "800px 0px" });
      }
      let nextPage = 1;
      let moreButton;
      const appendPages = () => {
        if (state.stopped) return;
        const last = Math.min(state.document.numPages, nextPage + 99);
        for (; nextPage <= last; nextPage++) {
          const node = host.ownerDocument.createElement("div");
          node.className = "quote-pdf-page"; node.textContent = `第 ${nextPage} 页加载中…`;
          node.dataset.pdfPage = String(nextPage); container.append(node);
          const entry = { number: nextPage, node, wanted: false, canvas: null, page: null, renderTask: null, rendering: false };
          state.pages.push(entry);
          lookup.set(node, entry);
          if (state.observer) state.observer.observe(node);
          else { entry.wanted = true; state.queue.push(entry); }
        }
        if (nextPage > state.document.numPages) moreButton?.remove();
        if (!state.observer) drain();
      };
      if (batched && state.document.numPages > 100) {
        moreButton = host.ownerDocument.createElement("button");
        moreButton.type = "button";
        moreButton.className = "button small quote-pdf-more";
        moreButton.textContent = "加载后续页面";
        moreButton.addEventListener("click", appendPages);
        host.append(moreButton);
      }
      appendPages();
    })().catch(fail);
  }
}

export function refreshInlinePdfViewers(root) {
  for (const host of root.querySelectorAll("[data-quote-pdf-preview]")) activePreviews.get(host)?.refreshZoom?.();
}

export function disposeInlinePdfViewers(root) {
  for (const host of root.querySelectorAll("[data-quote-pdf-preview]")) {
    const state = activePreviews.get(host);
    if (!state) continue;
    state.stopped = true; state.observer?.disconnect();
    clearTimeout(state.redrawTimer); state.disposeZoom?.();
    state.fallback?.remove();
    for (const page of state.pages) {
      try { page.renderTask?.cancel(); } catch { /* The page may have just completed. */ }
      if (page.canvas) { page.canvas.width = 0; page.canvas.height = 0; }
      try { page.page?.cleanup(); } catch { /* A cancelled renderer may still be unwinding. */ }
    }
    if (state.task) void Promise.resolve(state.task.destroy()).catch(() => {});
    activePreviews.delete(host);
  }
}

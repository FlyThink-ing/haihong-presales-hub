const workbook = document.querySelector("#workbook-editor");
const status = document.querySelector("#workbook-status");
const unavailable = () => {
  status.hidden = false;
  status.textContent = `${workbook.dataset.label || "Excel"} 原件暂时无法打开，可通过标题栏下载原件查看。`;
};

try {
  const encoded = workbook.dataset.config.replace(/-/g, "+").replace(/_/g, "/");
  const config = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), character => character.charCodeAt(0))));
  config.events = { onDocumentReady: () => { status.hidden = true; }, onError: unavailable };
  new globalThis.DocsAPI.DocEditor(workbook.id, config);
} catch { unavailable(); }

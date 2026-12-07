import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { quotePdfFixture } from "./pdf-fixtures.js";

test("PDF 兼容主库在缺少新接口时可解析实际 PDF，解析脚本也独立提供兼容接口", () => {
  const removeNewApis = `
    delete Promise.withResolvers;
    delete Map.prototype.getOrInsertComputed;
    delete Uint8Array.prototype.toBase64;
  `;
  const parse = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    ${removeNewApis}
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: new Uint8Array(Buffer.from(fs.readFileSync(0, 'utf8'), 'base64')),
      isEvalSupported: false, useWasm: false, disableFontFace: true });
    try {
      const document = await task.promise;
      assert.equal(document.numPages, 1);
      const page = await document.getPage(1);
      const text = await page.getTextContent();
      assert.ok(text.items.some(item => item.str.includes('软件报价单')));
    } finally { await task.destroy(); }
  `], { input: quotePdfFixture().toString("base64"), encoding: "utf8", timeout: 30000 });
  assert.equal(parse.status, 0, parse.stderr || parse.stdout);
  const worker = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from 'node:assert/strict';
    ${removeNewApis}
    await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    assert.equal(typeof Promise.withResolvers, 'function');
    assert.equal(typeof Map.prototype.getOrInsertComputed, 'function');
    assert.equal(typeof Uint8Array.prototype.toBase64, 'function');
  `], { encoding: "utf8", timeout: 30000 });
  assert.equal(worker.status, 0, worker.stderr || worker.stdout);
});

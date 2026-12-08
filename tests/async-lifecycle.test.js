import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import Database from "better-sqlite3";
import { startDailyBackupScheduler } from "../server/backup-service.js";
import { getBackupStatusStore } from "../server/backup-status-service.js";
import { shutdownApplication } from "../server/lifecycle.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const completedBackup = () => {
  const batchId = "backup-20261208T010000000Z-ab12cd34";
  return { batchId, manifest: { batchId, status: "COMPLETE", validation: {
    completed: true, databaseReadable: true, quickCheck: "ok", foreignKeyErrors: 0, referencedFiles: 0, filesVerified: 0
  } } };
};

async function runningBackup(t, fail = false) {
  const db = new Database(":memory:");
  const started = deferred(), complete = deferred(), timers = [];
  const options = {
    db, config: { databasePath: "virtual.db", storagePath: "virtual-storage", backupPath: "virtual-backups", backupHour: 2 },
    clock: () => new Date("2026-12-08T01:00:00+08:00"), logger: { log() {}, error() {} },
    setTimer(callback) { const timer = { callback, unref() {} }; timers.push(timer); return timer; }, clearTimer() {},
    backupRunner: async () => {
      started.resolve();
      await complete.promise;
      if (fail) throw new Error("synthetic backup failure");
      return completedBackup();
    }
  };
  const scheduler = startDailyBackupScheduler(options);
  const execution = timers[0].callback();
  t.after(async () => { complete.resolve(); await execution; await scheduler.stop(); if (db.open) db.close(); });
  await started.promise;
  return { db, scheduler, execution, complete, timers, options };
}

test("停止自动备份等待在途任务完成并落库，停止期间不创建第二个调度器", async t => {
  const f = await runningBackup(t);
  const stopping = f.scheduler.stop();
  assert.equal(typeof stopping?.then, "function", "停止必须返回在途备份的完成信号");
  assert.equal(startDailyBackupScheduler(f.options), f.scheduler);
  let drained = false;
  stopping.then(() => { drained = true; });
  await tick();
  assert.equal(drained, false);
  assert.equal(f.db.open, true);
  f.complete.resolve();
  await stopping;
  assert.equal(drained, true);
  const status = getBackupStatusStore(f.db).getStatus({ role: "ADMIN" });
  assert.equal(status.lastSuccess.batchId, completedBackup().batchId);
  assert.equal(status.scheduler.status, "STOPPED");
  assert.equal(f.timers.length, 1);
});

test("停止期间备份失败仍先记录失败，再结束等待且不重新调度", async t => {
  const f = await runningBackup(t, true);
  const stopping = f.scheduler.stop();
  assert.equal(typeof stopping?.then, "function");
  f.complete.resolve();
  await stopping;
  const status = getBackupStatusStore(f.db).getStatus({ role: "ADMIN" });
  assert.equal(status.lastFailure.code, "BACKUP_FAILED");
  assert.equal(status.incompleteCount, 0);
  assert.equal(f.timers.length, 1);
});

test("服务关闭等待 HTTP、备份和邮件全部结束后才关库退出", async () => {
  const backup = deferred(), mail = deferred(), events = [];
  let closeHttp;
  shutdownApplication({
    backupScheduler: { stop() { events.push("backup.stop"); return backup.promise; } },
    mailDispatcher: { stop() { events.push("mail.stop"); return mail.promise; } },
    server: { close(callback) { events.push("http.stop"); closeHttp = callback; } },
    db: { close() { events.push("db.close"); } }, exit(code) { events.push(`exit.${code}`); }
  });
  mail.resolve();
  closeHttp();
  await tick();
  assert.deepEqual(events, ["backup.stop", "mail.stop", "http.stop"]);
  backup.resolve();
  await tick();
  assert.deepEqual(events, ["backup.stop", "mail.stop", "http.stop", "db.close", "exit.0"]);
});

test("任务已经结束时仍等待 HTTP 请求排空，不先关闭数据库", async () => {
  const events = [];
  let closeHttp;
  shutdownApplication({
    backupScheduler: { stop: () => Promise.resolve() }, mailDispatcher: { stop: () => Promise.resolve() },
    server: { close(callback) { closeHttp = callback; } }, db: { close() { events.push("db.close"); } },
    exit(code) { events.push(`exit.${code}`); }
  });
  await tick();
  assert.deepEqual(events, []);
  closeHttp();
  await tick();
  assert.deepEqual(events, ["db.close", "exit.0"]);
});

test("完成关停后允许进程自然退出，大量管道输出仍完整发送", () => {
  const lifecycle = new URL("../server/lifecycle.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { shutdownApplication } from ${JSON.stringify(lifecycle)};
    process.stdout.write("x".repeat(2 * 1024 * 1024));
    shutdownApplication({ server: { close(callback) { callback(); } }, db: { close() {} } });
  `], { encoding: "utf8", maxBuffer: 3 * 1024 * 1024, timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.length, 2 * 1024 * 1024);
});

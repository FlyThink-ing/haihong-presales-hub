export function shutdownApplication({ backupScheduler, mailDispatcher, server, db, exit = code => { process.exitCode = code; } }) {
  const pending = [backupScheduler?.stop(), mailDispatcher?.stop()].filter(value => typeof value?.then === "function");
  // Observe stop failures immediately, including while HTTP requests are still draining.
  const stopped = pending.length ? Promise.allSettled(pending) : null;
  server.close(() => {
    const finish = () => { db.close(); exit(0); };
    if (stopped) stopped.then(finish);
    else finish();
  });
}

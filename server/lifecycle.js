export function shutdownApplication({ backupScheduler, mailDispatcher, server, db, exit = code => process.exit(code) }) {
  backupScheduler?.stop();
  const mailStopped = mailDispatcher?.stop();
  server.close(() => {
    const finish = () => { db.close(); exit(0); };
    if (mailStopped) Promise.resolve(mailStopped).then(finish, finish);
    else finish();
  });
}

import fs from "node:fs";
import Database from "better-sqlite3";
import { loadConfig } from "../server/config.js";
import { mailStatus, retryFailedMail } from "../server/mail-notification-service.js";

if (fs.existsSync(".env")) process.loadEnvFile(".env");
let db;
try {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === "--retry-failed")) throw new Error("用法：npm run mail:status [-- --retry-failed]");
  const config = loadConfig();
  db = new Database(config.databasePath, { readonly: args.length === 0, fileMustExist: true });
  if (args.length) console.log(`已重新排队 ${retryFailedMail(db)} 条失败任务；发送前仍会复核状态及权限。`);
  console.log(JSON.stringify(mailStatus(db, config.mail.enabled), null, 2));
} catch {
  console.error("邮件通知状态读取失败，请核对数据库路径、读取权限及程序版本。");
  process.exitCode = 1;
} finally { db?.close(); }

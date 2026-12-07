import fs from "node:fs";
import { loadConfig } from "../server/config.js";
import { createMailTransport, safeMailErrorCode } from "../server/mail-notification-service.js";

if (fs.existsSync(".env")) process.loadEnvFile(".env");
let transport;
try {
  const { mail } = loadConfig();
  if (!mail.enabled) throw Object.assign(new Error("邮件通知未启用，请配置 HH_MAIL_ENABLED=true"), { code: "MAIL_DISABLED" });
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === "--to" && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(args[1])))
    throw Object.assign(new Error("用法：npm run mail:check [-- --to 接收测试邮件的邮箱]"), { code: "MAIL_ARGUMENT_INVALID" });
  transport = createMailTransport(mail);
  await transport.verify();
  console.log("SMTP 连接、TLS 与账号认证检查通过。");
  if (args.length) {
    const response = await transport.sendMail({ from: { name: "海弘售前协同", address: mail.from }, to: args[1],
      subject: "海弘售前协同｜邮件通知配置测试", text: `此邮件用于确认 SMTP 发信配置。\n系统地址：${mail.publicBaseUrl}\n请核对收件箱及垃圾邮件箱。` });
    if (!response.accepted?.length) throw Object.assign(new Error("收件地址未被邮件服务器接受"), { code: "MAIL_RECIPIENT_REJECTED" });
    console.log("测试邮件已交由邮件服务器接收，请检查收件箱及垃圾邮件箱。");
  } else console.log("本次未发送邮件；如需实际测试，请使用 --to 指定收件邮箱。");
} catch (error) {
  if (/^(HH_|邮件通知未启用|用法：)/.test(error.message || "")) console.error(error.message);
  console.error(`邮件配置检查失败 [${safeMailErrorCode(error)}]。请核对服务器配置、SMTP 权限、网络和客户端安全密码。`);
  process.exitCode = 1;
} finally { transport?.close?.(); }

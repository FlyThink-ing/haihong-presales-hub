export function loadMailConfig(env) {
  if (![undefined, "", "false", "true"].includes(env.HH_MAIL_ENABLED)) throw new Error("HH_MAIL_ENABLED 必须为 true 或 false");
  if (env.HH_MAIL_ENABLED !== "true") return { enabled: false };
  const required = name => {
    const value = String(env[name] || "").trim();
    if (!value || /[\r\n]/.test(value)) throw new Error(`${name} 未填写或格式无效`);
    return value;
  };
  const email = name => {
    const value = required(name);
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value)) throw new Error(`${name} 必须是完整邮箱地址`);
    return value;
  };
  const port = Number(env.HH_MAIL_PORT || 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("HH_MAIL_PORT 无效");
  const secure = env.HH_MAIL_SECURE === undefined ? true : env.HH_MAIL_SECURE === "true";
  if (![undefined, "true", "false"].includes(env.HH_MAIL_SECURE)) throw new Error("HH_MAIL_SECURE 必须为 true 或 false");
  if ((port === 465 && !secure) || (port === 587 && secure)) throw new Error("HH_MAIL_PORT 与 HH_MAIL_SECURE 不匹配");
  const host = required("HH_MAIL_HOST");
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) throw new Error("HH_MAIL_HOST 必须是 SMTP 主机名");
  let url;
  try { url = new URL(required("HH_PUBLIC_BASE_URL")); } catch { throw new Error("HH_PUBLIC_BASE_URL 必须是系统访问地址"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("HH_PUBLIC_BASE_URL 必须是无账号、查询参数及子路径的 HTTP(S) 地址");
  const password = String(env.HH_MAIL_PASSWORD || "");
  if (!password || /[\r\n]/.test(password)) throw new Error("HH_MAIL_PASSWORD 未填写或格式无效");
  return { enabled: true, host, port, secure, user: email("HH_MAIL_USER"), password,
    from: email("HH_MAIL_FROM"), publicBaseUrl: url.origin };
}

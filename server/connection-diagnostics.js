const HELP = Object.freeze({
  qq: "https://service.mail.qq.com/detail/124/62?expand=11",
  netease: "https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b",
  googleTesting: "https://support.google.com/cloud/answer/13463073",
  googleOAuth: "https://developers.google.com/workspace/gmail/api/quickstart/nodejs",
});

function result(status, code, title, steps, helpUrl) {
  return { status, diagnosis: { code, title, steps, helpUrl } };
}

export function diagnoseImapConnection(error, provider) {
  const isQq = provider === "qq";
  const label = isQq ? "QQ 邮箱" : "网易邮箱";
  const prefix = isQq ? "QQ" : "NETEASE";
  const helpUrl = isQq ? HELP.qq : HELP.netease;
  const code = String(error?.code || "").toUpperCase();
  const message = String(error?.message || "").toLowerCase();

  if (code === `${prefix}_INPUT_INVALID`) {
    return result(400, `${prefix}_INPUT_INVALID`, error.message, [
      "检查邮箱地址是否完整。",
      "填写客户端授权码，不要填写网页登录密码。",
    ], helpUrl);
  }
  if (code === `${prefix}_READONLY_REQUIRED`) {
    return result(502, `${prefix}_READONLY_REQUIRED`, "服务器未确认只读访问", [
      "暂时不要继续使用这组凭据。",
      "确认 IMAP 服务已开启，然后重新生成授权码。",
    ], helpUrl);
  }
  if (
    code.includes("AUTH") || code === "EAUTH" ||
    message.includes("authentication failed") || message.includes("login failed") ||
    message.includes("invalid credentials") || message.includes("auth")
  ) {
    return result(401, `${prefix}_AUTH_FAILED`, "授权失败：授权码无效或 IMAP 未开启", [
      `登录${label}网页，进入账号安全设置。`,
      "开启 IMAP 服务并重新生成客户端授权码。",
      "将新授权码粘贴到这里，不要使用邮箱登录密码。",
    ], helpUrl);
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return result(502, `${prefix}_DNS_FAILED`, "无法解析邮箱服务器地址", [
      "检查当前网络和 DNS 是否可用。",
      "如果刚切换 VPN，请关闭全局代理后重试，或配置可用的 HTTP(S) 代理。",
    ], helpUrl);
  }
  if (
    code.includes("CERT") || code.includes("TLS") ||
    message.includes("certificate") || message.includes("self signed")
  ) {
    return result(502, `${prefix}_TLS_FAILED`, "TLS 证书校验失败", [
      "检查电脑日期和时区是否正确。",
      "关闭会替换 HTTPS/TLS 证书的代理或杀毒软件后重试。",
      "不要关闭证书校验。",
    ], helpUrl);
  }
  if (
    code.includes("RATE") || message.includes("too many") ||
    message.includes("rate limit") || message.includes("temporarily blocked")
  ) {
    return result(429, `${prefix}_RATE_LIMITED`, "邮箱服务器暂时限制登录频率", [
      "等待 10–30 分钟后再试。",
      "避免短时间内反复点击连接。",
    ], helpUrl);
  }
  if (
    ["ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "CONNECT_TIMEOUT"].includes(code) ||
    message.includes("network") || message.includes("socket") || message.includes("timeout")
  ) {
    return result(502, `${prefix}_NETWORK_FAILED`, "网络无法连接邮箱 IMAP 服务", [
      "确认网络可以访问邮箱网页。",
      "检查 VPN、防火墙或代理是否拦截 993 端口。",
      "切换网络后重试；需要代理时设置 IMAP_PROXY_URL。",
    ], helpUrl);
  }
  return result(502, `${prefix}_CONNECTION_FAILED`, `暂时无法验证${label}`, [
    "检查网络、IMAP 开关和客户端授权码。",
    "查看官方教程后重新生成授权码。",
  ], helpUrl);
}

export function diagnoseGoogleOAuth(error) {
  const raw = String(
    error?.response?.data?.error_description ||
    error?.response?.data?.error ||
    error?.message || "",
  ).toLowerCase();
  if (raw.includes("access_denied") || raw.includes("403")) {
    return result(403, "GOOGLE_ACCESS_DENIED", "Google 拒绝了本次授权", [
      "确认 OAuth 同意屏幕已配置。",
      "应用处于测试状态时，把当前 Gmail 加入测试用户。",
      "重新打开连接链接并选择正确账号。",
    ], HELP.googleTesting).diagnosis;
  }
  if (raw.includes("invalid_grant")) {
    return result(401, "GOOGLE_INVALID_GRANT", "Google 授权已过期或被撤销", [
      "检查电脑日期和时区。",
      "在网页中断开 Gmail 后重新授权。",
    ], HELP.googleOAuth).diagnosis;
  }
  return result(502, "GOOGLE_OAUTH_FAILED", "Gmail 授权未完成", [
    "检查 OAuth 客户端类型和回调地址。",
    "确认 Gmail API 已启用。",
    "按 Gmail 新手教程重新配置。",
  ], HELP.googleOAuth).diagnosis;
}

export const OFFICIAL_HELP_URLS = Object.freeze(Object.values(HELP));

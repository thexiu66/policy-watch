export function safeMailUrl(provider, value) {
  if (provider === "qq") return "https://mail.qq.com/";
  if (provider === "netease") {
    try {
      const url = new URL(value);
      return url.protocol === "https:" &&
        ["mail.163.com", "mail.126.com", "mail.yeah.net"].includes(url.hostname)
        ? url.href
        : "https://mail.163.com/";
    } catch {
      return "https://mail.163.com/";
    }
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    return url.hostname === "mail.google.com" ? url.href : null;
  } catch {
    return null;
  }
}

export function createAlertElement({
  document,
  alert,
  formatDate,
  onRead = () => undefined,
}) {
  const provider = ["netease", "qq"].includes(alert.provider) ? alert.provider : "gmail";
  const article = document.createElement("article");
  article.className = "alert-item";
  article.dataset.read = String(Boolean(alert.read));
  article.dataset.provider = provider;

  const main = document.createElement("div");
  main.className = "alert-main";
  const subject = document.createElement("h3");
  subject.className = "alert-subject";
  subject.textContent = alert.subject || "（无主题）";

  const meta = document.createElement("div");
  meta.className = "alert-meta";
  const badge = document.createElement("span");
  badge.className = "provider-badge";
  const providerName = provider === "netease" ? "网易" : provider === "qq" ? "QQ" : "Gmail";
  badge.textContent = alert.accountLabel
    ? `${providerName} · ${alert.accountLabel}`
    : providerName;
  const sender = document.createElement("span");
  sender.textContent = alert.sender || "未知发件人";
  const time = document.createElement("time");
  time.dateTime = alert.receivedAt || "";
  time.textContent = formatDate(alert.receivedAt, "时间未知");
  meta.append(badge, sender, time);
  main.append(subject, meta);

  const actions = document.createElement("div");
  actions.className = "alert-actions";
  const mailUrl = safeMailUrl(provider, alert.mailUrl);
  if (mailUrl) {
    const link = document.createElement("a");
    link.className = "alert-link";
    link.href = mailUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = `打开${providerName}`;
    link.addEventListener("click", () => onRead(alert.id));
    actions.append(link);
  }

  article.append(main, actions);
  return article;
}

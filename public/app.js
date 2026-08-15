import { createAlertElement, safeMailUrl } from "./mail-ui.js";

const elements = {
  appShell: document.querySelector(".app-shell"),
  configBanner: document.querySelector("#configBanner"),
  accountLine: document.querySelector("#accountLine"),
  connectButton: document.querySelector("#connectButton"),
  checkButton: document.querySelector("#checkButton"),
  navStatus: document.querySelector("#navStatus"),
  navStatusText: document.querySelector("#navStatusText"),
  readoutState: document.querySelector("#readoutState"),
  queryPreview: document.querySelector("#queryPreview"),
  intervalMetric: document.querySelector("#intervalMetric"),
  checkCountMetric: document.querySelector("#checkCountMetric"),
  alertCountMetric: document.querySelector("#alertCountMetric"),
  gmailProviderStatus: document.querySelector("#gmailProviderStatus"),
  gmailProviderAccount: document.querySelector("#gmailProviderAccount"),
  disconnectButton: document.querySelector("#disconnectButton"),
  qqProviderAccount: document.querySelector("#qqProviderAccount"),
  qqAccountList: document.querySelector("#qqAccountList"),
  qqConnectForm: document.querySelector("#qqConnectForm"),
  qqEmailInput: document.querySelector("#qqEmailInput"),
  qqEmailHelp: document.querySelector("#qqEmailHelp"),
  qqCodeInput: document.querySelector("#qqCodeInput"),
  qqCodeHelp: document.querySelector("#qqCodeHelp"),
  qqConnectButton: document.querySelector("#qqConnectButton"),
  qqFormStatus: document.querySelector("#qqFormStatus"),
  qqDiagnosis: document.querySelector("#qqDiagnosis"),
  neteaseProviderAccount: document.querySelector("#neteaseProviderAccount"),
  neteaseAccountList: document.querySelector("#neteaseAccountList"),
  neteaseConnectForm: document.querySelector("#neteaseConnectForm"),
  neteaseEmailInput: document.querySelector("#neteaseEmailInput"),
  neteaseEmailHelp: document.querySelector("#neteaseEmailHelp"),
  neteaseCodeInput: document.querySelector("#neteaseCodeInput"),
  neteaseCodeHelp: document.querySelector("#neteaseCodeHelp"),
  neteaseConnectButton: document.querySelector("#neteaseConnectButton"),
  neteaseFormStatus: document.querySelector("#neteaseFormStatus"),
  neteaseDiagnosis: document.querySelector("#neteaseDiagnosis"),
  runtimeSummary: document.querySelector("#runtimeSummary"),
  monitorToggle: document.querySelector("#monitorToggle"),
  monitorToggleText: document.querySelector("#monitorToggleText"),
  lastSuccess: document.querySelector("#lastSuccess"),
  nextCheck: document.querySelector("#nextCheck"),
  connectedAccount: document.querySelector("#connectedAccount"),
  notificationState: document.querySelector("#notificationState"),
  notificationButton: document.querySelector("#notificationButton"),
  strongAlertState: document.querySelector("#strongAlertState"),
  testStrongAlertButton: document.querySelector("#testStrongAlertButton"),
  settingsForm: document.querySelector("#settingsForm"),
  keywordInput: document.querySelector("#keywordInput"),
  keywordHelp: document.querySelector("#keywordHelp"),
  intervalInput: document.querySelector("#intervalInput"),
  lookbackInput: document.querySelector("#lookbackInput"),
  desktopNotificationsInput: document.querySelector("#desktopNotificationsInput"),
  strongAlertsInput: document.querySelector("#strongAlertsInput"),
  saveButton: document.querySelector("#saveButton"),
  alertCount: document.querySelector("#alertCount"),
  alertList: document.querySelector("#alertList"),
  alertsEmpty: document.querySelector("#alertsEmpty"),
  activityList: document.querySelector("#activityList"),
  setupPanel: document.querySelector("#setup"),
  lowerGrid: document.querySelector(".lower-grid"),
  commandTrigger: document.querySelector("#commandTrigger"),
  commandDialog: document.querySelector("#commandDialog"),
  commandInput: document.querySelector("#commandInput"),
  commandList: document.querySelector("#commandList"),
  urgentAlert: document.querySelector("#urgentAlert"),
  urgentAlertAnnouncement: document.querySelector("#urgentAlertAnnouncement"),
  urgentAlertKicker: document.querySelector(".urgent-alert-kicker"),
  urgentAlertProvider: document.querySelector("#urgentAlertProvider"),
  urgentAlertTime: document.querySelector("#urgentAlertTime"),
  urgentAlertSender: document.querySelector("#urgentAlertSender"),
  urgentAlertSubject: document.querySelector("#urgentAlertSubject"),
  urgentAlertQueue: document.querySelector("#urgentAlertQueue"),
  urgentAlertOpen: document.querySelector("#urgentAlertOpen"),
  urgentAlertConfirm: document.querySelector("#urgentAlertConfirm"),
  toastStack: document.querySelector("#toastStack"),
  liveRegion: document.querySelector("#liveRegion"),
};

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const emptyMonitor = Object.freeze({
  isChecking: false,
  lastSuccessAt: null,
  nextCheckAt: null,
  lastError: null,
  notificationDeliveryError: null,
  totalChecks: 0,
});

let appState = null;
let formDirty = false;
let selectedCommandIndex = 0;
const neteaseTouchedFields = new WeakSet();
const qqTouchedFields = new WeakSet();
const handledIncomingAlertIds = new Set();
const originalDocumentTitle = document.title;
const maximumPendingStrongAlerts = 20;
let pendingStrongAlerts = [];
let titleAlertTimer = null;
let titleAlertPhase = false;
let alertAudioContext = null;
let alertAudioReady = false;
let lastAnnouncedStrongAlertId = null;

async function request(path, options = {}) {
  const method = options.method || "GET";
  const headers = new Headers(options.headers || {});
  if (method !== "GET") headers.set("X-Policy-Watch", "1");
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, { ...options, method, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.diagnosis = data.diagnosis ?? null;
    error.status = response.status;
    throw error;
  }
  return data;
}

function formatDate(value, fallback) {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return dateFormatter.format(date);
}

function exactQuery(settings) {
  const phrase = String(settings.keyword)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return [
    `Gmail · in:anywhere newer_than:${settings.lookbackDays}d "${phrase}"`,
    `QQ · INBOX / SUBJECT OR BODY / ${settings.lookbackDays}d / "${phrase}"`,
    `网易 · INBOX / SUBJECT OR BODY / ${settings.lookbackDays}d / "${phrase}"`,
  ].join("\n");
}

function setButtonState(button, state, label) {
  button.dataset.state = state || "default";
  button.disabled = state === "loading";
  if (label) button.textContent = label;
}

function showToast({ title, message, tone = "error", duration = 7_000 }) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.dataset.tone = tone;
  toast.tabIndex = 0;

  const heading = document.createElement("strong");
  heading.textContent = title;
  const body = document.createElement("span");
  body.textContent = message;
  toast.append(heading, body);
  elements.toastStack.append(toast);

  let timer = window.setTimeout(() => toast.remove(), duration);
  toast.addEventListener("mouseenter", () => window.clearTimeout(timer));
  toast.addEventListener("mouseleave", () => {
    timer = window.setTimeout(() => toast.remove(), 2_500);
  });
  toast.addEventListener("focus", () => window.clearTimeout(timer));
  toast.addEventListener("blur", () => {
    timer = window.setTimeout(() => toast.remove(), 2_500);
  });
}

function announce(message) {
  elements.liveRegion.textContent = "";
  window.setTimeout(() => {
    elements.liveRegion.textContent = message;
  }, 30);
}

function browserNotificationLabel() {
  if (!("Notification" in window)) return "浏览器不支持通知";
  if (Notification.permission === "granted") return "浏览器提醒已允许";
  if (Notification.permission === "denied") return "浏览器提醒被阻止";
  return "启用浏览器提醒";
}

function getProviders(state) {
  return {
    gmail: state.providers?.gmail ?? {
      connected: Boolean(state.connected),
      account: state.account ?? { email: null },
      monitor: state.monitor ?? emptyMonitor,
    },
    netease: state.providers?.netease ?? {
      connected: false,
      account: { emailMasked: null },
      monitor: emptyMonitor,
    },
    qq: state.providers?.qq ?? {
      connected: false,
      account: { emailMasked: null },
      monitor: emptyMonitor,
      accounts: [],
    },
  };
}

function providerLabel(provider) {
  if (provider === "netease") return "网易";
  if (provider === "qq") return "QQ";
  return "Gmail";
}

function normaliseStrongAlert(alert, { test = false } = {}) {
  if (!alert || typeof alert !== "object") return null;
  const id = String(alert.id || "").trim().slice(0, 240);
  if (!id) return null;
  const receivedAt = new Date(alert.receivedAt || "");
  return {
    id,
    provider: ["netease", "qq"].includes(alert.provider) ? alert.provider : "gmail",
    accountLabel: typeof alert.accountLabel === "string"
      ? alert.accountLabel.slice(0, 320)
      : null,
    sender: String(alert.sender || "未知发件人").slice(0, 240),
    subject: String(alert.subject || "（无主题）").slice(0, 500),
    receivedAt: Number.isNaN(receivedAt.getTime()) ? null : receivedAt.toISOString(),
    mailUrl: typeof alert.mailUrl === "string" ? alert.mailUrl.slice(0, 2_000) : null,
    attentionStatus: alert.attentionStatus === "pending" ? "pending" : "acknowledged",
    test: Boolean(test || alert.test),
  };
}

function clearLegacyStrongAlertStorage() {
  try {
    window.localStorage.removeItem("policy-watch-strong-alerts-v1");
    window.localStorage.removeItem("policy-watch-pending-strong-alerts-v1");
  } catch {
    // Legacy browser data is non-authoritative and safe to ignore.
  }
}

function syncStrongAlertsFromState(state) {
  if (!state?.settings?.strongNotifications) {
    pendingStrongAlerts = [];
    renderStrongAlertQueue();
    return;
  }

  const serverAlerts = (state.alerts || [])
    .filter((alert) => alert.attentionStatus === "pending")
    .map((alert) => normaliseStrongAlert(alert))
    .filter(Boolean)
    .slice(0, maximumPendingStrongAlerts);
  const serverById = new Map(serverAlerts.map((alert) => [alert.id, alert]));
  const tests = pendingStrongAlerts.filter((alert) => alert.test);
  const retained = pendingStrongAlerts
    .filter((alert) => !alert.test && serverById.has(alert.id))
    .map((alert) => serverById.get(alert.id));
  const retainedIds = new Set(retained.map((alert) => alert.id));
  const additions = serverAlerts.filter((alert) => !retainedIds.has(alert.id));
  pendingStrongAlerts = [...tests, ...retained, ...additions].slice(
    0,
    maximumPendingStrongAlerts,
  );
  renderStrongAlertQueue();
}

function strongAlertsEnabled() {
  return Boolean(elements.strongAlertsInput.checked);
}

function renderStrongAlertState() {
  const enabled = strongAlertsEnabled();
  elements.strongAlertState.textContent = enabled
    ? alertAudioReady
      ? "已开启 · 声音已激活"
      : "已开启 · 点击测试声音"
    : "已关闭";
  elements.testStrongAlertButton.disabled =
    !enabled || elements.testStrongAlertButton.dataset.state === "loading";
}

function strongAlertDocumentTitle() {
  return `【${pendingStrongAlerts.length} 条新命中】Policy Watch`;
}

function stopTitleAlert() {
  if (titleAlertTimer) window.clearInterval(titleAlertTimer);
  titleAlertTimer = null;
  titleAlertPhase = false;
  document.title = originalDocumentTitle;
}

function startTitleAlert() {
  if (!pendingStrongAlerts.length) {
    stopTitleAlert();
    return;
  }

  document.title = strongAlertDocumentTitle();
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (reducedMotion || titleAlertTimer) return;

  titleAlertTimer = window.setInterval(() => {
    titleAlertPhase = !titleAlertPhase;
    document.title = titleAlertPhase ? originalDocumentTitle : strongAlertDocumentTitle();
  }, 1_000);
}

function renderStrongAlertQueue() {
  const alert = pendingStrongAlerts[0];
  if (!alert) {
    elements.urgentAlert.hidden = true;
    elements.urgentAlertOpen.hidden = true;
    lastAnnouncedStrongAlertId = null;
    stopTitleAlert();
    return;
  }

  elements.urgentAlert.hidden = false;
  elements.urgentAlert.dataset.test = String(alert.test);
  elements.urgentAlertKicker.textContent = alert.test ? "强提醒 · 测试" : "强提醒 · 新命中";
  elements.urgentAlertProvider.textContent = alert.accountLabel
    ? `${providerLabel(alert.provider)} · ${alert.accountLabel}`
    : providerLabel(alert.provider);
  elements.urgentAlertTime.dateTime = alert.receivedAt || "";
  elements.urgentAlertTime.textContent = formatDate(alert.receivedAt, "时间未知");
  elements.urgentAlertSender.textContent = alert.sender;
  elements.urgentAlertSubject.textContent = alert.subject;

  const remaining = pendingStrongAlerts.length - 1;
  elements.urgentAlertQueue.hidden = remaining === 0;
  elements.urgentAlertQueue.textContent = remaining ? `另有 ${remaining} 封待确认` : "";

  const mailUrl = alert.test ? null : safeMailUrl(alert.provider, alert.mailUrl);
  elements.urgentAlertOpen.hidden = !mailUrl;
  if (mailUrl) elements.urgentAlertOpen.href = mailUrl;
  else elements.urgentAlertOpen.removeAttribute("href");

  if (lastAnnouncedStrongAlertId !== alert.id) {
    lastAnnouncedStrongAlertId = alert.id;
    elements.urgentAlertAnnouncement.textContent = "";
    window.setTimeout(() => {
      elements.urgentAlertAnnouncement.textContent = alert.test
        ? "强提醒测试正在显示。"
        : `${providerLabel(alert.provider)} 发现新的 Usage Policy Violation 匹配邮件。`;
    }, 30);
  }
  startTitleAlert();
}

async function primeStrongAlertAudio() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) {
    alertAudioReady = false;
    renderStrongAlertState();
    return false;
  }

  try {
    alertAudioContext ||= new AudioContext();
    if (alertAudioContext.state === "suspended") await alertAudioContext.resume();
    alertAudioReady = alertAudioContext.state === "running";
  } catch {
    alertAudioReady = false;
  }
  renderStrongAlertState();
  return alertAudioReady;
}

async function playStrongAlertSound() {
  if (!(await primeStrongAlertAudio())) return false;
  try {
    const context = alertAudioContext;
    const startAt = context.currentTime + 0.03;
    const notes = [784, 988, 1_318];

    notes.forEach((frequency, index) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const noteStart = startAt + index * 0.22;
      const noteEnd = noteStart + 0.17;
      oscillator.type = "triangle";
      oscillator.frequency.setValueAtTime(frequency, noteStart);
      gain.gain.setValueAtTime(0.0001, noteStart);
      gain.gain.exponentialRampToValueAtTime(0.16, noteStart + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, noteEnd);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(noteStart);
      oscillator.stop(noteEnd + 0.02);
    });
    return true;
  } catch {
    alertAudioReady = false;
    renderStrongAlertState();
    return false;
  }
}

function enqueueStrongAlert(rawAlert, { test = false } = {}) {
  if (
    !test &&
    (!appState?.settings?.strongNotifications || rawAlert?.attentionStatus !== "pending")
  ) {
    return false;
  }
  const alert = normaliseStrongAlert(rawAlert, { test });
  if (!alert) return false;
  if (pendingStrongAlerts.some((item) => item.id === alert.id)) {
    void playStrongAlertSound();
    return true;
  }

  pendingStrongAlerts.push(alert);
  renderStrongAlertQueue();
  void playStrongAlertSound();
  return true;
}

async function acknowledgeStrongAlert() {
  if (!pendingStrongAlerts.length) return;
  const alert = pendingStrongAlerts[0];
  setButtonState(elements.urgentAlertConfirm, "loading", "确认中");
  try {
    if (!alert.test) {
      await request(`/api/alerts/${encodeURIComponent(alert.id)}/acknowledge`, {
        method: "POST",
      });
      const storedAlert = appState?.alerts?.find((item) => item.id === alert.id);
      if (storedAlert) storedAlert.attentionStatus = "acknowledged";
    }
    pendingStrongAlerts = pendingStrongAlerts.filter((item) => item.id !== alert.id);
    renderStrongAlertQueue();
    announce(
      pendingStrongAlerts.length
        ? "已确认，正在显示下一封新命中。"
        : "强提醒已确认。",
    );
  } catch (error) {
    showToast({ title: "提醒尚未确认", message: error.message });
  } finally {
    setButtonState(elements.urgentAlertConfirm, "default", "我已确认");
  }
}

function initialiseStrongAlerts() {
  clearLegacyStrongAlertStorage();
  elements.strongAlertsInput.checked = true;
  pendingStrongAlerts = [];
  renderStrongAlertState();
  renderStrongAlertQueue();
}

function renderAlerts(alerts) {
  elements.alertList.replaceChildren();
  elements.alertCount.textContent = `${alerts.length} 条`;
  elements.alertCountMetric.textContent = String(alerts.length);

  if (!alerts.length) {
    elements.alertList.append(elements.alertsEmpty);
    elements.alertsEmpty.hidden = false;
    return;
  }

  for (const alert of alerts) {
    elements.alertList.append(
      createAlertElement({
        document,
        alert,
        formatDate,
        onRead(id) {
          request(`/api/alerts/${encodeURIComponent(id)}/read`, { method: "POST" }).catch(
            () => undefined,
          );
        },
      }),
    );
  }
}

function renderEvents(events) {
  elements.activityList.replaceChildren();
  if (!events.length) {
    const empty = document.createElement("li");
    empty.className = "activity-empty";
    empty.textContent = "尚无运行记录。";
    elements.activityList.append(empty);
    return;
  }

  for (const event of events.slice(0, 200)) {
    const item = document.createElement("li");
    item.className = "activity-item";
    item.dataset.type = event.type || "check";
    item.dataset.provider = ["netease", "qq"].includes(event.provider) ? event.provider : "gmail";
    const time = document.createElement("time");
    time.dateTime = event.at || "";
    time.textContent = formatDate(event.at, "时间未知");
    const message = document.createElement("p");
    message.textContent = event.message || "监控状态已更新。";
    item.append(time, message);
    elements.activityList.append(item);
  }
}

function renderSettings(settings, force = false) {
  if (!formDirty || force) {
    elements.keywordInput.value = settings.keyword;
    elements.intervalInput.value = String(settings.intervalMinutes);
    elements.lookbackInput.value = String(settings.lookbackDays);
    elements.desktopNotificationsInput.checked = settings.desktopNotifications;
    elements.strongAlertsInput.checked = settings.strongNotifications !== false;
    formDirty = false;
  }
  renderStrongAlertState();
}

function latestDate(values) {
  const dates = values
    .filter(Boolean)
    .map((value) => new Date(value))
    .filter((date) => !Number.isNaN(date.getTime()));
  return dates.length
    ? new Date(Math.max(...dates.map((date) => date.getTime()))).toISOString()
    : null;
}

function earliestDate(values) {
  const dates = values
    .filter(Boolean)
    .map((value) => new Date(value))
    .filter((date) => !Number.isNaN(date.getTime()));
  return dates.length
    ? new Date(Math.min(...dates.map((date) => date.getTime()))).toISOString()
    : null;
}

function renderImapProvider(provider, { accountLabel, list, form, formStatus }) {
  const accounts = Array.isArray(provider.accounts) ? provider.accounts : [];
  accountLabel.textContent = accounts.length
    ? `已连接 ${accounts.length} 个 · 各自独立轮询`
    : "尚未连接 · 最多添加 5 个账号";
  form.hidden = accounts.length >= 5;
  list.replaceChildren();
  for (const account of accounts) {
    const row = document.createElement("article");
    row.className = "netease-account-item";
    row.dataset.accountId = account.id;
    const copy = document.createElement("div");
    copy.className = "netease-account-copy";
    const title = document.createElement("strong");
    title.textContent = account.emailMasked;
    const detail = document.createElement("span");
    detail.textContent = account.monitor?.lastError
      ? account.monitor.lastError
      : account.monitor?.isChecking
        ? "正在只读检查"
        : account.enabled === false
          ? "已暂停"
          : `下次检查 ${formatDate(account.monitor?.nextCheckAt, "正在安排")}`;
    copy.append(title, detail);
    const actions = document.createElement("div");
    actions.className = "netease-account-actions";
    const state = document.createElement("span");
    state.className = "provider-state";
    state.dataset.tone = account.monitor?.lastError
      ? "error"
      : account.monitor?.isChecking
        ? "checking"
        : account.enabled === false ? "idle" : "active";
    state.textContent = account.monitor?.lastError
      ? "需处理"
      : account.monitor?.isChecking
        ? "检查中"
        : account.enabled === false ? "已暂停" : "监控中";
    const toggle = document.createElement("button");
    toggle.className = "text-action";
    toggle.type = "button";
    toggle.dataset.action = "toggle";
    toggle.dataset.accountId = account.id;
    toggle.textContent = account.enabled === false ? "恢复" : "暂停";
    const disconnect = document.createElement("button");
    disconnect.className = "text-action";
    disconnect.type = "button";
    disconnect.dataset.action = "disconnect";
    disconnect.dataset.accountId = account.id;
    disconnect.textContent = "断开";
    actions.append(state, toggle, disconnect);
    row.append(copy, actions);
    list.append(row);
  }
  if (accounts.length) {
    formStatus.textContent = "";
    formStatus.dataset.tone = "default";
  }
}

function renderProviderConnectionState(providers) {
  const gmail = providers.gmail;
  const gmailChecking = Boolean(gmail.monitor?.isChecking);
  elements.gmailProviderAccount.textContent = gmail.connected
    ? gmail.account.email
    : appState.allowedEmail
      ? `限定账号 · ${appState.allowedEmail}`
      : "尚未连接 · 可选择任意 Gmail";
  elements.gmailProviderStatus.textContent = gmailChecking
    ? "检查中"
    : gmail.monitor?.lastError ? "需处理" : gmail.connected ? "已连接" : "未连接";
  elements.gmailProviderStatus.dataset.tone = gmail.monitor?.lastError
    ? "error"
    : gmailChecking ? "checking" : gmail.connected ? "active" : "idle";
  elements.disconnectButton.hidden = !gmail.connected;

  renderImapProvider(providers.qq, {
    accountLabel: elements.qqProviderAccount,
    list: elements.qqAccountList,
    form: elements.qqConnectForm,
    formStatus: elements.qqFormStatus,
  });
  renderImapProvider(providers.netease, {
    accountLabel: elements.neteaseProviderAccount,
    list: elements.neteaseAccountList,
    form: elements.neteaseConnectForm,
    formStatus: elements.neteaseFormStatus,
  });
}

function render(state, { forceForm = false } = {}) {
  appState = state;
  const { configReady, settings, alerts, events } = state;
  const providers = getProviders(state);
  const neteaseAccounts = Array.isArray(providers.netease.accounts)
    ? providers.netease.accounts
    : [];
  const qqAccounts = Array.isArray(providers.qq.accounts)
    ? providers.qq.accounts
    : [];
  const entries = [providers.gmail, ...qqAccounts, ...neteaseAccounts];
  const connectedEntries = entries.filter((provider) => provider.connected);
  const anyConnected = connectedEntries.length > 0;
  const checking = connectedEntries.some((provider) => provider.monitor?.isChecking);
  const failingEntries = connectedEntries.filter((provider) => provider.monitor?.lastError);
  const healthyEntries = connectedEntries.filter((provider) => !provider.monitor?.lastError);
  const active = anyConnected && settings.monitoringEnabled && healthyEntries.length > 0;

  state.anyConnected = anyConnected;
  elements.configBanner.hidden = configReady;
  elements.connectButton.hidden = providers.gmail.connected;
  elements.checkButton.disabled = !anyConnected || checking;
  elements.monitorToggle.disabled = !anyConnected;
  elements.monitorToggle.setAttribute("aria-checked", String(settings.monitoringEnabled));
  elements.monitorToggleText.textContent = settings.monitoringEnabled ? "监控开启" : "监控暂停";

  const gmailAccount = providers.gmail.connected
    ? providers.gmail.account.email
    : state.allowedEmail || "待连接";
  const qqAccount = providers.qq.connected ? `${qqAccounts.length} 个账号` : "待连接";
  const neteaseAccount = providers.netease.connected
    ? `${neteaseAccounts.length} 个账号`
    : "待连接";
  elements.accountLine.textContent = `Gmail · ${gmailAccount} · QQ · ${qqAccount} · 网易 · ${neteaseAccount}`;
  elements.connectedAccount.textContent = connectedEntries.length
    ? [
        providers.gmail.connected ? "Gmail" : null,
        providers.qq.connected ? `QQ × ${qqAccounts.length}` : null,
        providers.netease.connected ? `网易 × ${neteaseAccounts.length}` : null,
      ].filter(Boolean).join(" + ")
    : "未连接";

  if (checking) {
    elements.navStatus.dataset.tone = "checking";
    elements.navStatusText.textContent = "检查中";
    elements.readoutState.textContent = "正在查询";
    elements.runtimeSummary.textContent = "正在分别只读查询已连接邮箱，请稍候。";
  } else if (failingEntries.length && healthyEntries.length) {
    elements.navStatus.dataset.tone = "error";
    elements.navStatusText.textContent = "部分异常";
    elements.readoutState.textContent = "部分运行";
    elements.runtimeSummary.textContent = "一个邮箱需要处理，另一个邮箱仍在后台正常监控。";
  } else if (failingEntries.length) {
    elements.navStatus.dataset.tone = "error";
    elements.navStatusText.textContent = "需处理";
    elements.readoutState.textContent = "检查失败";
    elements.runtimeSummary.textContent = failingEntries
      .map((provider) => provider.monitor.lastError)
      .join(" ");
  } else if (active) {
    elements.navStatus.dataset.tone = "active";
    elements.navStatusText.textContent = "监控中";
    elements.readoutState.textContent = "后台运行";
    elements.runtimeSummary.textContent = `每 ${settings.intervalMinutes} 分钟分别检查一次，重复邮件不会再次提醒。`;
  } else if (anyConnected) {
    elements.navStatus.dataset.tone = "idle";
    elements.navStatusText.textContent = "已暂停";
    elements.readoutState.textContent = "监控暂停";
    elements.runtimeSummary.textContent = "邮箱仍已连接，恢复开关即可继续检查。";
  } else {
    elements.navStatus.dataset.tone = "idle";
    elements.navStatusText.textContent = "未连接";
    elements.readoutState.textContent = "等待连接";
    elements.runtimeSummary.textContent = configReady
      ? "连接 Gmail、QQ 或网易邮箱后开始后台检查。"
      : "先完成 Google OAuth 配置，或直接连接 QQ/网易邮箱。";
  }

  elements.queryPreview.textContent = exactQuery(settings);
  elements.intervalMetric.textContent = `${settings.intervalMinutes} 分钟`;
  elements.checkCountMetric.textContent = String(
    entries.reduce((total, provider) => total + (provider.monitor?.totalChecks || 0), 0),
  );
  elements.lastSuccess.textContent = formatDate(
    latestDate(entries.map((provider) => provider.monitor?.lastSuccessAt)),
    "尚未检查",
  );
  elements.nextCheck.textContent = settings.monitoringEnabled
    ? formatDate(
        earliestDate(connectedEntries.map((provider) => provider.monitor?.nextCheckAt)),
        anyConnected ? "正在安排" : "连接后安排",
      )
    : "已暂停";

  const browserLabel = browserNotificationLabel();
  elements.notificationButton.textContent = browserLabel;
  elements.notificationButton.disabled = browserLabel === "浏览器不支持通知";
  const deliveryFailed = connectedEntries.some(
    (provider) => provider.monitor?.notificationDeliveryError,
  );
  elements.notificationState.textContent = deliveryFailed
    ? `Windows 发送失败 · ${browserLabel}`
    : settings.desktopNotifications
      ? `Windows 已开启 · ${browserLabel}`
      : `Windows 已关闭 · ${browserLabel}`;

  elements.setupPanel.hidden = configReady && providers.gmail.connected;
  elements.lowerGrid.classList.toggle("is-single", elements.setupPanel.hidden);

  renderProviderConnectionState(providers);
  renderSettings(settings, forceForm);
  syncStrongAlertsFromState(state);
  renderAlerts(alerts);
  renderEvents(events);
  updateCommandAvailability();
  elements.appShell.setAttribute("aria-busy", "false");
}

async function refreshStatus(options) {
  const state = await request("/api/status");
  render(state, options);
  return state;
}

async function runCheck() {
  if (!appState?.anyConnected) {
    showToast({ title: "还未连接邮箱", message: "先连接 Gmail、QQ 或网易邮箱，再执行检查。" });
    return;
  }
  setButtonState(elements.checkButton, "loading", "检查中");
  try {
    const result = await request("/api/check", { method: "POST" });
    render(result.state);
    for (const alert of result.newAlerts || []) handleIncomingAlert(alert);
    if (result.partialFailure) {
      const failed = Object.entries(result.providers || {})
        .filter(([, value]) => !value.ok)
        .map(([provider]) => providerLabel(provider))
        .join("、");
      showToast({
        title: "部分邮箱检查失败",
        message: `${failed || "一个邮箱"}需要处理，其他邮箱已完成检查。`,
      });
    }
    announce(
      result.newAlerts.length
        ? `发现 ${result.newAlerts.length} 封新邮件。`
        : "检查完成，没有新匹配。",
    );
  } catch (error) {
    setButtonState(elements.checkButton, "error", "重试检查");
    showToast({ title: "邮箱检查失败", message: error.message });
    await refreshStatus().catch(() => undefined);
    return;
  }
  setButtonState(elements.checkButton, "default", "检查全部");
}

function validateKeyword() {
  const keyword = elements.keywordInput.value.trim();
  const valid = keyword.length >= 3 && keyword.length <= 200;
  elements.keywordInput.setAttribute("aria-invalid", String(!valid));
  elements.keywordHelp.dataset.tone = valid ? "default" : "error";
  elements.keywordHelp.textContent = valid
      ? "所有邮箱都会在主题和正文中搜索完整短语。"
    : "短语需要 3–200 个字符。请补全后再保存。";
  return valid;
}

function renderConnectionDiagnosis(container, diagnosis) {
  container.replaceChildren();
  if (!diagnosis || typeof diagnosis !== "object") {
    container.hidden = true;
    return;
  }
  const title = document.createElement("strong");
  title.textContent = diagnosis.title || "连接失败";
  const list = document.createElement("ol");
  for (const step of Array.isArray(diagnosis.steps) ? diagnosis.steps : []) {
    const item = document.createElement("li");
    item.textContent = String(step).slice(0, 300);
    list.append(item);
  }
  container.append(title, list);
  try {
    const url = new URL(diagnosis.helpUrl);
    const official = ["service.mail.qq.com", "help.mail.163.com", "support.google.com", "developers.google.com"].includes(url.hostname);
    if (url.protocol === "https:" && official) {
      const link = document.createElement("a");
      link.className = "text-link";
      link.href = url.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "查看官方解决教程";
      container.append(link);
    }
  } catch {
    // Invalid links are intentionally omitted.
  }
  container.hidden = false;
}

function validateQqForm({ focusFirst = false, force = false } = {}) {
  const email = elements.qqEmailInput.value.trim();
  const code = elements.qqCodeInput.value.trim();
  const emailValid = /^[1-9][0-9]{4,11}@qq\.com$/i.test(email);
  const codeValid = /^[A-Za-z0-9]{16}$/.test(code);
  if (force || qqTouchedFields.has(elements.qqEmailInput)) {
    elements.qqEmailInput.setAttribute("aria-invalid", String(!emailValid));
    elements.qqEmailHelp.dataset.tone = emailValid ? "default" : "error";
    elements.qqEmailHelp.textContent = emailValid
      ? "请输入数字 QQ 邮箱地址。"
      : "邮箱地址无效，例如 123456@qq.com。";
  }
  if (force || qqTouchedFields.has(elements.qqCodeInput)) {
    elements.qqCodeInput.setAttribute("aria-invalid", String(!codeValid));
    elements.qqCodeHelp.dataset.tone = codeValid ? "default" : "error";
    elements.qqCodeHelp.textContent = codeValid
      ? "不是 QQ 密码；授权码不会回显。"
      : "请输入 QQ 邮箱生成的 16 位客户端授权码。";
  }
  if (focusFirst && !emailValid) elements.qqEmailInput.focus();
  else if (focusFirst && !codeValid) elements.qqCodeInput.focus();
  return emailValid && codeValid;
}

function validateNeteaseForm({ focusFirst = false, force = false } = {}) {
  const email = elements.neteaseEmailInput.value.trim();
  const code = elements.neteaseCodeInput.value.trim();
  const emailValid = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(163\.com|126\.com|yeah\.net)$/i.test(email);
  const codeValid = /^[A-Za-z0-9]{16}$/.test(code);

  if (force || neteaseTouchedFields.has(elements.neteaseEmailInput)) {
    elements.neteaseEmailInput.setAttribute("aria-invalid", String(!emailValid));
    elements.neteaseEmailHelp.dataset.tone = emailValid ? "default" : "error";
    elements.neteaseEmailHelp.textContent = emailValid
      ? "支持 @163.com、@126.com 和 @yeah.net。"
      : "请输入有效的网易邮箱地址。";
  }
  if (force || neteaseTouchedFields.has(elements.neteaseCodeInput)) {
    elements.neteaseCodeInput.setAttribute("aria-invalid", String(!codeValid));
    elements.neteaseCodeHelp.dataset.tone = codeValid ? "default" : "error";
    elements.neteaseCodeHelp.textContent = codeValid
      ? "不是邮箱登录密码；授权码不会回显。"
      : "授权码无效。请输入网易生成的 16 位英文字母或数字。";
  }

  if (focusFirst && !emailValid) elements.neteaseEmailInput.focus();
  else if (focusFirst && !codeValid) elements.neteaseCodeInput.focus();
  return emailValid && codeValid;
}

async function connectNetease(event) {
  event?.preventDefault();
  neteaseTouchedFields.add(elements.neteaseEmailInput);
  neteaseTouchedFields.add(elements.neteaseCodeInput);
  if (!validateNeteaseForm({ focusFirst: true, force: true })) return;

  const payload = {
    email: elements.neteaseEmailInput.value.trim(),
    authorizationCode: elements.neteaseCodeInput.value.trim(),
  };
  elements.neteaseCodeInput.value = "";
  elements.neteaseConnectForm.setAttribute("aria-busy", "true");
  elements.neteaseFormStatus.textContent = "正在验证只读 IMAP 连接…";
  elements.neteaseFormStatus.dataset.tone = "default";
  renderConnectionDiagnosis(elements.neteaseDiagnosis, null);
  setButtonState(elements.neteaseConnectButton, "loading", "验证中");

  try {
    const state = await request("/api/netease/connect", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    elements.neteaseEmailInput.value = "";
    render(state);
    announce("网易邮箱已连接，后台监控即将开始。首次命中会正常提醒。");
  } catch (error) {
    elements.neteaseFormStatus.textContent = error.message;
    elements.neteaseFormStatus.dataset.tone = "error";
    setButtonState(elements.neteaseConnectButton, "error", "重试连接");
    renderConnectionDiagnosis(elements.neteaseDiagnosis, error.diagnosis);
    showToast({ title: "网易邮箱没有连接", message: error.message });
  } finally {
    payload.authorizationCode = "";
    elements.neteaseCodeInput.value = "";
    elements.neteaseConnectForm.setAttribute("aria-busy", "false");
    window.setTimeout(
      () => setButtonState(elements.neteaseConnectButton, "default", "添加网易邮箱"),
      1_500,
    );
  }
}

async function connectQq(event) {
  event?.preventDefault();
  qqTouchedFields.add(elements.qqEmailInput);
  qqTouchedFields.add(elements.qqCodeInput);
  if (!validateQqForm({ focusFirst: true, force: true })) return;
  const payload = {
    email: elements.qqEmailInput.value.trim(),
    authorizationCode: elements.qqCodeInput.value.trim(),
  };
  elements.qqCodeInput.value = "";
  elements.qqConnectForm.setAttribute("aria-busy", "true");
  elements.qqFormStatus.textContent = "正在验证只读 IMAP 连接…";
  elements.qqFormStatus.dataset.tone = "default";
  renderConnectionDiagnosis(elements.qqDiagnosis, null);
  setButtonState(elements.qqConnectButton, "loading", "验证中");
  try {
    const state = await request("/api/qq/connect", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    elements.qqEmailInput.value = "";
    render(state);
    announce("QQ 邮箱已连接，后台监控即将开始。");
  } catch (error) {
    elements.qqFormStatus.textContent = error.message;
    elements.qqFormStatus.dataset.tone = "error";
    renderConnectionDiagnosis(elements.qqDiagnosis, error.diagnosis);
    setButtonState(elements.qqConnectButton, "error", "重试连接");
    showToast({ title: "QQ 邮箱没有连接", message: error.message });
  } finally {
    payload.authorizationCode = "";
    elements.qqCodeInput.value = "";
    elements.qqConnectForm.setAttribute("aria-busy", "false");
    window.setTimeout(
      () => setButtonState(elements.qqConnectButton, "default", "添加 QQ 邮箱"),
      1_500,
    );
  }
}

async function saveSettings(event) {
  event?.preventDefault();
  if (!validateKeyword()) {
    elements.keywordInput.focus();
    return;
  }

  setButtonState(elements.saveButton, "loading", "保存中");
  try {
    const state = await request("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        keyword: elements.keywordInput.value.trim(),
        intervalMinutes: Number(elements.intervalInput.value),
        lookbackDays: Number(elements.lookbackInput.value),
        monitoringEnabled: appState.settings.monitoringEnabled,
        desktopNotifications: elements.desktopNotificationsInput.checked,
        strongNotifications: elements.strongAlertsInput.checked,
      }),
    });
    formDirty = false;
    render(state, { forceForm: true });
    setButtonState(elements.saveButton, "success", "已保存");
    announce("监控设置已保存。");
    window.setTimeout(() => setButtonState(elements.saveButton, "default", "保存设置"), 1_500);
  } catch (error) {
    setButtonState(elements.saveButton, "error", "保存失败");
    showToast({ title: "设置没有保存", message: error.message });
  }
}

async function toggleMonitor() {
  if (!appState?.anyConnected) return;
  const previous = appState.settings.monitoringEnabled;
  appState.settings.monitoringEnabled = !previous;
  render(appState);
  try {
    const state = await request("/api/settings", {
      method: "POST",
      body: JSON.stringify({ ...appState.settings }),
    });
    render(state);
    announce(state.settings.monitoringEnabled ? "监控已开启。" : "监控已暂停。");
  } catch (error) {
    appState.settings.monitoringEnabled = previous;
    render(appState);
    showToast({ title: "监控状态没有改变", message: error.message });
  }
}

async function enableBrowserNotifications() {
  if (!("Notification" in window)) {
    showToast({ title: "浏览器不支持通知", message: "Windows 后台通知仍可正常工作。" });
    return;
  }
  const permission = await Notification.requestPermission();
  elements.notificationButton.textContent = browserNotificationLabel();
  if (permission === "denied") {
    showToast({
      title: "浏览器通知被阻止",
      message: "可在浏览器的网站权限中重新允许；Windows 后台通知不受影响。",
    });
  } else if (permission === "granted") {
    announce("浏览器提醒已允许。");
  }
  render(appState);
}

function sendBrowserNotification(alert, { test = false } = {}) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const notification = new Notification(test ? "强提醒测试" : "发现 Usage Policy Violation", {
      body: `${providerLabel(alert.provider)} · ${formatDate(alert.receivedAt, "时间未知")}\n${alert.sender}\n${alert.subject}`.slice(0, 480),
      tag: test ? "policy-watch-strong-test" : `policy-watch-${alert.id}`,
      renotify: false,
    });
    notification.addEventListener("click", () => {
      const url = safeMailUrl(alert.provider, alert.mailUrl);
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      notification.close();
    });
  } catch {
    // The fixed in-page alert remains available if browser notifications fail.
  }
}

function handleIncomingAlert(alert) {
  const id = String(alert?.id || "");
  if (!id || handledIncomingAlertIds.has(id)) return false;
  handledIncomingAlertIds.add(id);
  if (handledIncomingAlertIds.size > 500) {
    const oldest = handledIncomingAlertIds.values().next().value;
    handledIncomingAlertIds.delete(oldest);
  }

  sendBrowserNotification(alert);
  const strongAlertShown = enqueueStrongAlert(alert);
  if (!strongAlertShown) {
    showToast({
      title: `${providerLabel(alert.provider)} 发现新匹配邮件`,
      message: `${alert.sender} · ${alert.subject}`,
      tone: "alert",
      duration: 12_000,
    });
  }
  return true;
}

async function testStrongAlert() {
  if (!strongAlertsEnabled()) return;
  setButtonState(elements.testStrongAlertButton, "loading", "发送中");
  renderStrongAlertState();

  const testAlert = {
    id: `test:${Date.now()}`,
    provider: "gmail",
    sender: "Policy Watch 本地测试",
    subject: "【测试提醒】Usage Policy Violation（不是真实邮件）",
    receivedAt: new Date().toISOString(),
    mailUrl: null,
  };
  enqueueStrongAlert(testAlert, { test: true });
  sendBrowserNotification(testAlert, { test: true });

  try {
    await request("/api/notifications/test", { method: "POST" });
    setButtonState(elements.testStrongAlertButton, "success", "测试已发起");
    announce("强提醒测试已发起；测试记录不会写入命中历史。" );
  } catch (error) {
    setButtonState(elements.testStrongAlertButton, "error", "测试失败");
    showToast({ title: "Windows 强提醒未能发起", message: error.message });
  }

  window.setTimeout(() => {
    setButtonState(elements.testStrongAlertButton, "default", "测试强提醒");
    renderStrongAlertState();
  }, 2_000);
}

async function disconnectGmail() {
  elements.disconnectButton.disabled = true;
  try {
    const state = await request("/api/disconnect", { method: "POST" });
    render(state, { forceForm: true });
    announce("本地 Gmail 连接已断开；历史去重记录已保留。 ");
  } catch (error) {
    showToast({ title: "无法断开 Gmail", message: error.message });
  } finally {
    elements.disconnectButton.disabled = false;
  }
}

async function disconnectNetease(accountId, button) {
  button.disabled = true;
  try {
    const state = await request(`/api/netease/accounts/${encodeURIComponent(accountId)}/disconnect`, {
      method: "POST",
    });
    render(state);
    announce("这个网易邮箱已断开；历史去重记录已保留。");
  } catch (error) {
    showToast({ title: "无法断开网易邮箱", message: error.message });
  } finally {
    button.disabled = false;
  }
}

async function toggleNetease(accountId, button) {
  button.disabled = true;
  const account = appState?.providers?.netease?.accounts?.find((item) => item.id === accountId);
  try {
    const state = await request(`/api/netease/accounts/${encodeURIComponent(accountId)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled: account?.enabled === false }),
    });
    render(state);
  } catch (error) {
    showToast({ title: "网易监控状态没有改变", message: error.message });
  } finally {
    button.disabled = false;
  }
}

async function disconnectQq(accountId, button) {
  button.disabled = true;
  try {
    const state = await request(`/api/qq/accounts/${encodeURIComponent(accountId)}/disconnect`, {
      method: "POST",
    });
    render(state);
    announce("这个 QQ 邮箱已断开；历史去重记录已保留。");
  } catch (error) {
    showToast({ title: "无法断开 QQ 邮箱", message: error.message });
  } finally {
    button.disabled = false;
  }
}

async function toggleQq(accountId, button) {
  button.disabled = true;
  const account = appState?.providers?.qq?.accounts?.find((item) => item.id === accountId);
  try {
    const state = await request(`/api/qq/accounts/${encodeURIComponent(accountId)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled: account?.enabled === false }),
    });
    render(state);
  } catch (error) {
    showToast({ title: "QQ 监控状态没有改变", message: error.message });
  } finally {
    button.disabled = false;
  }
}

function visibleCommandButtons() {
  return [...elements.commandList.querySelectorAll("button:not([hidden]):not(:disabled)")];
}

function selectCommand(index) {
  const buttons = visibleCommandButtons();
  if (!buttons.length) return;
  selectedCommandIndex = (index + buttons.length) % buttons.length;
  buttons.forEach((button, buttonIndex) => {
    button.setAttribute("aria-selected", String(buttonIndex === selectedCommandIndex));
  });
  buttons[selectedCommandIndex].scrollIntoView({ block: "nearest" });
}

function updateCommandAvailability() {
  const providers = appState ? getProviders(appState) : null;
  const buttons = [...elements.commandList.querySelectorAll("button")];
  for (const button of buttons) {
    if (button.dataset.command === "connect") {
      button.hidden = Boolean(providers?.gmail.connected);
    }
    if (button.dataset.command === "connect-netease") {
      button.hidden = (providers?.netease.accounts?.length ?? 0) >= 5;
    }
    if (button.dataset.command === "connect-qq") {
      button.hidden = (providers?.qq.accounts?.length ?? 0) >= 5;
    }
    if (["check", "toggle-monitor"].includes(button.dataset.command)) {
      button.disabled = !appState?.anyConnected;
    }
    if (button.dataset.command === "test-strong-alert") {
      button.disabled = !strongAlertsEnabled();
    }
  }
  selectCommand(0);
}

function openCommandDialog() {
  if (elements.commandDialog.open) return;
  elements.commandDialog.showModal();
  elements.commandInput.value = "";
  updateCommandAvailability();
  filterCommands();
  elements.commandInput.focus();
}

function closeCommandDialog() {
  if (elements.commandDialog.open) elements.commandDialog.close();
}

async function executeCommand(command) {
  closeCommandDialog();
  if (command === "check") return runCheck();
  if (command === "toggle-monitor") return toggleMonitor();
  if (command === "notifications") return enableBrowserNotifications();
  if (command === "test-strong-alert") return testStrongAlert();
  if (command === "connect") {
    window.location.href = "/auth/google";
    return;
  }
  if (command === "connect-netease") {
    elements.neteaseEmailInput.scrollIntoView({ behavior: "smooth", block: "center" });
    elements.neteaseEmailInput.focus({ preventScroll: true });
    return;
  }
  if (command === "connect-qq") {
    elements.qqEmailInput.scrollIntoView({ behavior: "smooth", block: "center" });
    elements.qqEmailInput.focus({ preventScroll: true });
    return;
  }
  if (command === "focus-keyword") {
    elements.keywordInput.scrollIntoView({ behavior: "smooth", block: "center" });
    elements.keywordInput.focus({ preventScroll: true });
  }
}

function filterCommands() {
  const query = elements.commandInput.value.trim().toLocaleLowerCase("zh-CN");
  const providers = appState ? getProviders(appState) : null;
  for (const button of elements.commandList.querySelectorAll("button")) {
    const unavailable =
      (button.dataset.command === "connect" && providers?.gmail.connected) ||
      (button.dataset.command === "connect-netease" && (providers?.netease.accounts?.length ?? 0) >= 5) ||
      (button.dataset.command === "connect-qq" && (providers?.qq.accounts?.length ?? 0) >= 5);
    button.hidden = unavailable || !button.textContent.toLocaleLowerCase("zh-CN").includes(query);
  }
  selectCommand(0);
}

function handleAuthResult() {
  const url = new URL(window.location.href);
  const result = url.searchParams.get("auth");
  if (!result) return;
  url.searchParams.delete("auth");
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);

  const messages = {
    "missing-config": ["OAuth 尚未配置", "先按页面中的首次配置步骤填写 .env。"],
    "invalid-state": ["授权请求已失效", "请重新点击“连接 Gmail”发起授权。"],
    "wrong-account": ["账号不匹配", "只能连接页面指定的 Gmail 账号。"],
    "oauth-failed": ["Gmail 授权失败", "请确认 Gmail API、测试用户和 OAuth 凭据设置正确。"],
  };
  if (messages[result]) {
    showToast({ title: messages[result][0], message: messages[result][1] });
  }
}

function connectEventStream() {
  const stream = new EventSource("/api/events");
  stream.addEventListener("status", () => refreshStatus().catch(() => undefined));
  stream.addEventListener("alert", (event) => {
    try {
      const alert = JSON.parse(event.data);
      handleIncomingAlert(alert);
      refreshStatus().then(() => announce("发现一封新的匹配邮件。" )).catch(() => undefined);
    } catch {
      refreshStatus().catch(() => undefined);
    }
  });
  stream.addEventListener("failure", (event) => {
    try {
      const failure = JSON.parse(event.data);
      showToast({
        title: `${providerLabel(failure.provider)} 监控需要处理`,
        message: failure.message,
      });
    } catch {
      showToast({ title: "邮箱监控需要处理", message: "打开运行记录查看详细状态。" });
    }
    refreshStatus().catch(() => undefined);
  });
}

elements.checkButton.addEventListener("click", runCheck);
elements.settingsForm.addEventListener("submit", saveSettings);
elements.neteaseConnectForm.addEventListener("submit", connectNetease);
elements.qqConnectForm.addEventListener("submit", connectQq);
elements.monitorToggle.addEventListener("click", toggleMonitor);
elements.notificationButton.addEventListener("click", enableBrowserNotifications);
elements.testStrongAlertButton.addEventListener("click", testStrongAlert);
elements.urgentAlertConfirm.addEventListener("click", acknowledgeStrongAlert);
elements.disconnectButton.addEventListener("click", disconnectGmail);
elements.neteaseAccountList.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-account-id]");
  if (!button || button.disabled) return;
  if (button.dataset.action === "disconnect") {
    void disconnectNetease(button.dataset.accountId, button);
  } else if (button.dataset.action === "toggle") {
    void toggleNetease(button.dataset.accountId, button);
  }
});
elements.qqAccountList.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-account-id]");
  if (!button || button.disabled) return;
  if (button.dataset.action === "disconnect") {
    void disconnectQq(button.dataset.accountId, button);
  } else if (button.dataset.action === "toggle") {
    void toggleQq(button.dataset.accountId, button);
  }
});
elements.commandTrigger.addEventListener("click", openCommandDialog);

for (const control of elements.settingsForm.querySelectorAll("input, select")) {
  control.addEventListener("input", () => {
    formDirty = true;
    if (control === elements.keywordInput) validateKeyword();
  });
  control.addEventListener("change", () => {
    formDirty = true;
  });
}

elements.strongAlertsInput.addEventListener("change", () => {
  renderStrongAlertState();
  updateCommandAvailability();
});

for (const control of [elements.neteaseEmailInput, elements.neteaseCodeInput]) {
  control.addEventListener("blur", () => {
    if (neteaseTouchedFields.has(control)) validateNeteaseForm();
  });
  control.addEventListener("input", () => {
    neteaseTouchedFields.add(control);
    validateNeteaseForm();
  });
}

for (const control of [elements.qqEmailInput, elements.qqCodeInput]) {
  control.addEventListener("blur", () => {
    if (qqTouchedFields.has(control)) validateQqForm();
  });
  control.addEventListener("input", () => {
    qqTouchedFields.add(control);
    validateQqForm();
  });
}

elements.commandInput.addEventListener("input", filterCommands);
elements.commandList.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-command]");
  if (button && !button.disabled) executeCommand(button.dataset.command);
});
elements.commandDialog.addEventListener("click", (event) => {
  if (event.target === elements.commandDialog) closeCommandDialog();
});
elements.commandDialog.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown") {
    event.preventDefault();
    selectCommand(selectedCommandIndex + 1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    selectCommand(selectedCommandIndex - 1);
  } else if (event.key === "Enter" && event.target === elements.commandInput) {
    event.preventDefault();
    const button = visibleCommandButtons()[selectedCommandIndex];
    if (button) executeCommand(button.dataset.command);
  }
});

window.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "k") {
    event.preventDefault();
    openCommandDialog();
  }
});

window.addEventListener("beforeunload", () => {
  elements.neteaseCodeInput.value = "";
  elements.qqCodeInput.value = "";
  if (titleAlertTimer) window.clearInterval(titleAlertTimer);
});

elements.neteaseCodeInput.value = "";
elements.qqCodeInput.value = "";
initialiseStrongAlerts();
window.addEventListener("pointerdown", () => void primeStrongAlertAudio(), {
  capture: true,
  once: true,
});
window.addEventListener("keydown", () => void primeStrongAlertAudio(), {
  capture: true,
  once: true,
});
try {
  await refreshStatus({ forceForm: true });
  handleAuthResult();
  connectEventStream();
  requestAnimationFrame(() => document.body.classList.add("is-ready"));
} catch (error) {
  elements.appShell.setAttribute("aria-busy", "false");
  document.body.classList.add("is-ready");
  showToast({
    title: "无法连接本地服务",
    message: "确认 Node.js 服务仍在运行，然后刷新页面。",
  });
}

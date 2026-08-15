import crypto from "node:crypto";
import { appendEvent } from "./store.js";

export function classifyNeteaseError(error) {
  const code = String(error?.code || "").toUpperCase();
  const lower = String(error?.message || "").toLowerCase();
  if (
    code.includes("AUTH") ||
    lower.includes("authentication failed") ||
    lower.includes("login failed") ||
    lower.includes("invalid credentials")
  ) {
    return {
      key: "netease-auth",
      fatal: true,
      message: "163 邮箱授权码无效或 IMAP 权限未开启。请生成新的客户端授权码后重新连接。",
    };
  }
  if (code === "NETEASE_READONLY_REQUIRED") {
    return {
      key: "netease-readonly",
      fatal: true,
      message: "163 邮箱服务器没有确认只读访问，监控已停止以保护邮件状态。",
    };
  }
  if (code.includes("RATE") || lower.includes("too many") || lower.includes("rate limit")) {
    return {
      key: "netease-rate-limit",
      fatal: false,
      message: "163 邮箱暂时限制了登录频率。监控会降低检查频率后重试。",
    };
  }
  if (
    ["ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "ETIMEDOUT", "CONNECT_TIMEOUT"].includes(code) ||
    lower.includes("network") ||
    lower.includes("socket") ||
    lower.includes("timeout")
  ) {
    return {
      key: "netease-network",
      fatal: false,
      message: "暂时无法连接 163 邮箱。监控会在后台自动重试。",
    };
  }
  return {
    key: `netease-${code.toLowerCase() || "unknown"}`,
    fatal: false,
    message: "163 邮箱检查失败。请查看网页中的运行记录后重试。",
  };
}

export class NeteaseMonitor {
  constructor({ store, netease, notifier, hub, now = () => new Date(), random = Math.random }) {
    this.store = store;
    this.netease = netease;
    this.notifier = notifier;
    this.hub = hub;
    this.now = now;
    this.random = random;
    this.timers = new Map();
    this.runningAccounts = new Set();
    this.authBlockedAccounts = new Set();
    this.provider = "netease";
  }

  accounts(state = this.store.snapshot()) {
    const accounts = state.providers.netease.accounts ?? [];
    if (accounts.length) return accounts;
    const legacy = state.providers.netease.account;
    if (!legacy?.emailMasked || !this.netease.hasCredentials()) return [];
    return [{
      id: this.netease.getAccountFingerprint?.() || "legacy",
      emailMasked: legacy.emailMasked,
      connectedAt: legacy.connectedAt,
      enabled: true,
      monitor: state.providers.netease.monitor,
      legacy: true,
    }];
  }

  account(state, accountId) {
    return this.accounts(state).find((item) => item.id === accountId) ?? null;
  }

  monitorFor(draft, accountId) {
    const account = draft.providers.netease.accounts?.find((item) => item.id === accountId);
    return account?.monitor ?? draft.providers.netease.monitor;
  }

  isConnected() {
    return this.accounts().some(
      (account) => account.enabled !== false && this.netease.hasCredentials(account.id === "legacy" ? null : account.id),
    );
  }

  async start({ immediate = false } = {}) {
    const state = this.store.snapshot();
    const active = this.accounts(state).filter(
      (account) =>
        state.settings.monitoringEnabled &&
        account.enabled !== false &&
        this.netease.hasCredentials(account.id === "legacy" ? null : account.id) &&
        !this.authBlockedAccounts.has(account.id),
    );
    const activeIds = new Set(active.map((account) => account.id));
    for (const id of this.timers.keys()) {
      if (!activeIds.has(id)) await this.stop(id);
    }
    await Promise.all(active.map((account, index) =>
      this.schedule(
        account.id,
        immediate ? 800 + index * 1_500 : state.settings.intervalMinutes * 60_000 + index * 1_500,
      ),
    ));
  }

  async stop(accountId = null) {
    const ids = accountId ? [accountId] : [...new Set([
      ...this.timers.keys(),
      ...this.accounts().map((account) => account.id),
    ])];
    for (const id of ids) {
      const timer = this.timers.get(id);
      if (timer) clearTimeout(timer);
      this.timers.delete(id);
    }
    await this.store.update((draft) => {
      for (const id of ids) {
        const monitor = this.monitorFor(draft, id);
        monitor.nextCheckAt = null;
        monitor.isChecking = false;
      }
    });
  }

  async reschedule({ immediate = false } = {}) {
    await this.stop();
    await this.start({ immediate });
  }

  async resumeAfterAuth(accountId = null) {
    if (accountId) this.authBlockedAccounts.delete(accountId);
    else this.authBlockedAccounts.clear();
    if (accountId) {
      await this.stop(accountId);
      const state = this.store.snapshot();
      const account = this.account(state, accountId);
      if (
        state.settings.monitoringEnabled &&
        account?.enabled !== false &&
        this.netease.hasCredentials(accountId)
      ) {
        await this.schedule(accountId, 800);
      }
    } else {
      await this.reschedule({ immediate: true });
    }
  }

  async schedule(accountId, delayMs) {
    const existing = this.timers.get(accountId);
    if (existing) clearTimeout(existing);
    const nextCheckAt = new Date(this.now().getTime() + delayMs).toISOString();
    await this.store.update((draft) => {
      this.monitorFor(draft, accountId).nextCheckAt = nextCheckAt;
    });
    const timer = setTimeout(() => {
      this.checkAccount(accountId, { source: "schedule" }).catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    this.timers.set(accountId, timer);
  }

  async checkNow({ source = "manual", accountId = null } = {}) {
    const active = this.accounts().filter((account) =>
      (!accountId || account.id === accountId) &&
      account.enabled !== false &&
      this.netease.hasCredentials(account.id === "legacy" ? null : account.id),
    );
    if (!active.length) {
      const error = new Error("请先连接 163 邮箱。");
      error.code = "NETEASE_NOT_CONNECTED";
      throw error;
    }
    const settled = await Promise.allSettled(
      active.map((account) => this.checkAccount(account.id, { source })),
    );
    const newAlerts = settled.flatMap((result) =>
      result.status === "fulfilled" ? result.value.newAlerts ?? [] : [],
    );
    const failures = settled.filter((result) => result.status === "rejected");
    if (failures.length === settled.length) throw failures[0].reason;
    return {
      skipped: settled.every((result) => result.status === "fulfilled" && result.value.skipped),
      newAlerts,
      partialFailure: failures.length > 0,
    };
  }

  async checkAccount(accountId, { source = "manual" } = {}) {
    if (this.runningAccounts.has(accountId)) {
      return { skipped: true, reason: "already-running", newAlerts: [] };
    }
    const account = this.account(this.store.snapshot(), accountId);
    if (!account || account.enabled === false || !this.netease.hasCredentials(accountId === "legacy" ? null : accountId)) {
      const error = new Error("请先连接 163 邮箱。");
      error.code = "NETEASE_NOT_CONNECTED";
      throw error;
    }

    this.runningAccounts.add(accountId);
    const existing = this.timers.get(accountId);
    if (existing) clearTimeout(existing);
    this.timers.delete(accountId);
    const startedAt = this.now().toISOString();
    await this.store.update((draft) => {
      const monitor = this.monitorFor(draft, accountId);
      monitor.isChecking = true;
      monitor.lastCheckAt = startedAt;
      monitor.nextCheckAt = null;
      monitor.totalChecks += 1;
    });
    this.hub.emit("status", { provider: "netease", accountId, phase: "checking", at: startedAt });

    let failure;
    let newAlerts = [];
    try {
      const stateBefore = this.store.snapshot();
      const currentAccount = this.account(stateBefore, accountId);
      const monitorBefore = currentAccount?.monitor ?? stateBefore.providers.netease.monitor;
      const messages = await this.netease.listMatchingMessages(
        stateBefore.settings.keyword,
        stateBefore.settings.lookbackDays,
        accountId === "legacy" ? null : accountId,
      );
      const seen = new Set(stateBefore.seenMessageKeys);
      const freshMessages = messages.filter((message) => !seen.has(message.id));
      const completedAt = this.now().toISOString();
      const recovered = Boolean(monitorBefore.errorKey);
      const accountLabel = currentAccount?.emailMasked || "163 邮箱";

      newAlerts = freshMessages.map((message) => ({
        id: message.id,
        sourceId: message.sourceId,
        provider: "netease",
        accountId: accountId === "legacy" ? null : accountId,
        accountLabel,
        threadId: null,
        messageId: message.messageId,
        sender: message.sender,
        subject: message.subject,
        receivedAt: message.receivedAt,
        mailUrl: message.mailUrl,
        keyword: stateBefore.settings.keyword,
        createdAt: completedAt,
        read: false,
        attentionStatus: stateBefore.settings.strongNotifications ? "pending" : "acknowledged",
        notificationStatus: stateBefore.settings.desktopNotifications ? "pending" : "disabled",
        notifiedAt: null,
      }));

      await this.store.update((draft) => {
        draft.seenMessageKeys.push(...messages.map((message) => message.id));
        draft.seenMessageKeys = Array.from(new Set(draft.seenMessageKeys)).slice(-10_000);
        draft.alerts.unshift(...newAlerts);
        draft.alerts = draft.alerts.slice(0, 400);
        const monitor = this.monitorFor(draft, accountId);
        monitor.baselineReady = true;
        monitor.isChecking = false;
        monitor.lastSuccessAt = completedAt;
        monitor.lastError = null;
        monitor.errorKey = null;
        monitor.failureCount = 0;
        if (recovered) appendEvent(draft, {
          id: crypto.randomUUID(), provider: "netease", type: "recovered", at: completedAt,
          message: `${accountLabel} 连接已恢复，监控继续运行。`,
        });
        appendEvent(draft, {
          id: crypto.randomUUID(), provider: "netease", type: newAlerts.length ? "match" : "check",
          at: completedAt,
          message: newAlerts.length
            ? `${accountLabel} 发现 ${newAlerts.length} 封新匹配邮件。`
            : `${accountLabel} 检查完成，没有新匹配。`,
          source: `${source}:${accountId}`,
        });
      });

      this.authBlockedAccounts.delete(accountId);
      await this.deliverPendingNotifications(stateBefore, newAlerts, completedAt, accountId);
      for (const alert of newAlerts) this.hub.emit("alert", alert);
      this.hub.emit("status", { provider: "netease", accountId, phase: "idle", at: completedAt, newAlerts: newAlerts.length });
    } catch (error) {
      failure = classifyNeteaseError(error);
      const failedAt = this.now().toISOString();
      const before = this.store.snapshot();
      const failedAccount = this.account(before, accountId);
      const beforeMonitor = failedAccount?.monitor ?? before.providers.netease.monitor;
      const accountLabel = failedAccount?.emailMasked || "163 邮箱";
      const isNewFailure = beforeMonitor.errorKey !== failure.key;
      if (failure.fatal) this.authBlockedAccounts.add(accountId);
      await this.store.update((draft) => {
        const monitor = this.monitorFor(draft, accountId);
        monitor.isChecking = false;
        monitor.lastError = failure.message;
        monitor.errorKey = failure.key;
        monitor.failureCount += 1;
        if (isNewFailure) appendEvent(draft, {
          id: crypto.randomUUID(), provider: "netease", type: "error", at: failedAt,
          message: `${accountLabel}：${failure.message}`,
        });
      });
      if (isNewFailure) {
        try { await this.notifier.notifyFailure(failure.message, accountLabel); } catch {}
        this.hub.emit("failure", { provider: "netease", accountId, at: failedAt, message: `${accountLabel}：${failure.message}` });
      }
    } finally {
      this.runningAccounts.delete(accountId);
      const state = this.store.snapshot();
      const currentAccount = this.account(state, accountId);
      const monitor = currentAccount?.monitor ?? state.providers.netease.monitor;
      if (
        state.settings.monitoringEnabled && currentAccount?.enabled !== false &&
        this.netease.hasCredentials(accountId === "legacy" ? null : accountId) &&
        !this.authBlockedAccounts.has(accountId)
      ) {
        const baseDelay = state.settings.intervalMinutes * 60_000;
        const backoff = failure
          ? Math.min(60 * 60_000, baseDelay * 2 ** Math.min(4, monitor.failureCount))
          : baseDelay;
        await this.schedule(accountId, backoff + (failure ? Math.floor(this.random() * 15_000) : 0));
      } else {
        await this.store.update((draft) => {
          const target = this.monitorFor(draft, accountId);
          target.nextCheckAt = null;
          target.isChecking = false;
        });
      }
    }
    if (failure) {
      const error = new Error(failure.message);
      error.code = failure.key;
      throw error;
    }
    return { skipped: false, newAlerts };
  }

  async deliverPendingNotifications(stateBefore, newAlerts, completedAt, accountId) {
    if (!stateBefore.settings.desktopNotifications) return;
    const candidates = new Map();
    for (const alert of stateBefore.alerts) {
      const belongsToAccount = alert.accountId
        ? alert.accountId === accountId
        : alert.id.includes(`netease:${accountId}:`) || accountId === "legacy";
      if (alert.provider === "netease" && belongsToAccount && alert.notificationStatus === "pending") {
        candidates.set(alert.id, alert);
      }
    }
    for (const alert of newAlerts) candidates.set(alert.id, alert);
    if (!candidates.size) return;
    const deliveredIds = new Set();
    let deliveryFailed = false;
    for (const alert of candidates.values()) {
      try {
        if (await this.notifier.notifyAlert(alert, { strong: stateBefore.settings.strongNotifications })) {
          deliveredIds.add(alert.id);
        } else deliveryFailed = true;
      } catch { deliveryFailed = true; }
    }
    await this.store.update((draft) => {
      const monitor = this.monitorFor(draft, accountId);
      const hadDeliveryError = Boolean(monitor.notificationDeliveryError);
      for (const alert of draft.alerts) {
        if (deliveredIds.has(alert.id)) {
          alert.notificationStatus = "notified";
          alert.notifiedAt = completedAt;
        }
      }
      monitor.notificationDeliveryError = deliveryFailed
        ? "Windows 通知未送达，将在下次检查时重试。"
        : null;
      if (deliveryFailed && !hadDeliveryError) appendEvent(draft, {
        id: crypto.randomUUID(), provider: "netease", type: "error", at: completedAt,
        message: monitor.notificationDeliveryError,
      });
    });
  }
}

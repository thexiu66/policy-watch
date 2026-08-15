import crypto from "node:crypto";
import { appendEvent } from "./store.js";

export function buildGmailQuery(keyword, lookbackDays) {
  const phrase = String(keyword)
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  const days = Math.min(30, Math.max(1, Number.parseInt(lookbackDays, 10) || 7));
  return `in:anywhere newer_than:${days}d "${phrase}"`;
}

function gmailErrorReasons(error) {
  const candidates = [
    ...(Array.isArray(error?.response?.data?.error?.errors)
      ? error.response.data.error.errors
      : []),
    ...(Array.isArray(error?.errors) ? error.errors : []),
  ];
  return new Set(
    candidates
      .map((item) => String(item?.reason || "").toLowerCase())
      .filter(Boolean),
  );
}

export function classifyGmailError(error) {
  const status = Number(error?.response?.status || error?.code);
  const rawMessage = String(error?.message || "Unknown Gmail error");
  const lower = rawMessage.toLowerCase();
  const reasons = gmailErrorReasons(error);
  const rateLimited =
    status === 429 ||
    reasons.has("ratelimitexceeded") ||
    reasons.has("userratelimitexceeded") ||
    reasons.has("dailylimitexceeded");

  if (rateLimited) {
    return {
      key: "gmail-rate-limit",
      fatal: false,
      message: "Gmail API 暂时限制了请求。监控会自动降低检查频率后重试。",
    };
  }
  if (
    status === 401 ||
    reasons.has("autherror") ||
    reasons.has("insufficientpermissions") ||
    lower.includes("invalid_grant") ||
    lower.includes("invalid credentials")
  ) {
    return {
      key: "gmail-auth",
      fatal: true,
      message: "Gmail 授权已失效或权限不足。请重新连接指定账号。",
    };
  }
  if (
    status >= 500 ||
    lower.includes("network") ||
    lower.includes("fetch") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("enetunreach") ||
    lower.includes("etimedout") ||
    lower.includes("timeout")
  ) {
    return {
      key: "gmail-network",
      fatal: false,
      message: "暂时无法连接 Gmail。监控会在后台自动重试。",
    };
  }
  return {
    key: `gmail-${status || "unknown"}`,
    fatal: false,
    message: "Gmail 检查失败。请查看网页中的运行记录后重试。",
  };
}

export class GmailMonitor {
  constructor({ store, gmail, notifier, hub, now = () => new Date(), random = Math.random }) {
    this.store = store;
    this.gmail = gmail;
    this.notifier = notifier;
    this.hub = hub;
    this.now = now;
    this.random = random;
    this.timer = null;
    this.running = false;
    this.authBlocked = false;
    this.provider = "gmail";
  }

  isConnected() {
    const state = this.store.snapshot();
    return Boolean(
      state.providers.gmail.account.email && this.gmail.hasCredentials(),
    );
  }

  async start({ immediate = false } = {}) {
    const state = this.store.snapshot();
    if (
      !state.settings.monitoringEnabled ||
      !this.isConnected() ||
      this.authBlocked
    ) {
      await this.stop();
      return;
    }
    await this.schedule(immediate ? 800 : state.settings.intervalMinutes * 60_000);
  }

  async stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.store.update((draft) => {
      draft.providers.gmail.monitor.nextCheckAt = null;
      draft.providers.gmail.monitor.isChecking = false;
    });
  }

  async reschedule({ immediate = false } = {}) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.start({ immediate });
  }

  async resumeAfterAuth() {
    this.authBlocked = false;
    await this.reschedule({ immediate: true });
  }

  async schedule(delayMs) {
    if (this.timer) clearTimeout(this.timer);
    const nextCheckAt = new Date(this.now().getTime() + delayMs).toISOString();
    await this.store.update((draft) => {
      draft.providers.gmail.monitor.nextCheckAt = nextCheckAt;
    });
    this.timer = setTimeout(() => {
      this.checkNow({ source: "schedule" }).catch(() => undefined);
    }, delayMs);
  }

  async checkNow({ source = "manual" } = {}) {
    if (this.running) return { skipped: true, reason: "already-running", newAlerts: [] };
    if (!this.isConnected()) {
      const error = new Error("请先连接 Gmail 账号。");
      error.code = "GMAIL_NOT_CONNECTED";
      throw error;
    }

    this.running = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const startedAt = this.now().toISOString();
    await this.store.update((draft) => {
      const monitor = draft.providers.gmail.monitor;
      monitor.isChecking = true;
      monitor.lastCheckAt = startedAt;
      monitor.nextCheckAt = null;
      monitor.totalChecks += 1;
    });
    this.hub.emit("status", { provider: "gmail", phase: "checking", at: startedAt });

    let failure;
    let newAlerts = [];

    try {
      const stateBefore = this.store.snapshot();
      const query = buildGmailQuery(
        stateBefore.settings.keyword,
        stateBefore.settings.lookbackDays,
      );
      const messages = await this.gmail.listMatchingMessages(query);
      const seen = new Set(stateBefore.seenMessageKeys);
      const freshMessages = messages.filter(
        (message) => !seen.has(`gmail:${message.id}`),
      );
      const completedAt = this.now().toISOString();
      const recovered = Boolean(
        stateBefore.providers.gmail.monitor.errorKey,
      );

      newAlerts = freshMessages.map((message) => ({
        id: `gmail:${message.id}`,
        sourceId: message.id,
        provider: "gmail",
        threadId: message.threadId,
        messageId: null,
        sender: message.sender,
        subject: message.subject,
        receivedAt: message.receivedAt,
        mailUrl: message.gmailUrl,
        keyword: stateBefore.settings.keyword,
        createdAt: completedAt,
        read: false,
        attentionStatus: stateBefore.settings.strongNotifications
          ? "pending"
          : "acknowledged",
        notificationStatus: stateBefore.settings.desktopNotifications
          ? "pending"
          : "disabled",
        notifiedAt: null,
      }));

      await this.store.update((draft) => {
        draft.seenMessageKeys.push(
          ...messages.map((message) => `gmail:${message.id}`),
        );
        draft.seenMessageKeys = Array.from(
          new Set(draft.seenMessageKeys),
        ).slice(-10_000);
        draft.alerts.unshift(...newAlerts);
        draft.alerts = draft.alerts.slice(0, 400);
        const monitor = draft.providers.gmail.monitor;
        monitor.baselineReady = true;
        monitor.isChecking = false;
        monitor.lastSuccessAt = completedAt;
        monitor.lastError = null;
        monitor.errorKey = null;
        monitor.failureCount = 0;

        if (recovered) {
          appendEvent(draft, {
            id: crypto.randomUUID(),
            provider: "gmail",
            type: "recovered",
            at: completedAt,
            message: "Gmail 连接已恢复，监控继续运行。",
          });
        }
        appendEvent(draft, {
          id: crypto.randomUUID(),
          provider: "gmail",
          type: newAlerts.length ? "match" : "check",
          at: completedAt,
          message: newAlerts.length
            ? `Gmail 发现 ${newAlerts.length} 封新匹配邮件。`
            : "Gmail 检查完成，没有新匹配。",
          source,
        });
      });

      this.authBlocked = false;
      await this.deliverPendingNotifications(stateBefore, newAlerts, completedAt);

      for (const alert of newAlerts) this.hub.emit("alert", alert);
      this.hub.emit("status", {
        provider: "gmail",
        phase: "idle",
        at: completedAt,
        newAlerts: newAlerts.length,
      });
    } catch (error) {
      failure = classifyGmailError(error);
      const failedAt = this.now().toISOString();
      const stateBeforeFailure = this.store.snapshot();
      const isNewFailure =
        stateBeforeFailure.providers.gmail.monitor.errorKey !== failure.key;
      this.authBlocked = failure.fatal;

      await this.store.update((draft) => {
        const monitor = draft.providers.gmail.monitor;
        monitor.isChecking = false;
        monitor.lastError = failure.message;
        monitor.errorKey = failure.key;
        monitor.failureCount += 1;
        if (isNewFailure) {
          appendEvent(draft, {
            id: crypto.randomUUID(),
            provider: "gmail",
            type: "error",
            at: failedAt,
            message: failure.message,
          });
        }
      });

      if (isNewFailure) {
        try {
          await this.notifier.notifyFailure(failure.message, "Gmail");
        } catch {
          // A desktop-notification failure must not replace the Gmail failure.
        }
        this.hub.emit("failure", {
          provider: "gmail",
          at: failedAt,
          message: failure.message,
        });
      }
    } finally {
      this.running = false;
      const state = this.store.snapshot();
      const monitor = state.providers.gmail.monitor;
      if (
        state.settings.monitoringEnabled &&
        this.isConnected() &&
        !this.authBlocked
      ) {
        const baseDelay = state.settings.intervalMinutes * 60_000;
        const backoff = failure
          ? Math.min(
              60 * 60_000,
              baseDelay * 2 ** Math.min(4, monitor.failureCount),
            )
          : baseDelay;
        const jitter = failure ? Math.floor(this.random() * 15_000) : 0;
        await this.schedule(backoff + jitter);
      } else {
        await this.store.update((draft) => {
          draft.providers.gmail.monitor.nextCheckAt = null;
          draft.providers.gmail.monitor.isChecking = false;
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

  async deliverPendingNotifications(stateBefore, newAlerts, completedAt) {
    if (!stateBefore.settings.desktopNotifications) return;
    const candidates = new Map();
    for (const alert of stateBefore.alerts) {
      if (alert.provider === "gmail" && alert.notificationStatus === "pending") {
        candidates.set(alert.id, alert);
      }
    }
    for (const alert of newAlerts) candidates.set(alert.id, alert);
    if (!candidates.size) return;

    const deliveredIds = new Set();
    let deliveryFailed = false;
    for (const alert of candidates.values()) {
      try {
        if (
          await this.notifier.notifyAlert(alert, {
            strong: stateBefore.settings.strongNotifications,
          })
        ) {
          deliveredIds.add(alert.id);
        } else {
          deliveryFailed = true;
        }
      } catch {
        deliveryFailed = true;
      }
    }

    await this.store.update((draft) => {
      const monitor = draft.providers.gmail.monitor;
      const hadDeliveryError = Boolean(monitor.notificationDeliveryError);
      for (const alert of draft.alerts) {
        if (deliveredIds.has(alert.id)) {
          alert.notificationStatus = "notified";
          alert.notifiedAt = completedAt;
        }
      }
      monitor.notificationDeliveryError = deliveryFailed
        ? "Windows 通知未送达，将在下次 Gmail 检查时重试。"
        : null;
      if (deliveryFailed && !hadDeliveryError) {
        appendEvent(draft, {
          id: crypto.randomUUID(),
          provider: "gmail",
          type: "error",
          at: completedAt,
          message: monitor.notificationDeliveryError,
        });
      } else if (!deliveryFailed && hadDeliveryError) {
        appendEvent(draft, {
          id: crypto.randomUUID(),
          provider: "gmail",
          type: "recovered",
          at: completedAt,
          message: "Gmail 的 Windows 通知发送已恢复。",
        });
      }
    });
  }
}

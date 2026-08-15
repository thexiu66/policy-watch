import crypto from "node:crypto";
import path from "node:path";
import express from "express";
import helmet from "helmet";
import { oauthConfigured } from "./config.js";
import { diagnoseImapConnection } from "./connection-diagnostics.js";
import { appendEvent, createMonitorState } from "./store.js";

function base64Url(buffer) {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function createPkcePair() {
  const verifier = base64Url(crypto.randomBytes(48));
  const challenge = base64Url(
    crypto.createHash("sha256").update(verifier).digest(),
  );
  return { verifier, challenge };
}

function parseCookies(rawCookie = "") {
  return Object.fromEntries(
    rawCookie
      .split(";")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => {
        const separator = item.indexOf("=");
        if (separator < 0) return [item, ""];
        return [
          decodeURIComponent(item.slice(0, separator)),
          decodeURIComponent(item.slice(separator + 1)),
        ];
      }),
  );
}

function isLocalHostname(rawHost) {
  if (!rawHost) return false;
  const host = rawHost.toLowerCase();
  return (
    host === "localhost" ||
    host.startsWith("localhost:") ||
    host === "127.0.0.1" ||
    host.startsWith("127.0.0.1:") ||
    host === "[::1]" ||
    host.startsWith("[::1]:")
  );
}

function describeOAuthFailure(error) {
  const responseData = error?.response?.data;
  const rawDetail =
    responseData?.error_description ||
    responseData?.error?.message ||
    responseData?.error ||
    error?.message ||
    "Unknown Google OAuth error";

  return String(rawDetail)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/((?:code|state|code_verifier)=)[^&\s]+/gi, "$1[redacted]")
    .trim()
    .slice(0, 320);
}

function validateSettings(body, current) {
  const keyword = String(body.keyword ?? current.keyword).trim();
  const intervalMinutes = Number.parseInt(
    body.intervalMinutes ?? current.intervalMinutes,
    10,
  );
  const lookbackDays = Number.parseInt(
    body.lookbackDays ?? current.lookbackDays,
    10,
  );

  if (keyword.length < 3 || keyword.length > 200) {
    throw new Error("监控短语需要 3–200 个字符。");
  }
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 60) {
    throw new Error("检查间隔需要设为 1–60 分钟。");
  }
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 30) {
    throw new Error("回看范围需要设为 1–30 天。");
  }

  return {
    keyword,
    intervalMinutes,
    lookbackDays,
    monitoringEnabled:
      typeof body.monitoringEnabled === "boolean"
        ? body.monitoringEnabled
        : current.monitoringEnabled,
    desktopNotifications:
      typeof body.desktopNotifications === "boolean"
        ? body.desktopNotifications
        : current.desktopNotifications,
    strongNotifications:
      typeof body.strongNotifications === "boolean"
        ? body.strongNotifications
        : current.strongNotifications,
  };
}

function publicAlert(alert) {
  return {
    id: alert.id,
    provider: alert.provider,
    accountId: alert.accountId,
    accountLabel: alert.accountLabel,
    sender: alert.sender,
    subject: alert.subject,
    receivedAt: alert.receivedAt,
    mailUrl: alert.mailUrl,
    createdAt: alert.createdAt,
    read: alert.read,
    attentionStatus: alert.attentionStatus,
  };
}

function publicState(appConfig, store, gmail, netease, qq) {
  const state = store.snapshot();
  const gmailState = state.providers.gmail;
  const neteaseState = state.providers.netease;
  const qqState = state.providers.qq;
  const gmailConnected = Boolean(
    gmail.hasCredentials() && gmailState.account.email &&
    (!appConfig.allowedEmail || gmailState.account.email === appConfig.allowedEmail),
  );
  const neteaseConnected = Boolean(
    netease?.hasCredentials?.() && (neteaseState.accounts?.length || neteaseState.account.emailMasked),
  );
  const neteaseAccounts = (neteaseState.accounts ?? []).map((account) => ({
    id: account.id,
    emailMasked: account.emailMasked,
    connectedAt: account.connectedAt,
    enabled: account.enabled,
    connected: Boolean(netease?.hasCredentials?.(account.id)),
    monitor: account.monitor,
  }));
  const qqConnected = Boolean(
    qq?.hasCredentials?.() && (qqState.accounts?.length || qqState.account.emailMasked),
  );
  const qqAccounts = (qqState.accounts ?? []).map((account) => ({
    id: account.id,
    emailMasked: account.emailMasked,
    connectedAt: account.connectedAt,
    enabled: account.enabled,
    connected: Boolean(qq?.hasCredentials?.(account.id)),
    monitor: account.monitor,
  }));

  return {
    configReady: oauthConfigured(appConfig),
    connected: gmailConnected,
    anyConnected: gmailConnected || neteaseConnected || qqConnected,
    allowedEmail: appConfig.allowedEmail,
    settings: state.settings,
    account: gmailState.account,
    monitor: gmailState.monitor,
    providers: {
      gmail: {
        connected: gmailConnected,
        account: gmailState.account,
        monitor: gmailState.monitor,
      },
      netease: {
        connected: neteaseConnected,
        account: {
          emailMasked: neteaseState.account.emailMasked,
          connectedAt: neteaseState.account.connectedAt,
        },
        monitor: neteaseState.monitor,
        accounts: neteaseAccounts,
      },
      qq: {
        connected: qqConnected,
        account: {
          emailMasked: qqState.account.emailMasked,
          connectedAt: qqState.account.connectedAt,
        },
        monitor: qqState.monitor,
        accounts: qqAccounts,
      },
    },
    alerts: state.alerts.map(publicAlert),
    events: state.events,
  };
}

export function createApp({
  appConfig,
  store,
  gmail,
  netease,
  qq,
  monitor,
  notifier,
  hub,
  requestShutdown,
}) {
  const app = express();
  const oauthTransactions = new Map();
  let neteaseConnectInFlight = false;
  let qqConnectInFlight = false;
  let notificationTestInFlight = false;

  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use((request, response, next) => {
    if (!isLocalHostname(request.headers.host)) {
      return response.status(403).json({ error: "This service only accepts local requests." });
    }
    next();
  });
  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'", "https://accounts.google.com"],
        },
      },
      referrerPolicy: { policy: "no-referrer" },
    }),
  );
  app.use(express.json({ limit: "16kb" }));
  app.use("/api", (request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });

  app.use((request, response, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return next();
    if (request.get("X-Policy-Watch") !== "1") {
      return response.status(403).json({ error: "Missing local request marker." });
    }
    const origin = request.get("Origin");
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (!isLocalHostname(parsed.host)) throw new Error("Non-local origin");
      } catch {
        return response.status(403).json({ error: "Untrusted request origin." });
      }
    }
    next();
  });

  app.get("/api/status", (request, response) => {
    response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.get("/api/events", (request, response) => {
    hub.attach(request, response);
  });

  if (typeof requestShutdown === "function") {
    app.post("/api/system/shutdown", (request, response) => {
      response.status(202).json({ accepted: true });
      setTimeout(() => requestShutdown("local-api"), 50);
    });
  }

  app.get("/auth/google", (request, response) => {
    if (!oauthConfigured(appConfig)) return response.redirect("/?auth=missing-config");

    for (const [key, transaction] of oauthTransactions) {
      if (Date.now() - transaction.createdAt > 10 * 60_000) oauthTransactions.delete(key);
    }
    const state = base64Url(crypto.randomBytes(32));
    const { verifier, challenge } = createPkcePair();
    oauthTransactions.set(state, { verifier, createdAt: Date.now() });
    response.setHeader(
      "Set-Cookie",
      `oauth_state=${encodeURIComponent(state)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`,
    );
    response.redirect(gmail.createAuthorizationUrl({ state, codeChallenge: challenge }));
  });

  const handleGoogleCallback = async (request, response) => {
    const cookies = parseCookies(request.headers.cookie);
    const state = String(request.query.state || "");
    const transaction = oauthTransactions.get(state);
    oauthTransactions.delete(state);
    response.setHeader(
      "Set-Cookie",
      "oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
    );

    if (
      !state ||
      !transaction ||
      cookies.oauth_state !== state ||
      typeof request.query.code !== "string"
    ) {
      return response.redirect("/?auth=invalid-state");
    }

    try {
      const profile = await gmail.exchangeCode({
        code: request.query.code,
        codeVerifier: transaction.verifier,
      });
      const connectedAt = new Date().toISOString();
      await store.update((draft) => {
        const gmailState = draft.providers.gmail;
        gmailState.account.email = String(profile.emailAddress).toLowerCase();
        gmailState.account.connectedAt = connectedAt;
        gmailState.monitor.lastError = null;
        gmailState.monitor.errorKey = null;
        gmailState.monitor.failureCount = 0;
      });
      await monitor.resumeAfterAuth("gmail");
      return response.redirect("/?auth=connected");
    } catch (error) {
      const code = error.code === "WRONG_GMAIL_ACCOUNT" ? "wrong-account" : "oauth-failed";
      if (code === "oauth-failed") {
        const detail = describeOAuthFailure(error);
        const failedAt = new Date().toISOString();
        await store.update((draft) => {
          const gmailMonitor = draft.providers.gmail.monitor;
          const message = `Gmail 授权失败：${detail}`;
          const isNewFailure = gmailMonitor.lastError !== message;
          gmailMonitor.lastError = message;
          gmailMonitor.errorKey = "oauth-callback";
          gmailMonitor.failureCount += 1;
          if (isNewFailure) {
            appendEvent(draft, {
              id: crypto.randomUUID(),
              provider: "gmail",
              type: "error",
              at: failedAt,
              message,
            });
          }
        });
        console.error(`Google OAuth callback failed: ${detail}`);
      }
      return response.redirect(`/?auth=${code}`);
    }
  };

  app.get("/auth/google/callback", handleGoogleCallback);
  app.get("/", (request, response, next) => {
    const isOAuthCallback =
      "code" in request.query || "state" in request.query || "error" in request.query;
    if (!isOAuthCallback) return next();
    return handleGoogleCallback(request, response);
  });

  app.post("/api/settings", async (request, response) => {
    try {
      const before = store.snapshot();
      const settings = validateSettings(request.body ?? {}, before.settings);
      const queryChanged =
        settings.keyword !== before.settings.keyword ||
        settings.lookbackDays !== before.settings.lookbackDays;

      await store.update((draft) => {
        draft.settings = settings;
        if (!settings.strongNotifications) {
          for (const alert of draft.alerts) {
            if (alert.attentionStatus === "pending") {
              alert.attentionStatus = "acknowledged";
            }
          }
        }
      });
      await monitor.reschedule({ immediate: queryChanged && settings.monitoringEnabled });
      response.json(publicState(appConfig, store, gmail, netease, qq));
    } catch (error) {
      response.status(400).json({ error: error.message });
    }
  });

  app.post("/api/check", async (request, response) => {
    try {
      const result = await monitor.checkNow({ source: "manual" });
      response.json({ ...result, state: publicState(appConfig, store, gmail, netease, qq) });
    } catch (error) {
      const status = [
        "GMAIL_NOT_CONNECTED",
        "NETEASE_NOT_CONNECTED",
        "QQ_NOT_CONNECTED",
        "NO_MAILBOX_CONNECTED",
      ].includes(error.code)
        ? 409
        : 502;
      response.status(status).json({ error: error.message });
    }
  });

  app.post("/api/notifications/test", async (request, response) => {
    if (!notifier?.notifyTestAlert) {
      return response.status(503).json({ error: "Windows 强提醒当前不可用。" });
    }
    if (notificationTestInFlight) {
      return response.status(409).json({ error: "强提醒测试正在发送，请稍候。" });
    }

    notificationTestInFlight = true;
    try {
      const delivered = await notifier.notifyTestAlert();
      if (!delivered) {
        return response.status(503).json({
          error: "Windows 强提醒未能发起，请检查系统通知、勿扰模式和声音设置。",
        });
      }
      return response.json({ ok: true });
    } catch {
      return response.status(503).json({
        error: "Windows 强提醒未能发起，请检查系统通知、勿扰模式和声音设置。",
      });
    } finally {
      notificationTestInFlight = false;
    }
  });

  app.post("/api/disconnect", async (request, response) => {
    await (monitor.stopProvider?.("gmail") ?? monitor.stop());
    await gmail.disconnectLocal();
    await store.update((draft) => {
      draft.providers.gmail.account = { email: null, connectedAt: null };
      draft.providers.gmail.monitor = createMonitorState();
    });
    response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.post("/api/netease/connect", async (request, response) => {
    if (!netease?.connect) {
      return response.status(503).json({ error: "163 邮箱客户端尚未启用。" });
    }
    if (neteaseConnectInFlight) {
      return response.status(409).json({ error: "163 邮箱正在验证，请稍候。" });
    }
    neteaseConnectInFlight = true;
    try {
      const requestedEmail = String(request.body?.email || "").trim().toLowerCase();
      const requestedId = requestedEmail
        ? crypto.createHash("sha256").update(requestedEmail).digest("hex").slice(0, 16)
        : "";
      const existingAccounts = store.snapshot().providers.netease.accounts ?? [];
      if (existingAccounts.length >= 5 && !existingAccounts.some((item) => item.id === requestedId)) {
        return response.status(409).json({ error: "最多同时监控 5 个网易邮箱。" });
      }
      const account = await netease.connect(request.body ?? {});
      const connectedAt = new Date().toISOString();
      await store.update((draft) => {
        const provider = draft.providers.netease;
        provider.accounts ||= [];
        const existing = provider.accounts.find((item) => item.id === account.id);
        if (existing) {
          existing.emailMasked = account.emailMasked;
          existing.connectedAt = connectedAt;
          existing.enabled = true;
          existing.monitor.lastError = null;
          existing.monitor.errorKey = null;
          existing.monitor.failureCount = 0;
        } else {
          provider.accounts.push({
            id: account.id,
            emailMasked: account.emailMasked,
            connectedAt,
            enabled: true,
            monitor: createMonitorState(),
          });
        }
        provider.account.emailMasked = provider.accounts[0].emailMasked;
        provider.account.connectedAt = provider.accounts[0].connectedAt;
        appendEvent(draft, {
          id: crypto.randomUUID(),
          provider: "netease",
          type: "recovered",
          at: connectedAt,
          message: `${account.emailMasked} 已通过只读 IMAP 验证。`,
        });
      });
      await monitor.resumeAfterAuth("netease", account.id);
      return response.json(publicState(appConfig, store, gmail, netease, qq));
    } catch (error) {
      const failure = diagnoseImapConnection(error, "netease");
      return response.status(failure.status).json({
        error: failure.diagnosis.title,
        diagnosis: failure.diagnosis,
      });
    } finally {
      neteaseConnectInFlight = false;
    }
  });

  app.post("/api/netease/accounts/:id/disconnect", async (request, response) => {
    const accountId = String(request.params.id || "");
    const before = store.snapshot();
    const exists = before.providers.netease.accounts?.some((item) => item.id === accountId);
    if (!exists) return response.status(404).json({ error: "找不到这个网易邮箱。" });
    await (monitor.stopProvider?.("netease", accountId) ?? Promise.resolve());
    await netease?.disconnectLocal?.(accountId);
    await store.update((draft) => {
      const provider = draft.providers.netease;
      provider.accounts = (provider.accounts ?? []).filter((item) => item.id !== accountId);
      provider.account = provider.accounts[0]
        ? {
            emailMasked: provider.accounts[0].emailMasked,
            connectedAt: provider.accounts[0].connectedAt,
          }
        : { emailMasked: null, connectedAt: null };
    });
    response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.post("/api/netease/accounts/:id/toggle", async (request, response) => {
    const accountId = String(request.params.id || "");
    let found = false;
    let enabled = false;
    await store.update((draft) => {
      const account = draft.providers.netease.accounts?.find((item) => item.id === accountId);
      if (!account) return;
      found = true;
      account.enabled = typeof request.body?.enabled === "boolean"
        ? request.body.enabled
        : !account.enabled;
      enabled = account.enabled;
      if (!enabled) {
        account.monitor.nextCheckAt = null;
        account.monitor.isChecking = false;
      }
    });
    if (!found) return response.status(404).json({ error: "找不到这个网易邮箱。" });
    if (enabled) await monitor.resumeAfterAuth("netease", accountId);
    else await monitor.stopProvider("netease", accountId);
    return response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.post("/api/netease/disconnect", async (request, response) => {
    const accounts = store.snapshot().providers.netease.accounts ?? [];
    await (monitor.stopProvider?.("netease") ?? Promise.resolve());
    await netease?.disconnectLocal?.();
    await store.update((draft) => {
      draft.providers.netease.account = { emailMasked: null, connectedAt: null };
      draft.providers.netease.monitor = createMonitorState();
      draft.providers.netease.accounts = [];
    });
    response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.post("/api/qq/connect", async (request, response) => {
    if (!qq?.connect) {
      return response.status(503).json({ error: "QQ 邮箱客户端尚未启用。" });
    }
    if (qqConnectInFlight) {
      return response.status(409).json({ error: "QQ 邮箱正在验证，请稍候。" });
    }
    qqConnectInFlight = true;
    try {
      const requestedEmail = String(request.body?.email || "").trim().toLowerCase();
      const requestedId = requestedEmail
        ? crypto.createHash("sha256").update(requestedEmail).digest("hex").slice(0, 16)
        : "";
      const existingAccounts = store.snapshot().providers.qq.accounts ?? [];
      if (existingAccounts.length >= 5 && !existingAccounts.some((item) => item.id === requestedId)) {
        return response.status(409).json({ error: "最多同时监控 5 个 QQ 邮箱。" });
      }
      const account = await qq.connect(request.body ?? {});
      const connectedAt = new Date().toISOString();
      await store.update((draft) => {
        const provider = draft.providers.qq;
        provider.accounts ||= [];
        const existing = provider.accounts.find((item) => item.id === account.id);
        if (existing) {
          existing.emailMasked = account.emailMasked;
          existing.connectedAt = connectedAt;
          existing.enabled = true;
          existing.monitor.lastError = null;
          existing.monitor.errorKey = null;
          existing.monitor.failureCount = 0;
        } else {
          provider.accounts.push({
            id: account.id,
            emailMasked: account.emailMasked,
            connectedAt,
            enabled: true,
            monitor: createMonitorState(),
          });
        }
        provider.account.emailMasked = provider.accounts[0].emailMasked;
        provider.account.connectedAt = provider.accounts[0].connectedAt;
        appendEvent(draft, {
          id: crypto.randomUUID(),
          provider: "qq",
          type: "recovered",
          at: connectedAt,
          message: `${account.emailMasked} 已通过只读 IMAP 验证。`,
        });
      });
      await monitor.resumeAfterAuth("qq", account.id);
      return response.json(publicState(appConfig, store, gmail, netease, qq));
    } catch (error) {
      const failure = diagnoseImapConnection(error, "qq");
      return response.status(failure.status).json({
        error: failure.diagnosis.title,
        diagnosis: failure.diagnosis,
      });
    } finally {
      qqConnectInFlight = false;
    }
  });

  app.post("/api/qq/accounts/:id/disconnect", async (request, response) => {
    const accountId = String(request.params.id || "");
    const exists = store.snapshot().providers.qq.accounts?.some((item) => item.id === accountId);
    if (!exists) return response.status(404).json({ error: "找不到这个 QQ 邮箱。" });
    await (monitor.stopProvider?.("qq", accountId) ?? Promise.resolve());
    await qq.disconnectLocal(accountId);
    await store.update((draft) => {
      const provider = draft.providers.qq;
      provider.accounts = (provider.accounts ?? []).filter((item) => item.id !== accountId);
      provider.account = provider.accounts[0]
        ? {
            emailMasked: provider.accounts[0].emailMasked,
            connectedAt: provider.accounts[0].connectedAt,
          }
        : { emailMasked: null, connectedAt: null };
    });
    return response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.post("/api/qq/accounts/:id/toggle", async (request, response) => {
    const accountId = String(request.params.id || "");
    let found = false;
    let enabled = false;
    await store.update((draft) => {
      const account = draft.providers.qq.accounts?.find((item) => item.id === accountId);
      if (!account) return;
      found = true;
      account.enabled = typeof request.body?.enabled === "boolean"
        ? request.body.enabled
        : !account.enabled;
      enabled = account.enabled;
      if (!enabled) {
        account.monitor.nextCheckAt = null;
        account.monitor.isChecking = false;
      }
    });
    if (!found) return response.status(404).json({ error: "找不到这个 QQ 邮箱。" });
    if (enabled) await monitor.resumeAfterAuth("qq", accountId);
    else await monitor.stopProvider("qq", accountId);
    return response.json(publicState(appConfig, store, gmail, netease, qq));
  });

  app.post("/api/alerts/:id/read", async (request, response) => {
    await store.update((draft) => {
      const alert = draft.alerts.find((item) => item.id === request.params.id);
      if (alert) alert.read = true;
    });
    response.json({ ok: true });
  });

  app.post("/api/alerts/:id/acknowledge", async (request, response) => {
    let found = false;
    await store.update((draft) => {
      const alert = draft.alerts.find((item) => item.id === request.params.id);
      if (!alert) return;
      found = true;
      alert.attentionStatus = "acknowledged";
    });
    if (!found) {
      return response.status(404).json({ error: "找不到这条提醒。" });
    }
    return response.json({ ok: true });
  });

  app.get("/tokens.css", (request, response) => {
    response.sendFile(path.join(appConfig.rootDir, "tokens.css"));
  });

  app.use(express.static(appConfig.publicDir, { extensions: ["html"], maxAge: 0 }));

  app.use("/api", (request, response) => {
    response.status(404).json({ error: "API route not found." });
  });

  app.use((request, response, next) => {
    if (request.method !== "GET" || !request.accepts("html")) return next();
    response.sendFile(path.join(appConfig.publicDir, "index.html"));
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    response.status(500).json({ error: "Local server request failed." });
  });

  return app;
}

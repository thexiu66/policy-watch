import crypto from "node:crypto";
import path from "node:path";
import { ProxyAgent } from "undici";
import { config, oauthConfigured } from "./config.js";
import { createApp } from "./app.js";
import { GmailClient } from "./gmail-client.js";
import { GmailMonitor } from "./monitor.js";
import { NeteaseClient } from "./netease-client.js";
import { NeteaseMonitor } from "./netease-monitor.js";
import { QqClient } from "./qq-client.js";
import { QqMonitor } from "./qq-monitor.js";
import { MonitorCoordinator } from "./monitor-coordinator.js";
import { DesktopNotifier } from "./notifier.js";
import { acquireProcessLock } from "./process-lock.js";
import { EventHub } from "./sse.js";
import { JsonStateStore, appendEvent } from "./store.js";
import { restoreGmailAtStartup } from "./startup-gmail.js";
import { TokenVault } from "./token-vault.js";
import { TelegramApiClient } from "./telegram-api.js";
import { TelegramMailBot } from "./telegram-mail-bot.js";
import { TelegramStateStore } from "./telegram-state.js";

let processLock;
try {
  processLock = await acquireProcessLock(
    path.join(config.dataDir, "policy-watch.lock"),
  );
} catch (error) {
  if (error.code === "APP_ALREADY_RUNNING") {
    console.error("Policy Watch is already running; the duplicate start was ignored.");
    process.exit(0);
  }
  throw error;
}

const store = new JsonStateStore(path.join(config.dataDir, "state.json"));
const vault = new TokenVault(config.dataDir);
const hub = new EventHub();

await store.init();
await vault.init();

const gmail = new GmailClient({ appConfig: config, vault });
const netease = new NeteaseClient({
  vault,
  proxy: config.imapProxyUrl,
});
const qq = new QqClient({ vault, proxy: config.imapProxyUrl });
const notifier = new DesktopNotifier({
  enabled: config.windowsNotifications,
  dashboardUrl: `http://localhost:${config.port}/#alerts`,
});
const gmailMonitor = new GmailMonitor({ store, gmail, notifier, hub });
const neteaseMonitor = new NeteaseMonitor({
  store,
  netease,
  notifier,
  hub,
});
const qqMonitor = new QqMonitor({ store, qq, notifier, hub });
const monitor = new MonitorCoordinator([gmailMonitor, neteaseMonitor, qqMonitor]);
let telegramBot = null;
let telegramDispatcher = null;
let telegramStarted = false;
let telegramStarting = false;
let telegramStartTimer = null;
let shuttingDown = false;

if (config.telegramBotToken) {
  telegramDispatcher = config.telegramProxyUrl
    ? new ProxyAgent(config.telegramProxyUrl)
    : null;
  const telegramState = new TelegramStateStore(
    path.join(config.dataDir, "telegram-state.json"),
    config.telegramOwnerUserId,
  );
  telegramBot = new TelegramMailBot({
    api: new TelegramApiClient({
      token: config.telegramBotToken,
      dispatcher: telegramDispatcher,
    }),
    gmail,
    imap163: netease,
    stateStore: telegramState,
    appConfig: config,
  });
}

if (oauthConfigured(config)) {
  await restoreGmailAtStartup({
    appConfig: config,
    gmail,
    store,
  });
}

async function restoreImapProvider(providerName, client, label) {
 try {
  const restored = await client.restore();
  if (restored) {
    await store.update((draft) => {
      const provider = draft.providers[providerName];
      const connectedAt = new Date().toISOString();
      const restoredAccounts = client.listAccounts();
      provider.accounts ||= [];
      for (const restoredAccount of restoredAccounts) {
        let account = provider.accounts.find((item) => item.id === restoredAccount.id);
        if (!account) {
          account = {
            id: restoredAccount.id,
            emailMasked: restoredAccount.emailMasked,
            connectedAt: provider.account.connectedAt || connectedAt,
            enabled: true,
            monitor: structuredClone(provider.monitor),
          };
          provider.accounts.push(account);
        }
        account.emailMasked = restoredAccount.emailMasked;
        account.monitor.lastError = null;
        account.monitor.errorKey = null;
      }
      provider.accounts = provider.accounts.filter((account) =>
        restoredAccounts.some((restoredAccount) => restoredAccount.id === account.id),
      );
      provider.account.emailMasked = provider.accounts[0]?.emailMasked ?? null;
      provider.account.connectedAt = provider.accounts[0]?.connectedAt ?? null;
    });
  }
 } catch (error) {
  await store.update((draft) => {
    const provider = draft.providers[providerName];
    provider.account = { emailMasked: null, connectedAt: null };
    provider.accounts = [];
    provider.monitor.lastError = `保存的 ${label} 凭据不可用，请在网页中重新连接。`;
    provider.monitor.errorKey = `${providerName}-startup-auth`;
    appendEvent(draft, {
      id: crypto.randomUUID(),
      provider: providerName,
      type: "error",
      at: new Date().toISOString(),
      message: provider.monitor.lastError,
    });
  });
 }
}

await restoreImapProvider("netease", netease, "网易邮箱");
await restoreImapProvider("qq", qq, "QQ 邮箱");

async function startTelegramWithRetry() {
  if (!telegramBot || telegramStarted || telegramStarting || shuttingDown) return;
  telegramStarting = true;
  try {
    await telegramBot.start();
    telegramStarted = true;
  } catch (error) {
    console.error(`Telegram bot could not start: ${error.message}`);
    if (!shuttingDown) {
      telegramStartTimer = setTimeout(startTelegramWithRetry, 15_000);
      telegramStartTimer.unref?.();
    }
  } finally {
    telegramStarting = false;
  }
}

const app = createApp({
  appConfig: config,
  store,
  gmail,
  netease,
  qq,
  monitor,
  notifier,
  hub,
  requestShutdown: shutdown,
});
const server = app.listen(config.port, config.host, async () => {
  console.log(`Policy Watch is running at http://localhost:${config.port}`);
  if (!oauthConfigured(config)) {
    console.log("Google OAuth credentials are missing. Open the setup guide in the dashboard.");
  }
  await monitor.start({ immediate: true });

  if (telegramBot) {
    await startTelegramWithRetry();
  } else {
    console.log(
      "Telegram notifications are optional. Set TELEGRAM_BOT_TOKEN_FILE or TELEGRAM_BOT_TOKEN to enable them.",
    );
  }
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${config.port} is already in use. Stop the other process or change PORT.`);
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
  setImmediate(async () => {
    await processLock.release().catch(() => undefined);
    process.exit(1);
  });
});

let shutdownPromise = null;
async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    if (telegramStartTimer) clearTimeout(telegramStartTimer);
    await monitor.stop().catch(() => undefined);
    if (telegramStarted) await telegramBot?.stop().catch(() => undefined);
    await telegramDispatcher?.close().catch(() => undefined);
    await store.flush().catch(() => undefined);
    hub.close();
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 3_000);
      server.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    await processLock.release().catch(() => undefined);
    process.exit(0);
  })();
  return shutdownPromise;
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

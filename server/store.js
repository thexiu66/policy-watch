import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hardenPrivateFile } from "./file-security.js";

const PROVIDERS = new Set(["gmail", "netease", "qq"]);
const EVENT_TYPES = new Set(["check", "match", "error", "recovered"]);
const NOTIFICATION_STATUSES = new Set(["pending", "notified", "disabled"]);
const ATTENTION_STATUSES = new Set(["pending", "acknowledged"]);

export function createMonitorState() {
  return {
    baselineReady: true,
    isChecking: false,
    lastCheckAt: null,
    lastSuccessAt: null,
    nextCheckAt: null,
    lastError: null,
    errorKey: null,
    notificationDeliveryError: null,
    failureCount: 0,
    totalChecks: 0,
  };
}

export function createInitialState() {
  return {
    version: 2,
    settings: {
      keyword: "Usage Policy Violation",
      intervalMinutes: 5,
      lookbackDays: 7,
      monitoringEnabled: true,
      desktopNotifications: true,
      strongNotifications: true,
    },
    providers: {
      gmail: {
        account: {
          email: null,
          connectedAt: null,
        },
        monitor: createMonitorState(),
      },
      netease: {
        account: {
          emailMasked: null,
          connectedAt: null,
        },
        monitor: createMonitorState(),
        accounts: [],
      },
      qq: {
        account: {
          emailMasked: null,
          connectedAt: null,
        },
        monitor: createMonitorState(),
        accounts: [],
      },
    },
    seenMessageKeys: [],
    alerts: [],
    events: [],
  };
}

function cleanString(value, maximum, fallback = null) {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, maximum) : fallback;
}

function cleanIsoDate(value) {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normaliseMonitor(value) {
  const fallback = createMonitorState();
  const monitor = value && typeof value === "object" ? value : {};
  return {
    baselineReady:
      typeof monitor.baselineReady === "boolean"
        ? monitor.baselineReady
        : fallback.baselineReady,
    isChecking: false,
    lastCheckAt: cleanIsoDate(monitor.lastCheckAt),
    lastSuccessAt: cleanIsoDate(monitor.lastSuccessAt),
    nextCheckAt: cleanIsoDate(monitor.nextCheckAt),
    lastError: cleanString(monitor.lastError, 500),
    errorKey: cleanString(monitor.errorKey, 120),
    notificationDeliveryError: cleanString(
      monitor.notificationDeliveryError,
      500,
    ),
    failureCount: Number.isInteger(monitor.failureCount)
      ? Math.max(0, monitor.failureCount)
      : 0,
    totalChecks: Number.isInteger(monitor.totalChecks)
      ? Math.max(0, monitor.totalChecks)
      : 0,
  };
}

function normaliseProvider(value, provider, legacyState) {
  const source = value && typeof value === "object" ? value : {};
  const legacyAccount = provider === "gmail" ? legacyState.account : null;
  const legacyMonitor = provider === "gmail" ? legacyState.monitor : null;
  const account = source.account && typeof source.account === "object"
    ? source.account
    : legacyAccount ?? {};

  if (provider === "gmail") {
    return {
      account: {
        email: cleanString(account.email, 320),
        connectedAt: cleanIsoDate(account.connectedAt),
      },
      monitor: normaliseMonitor(source.monitor ?? legacyMonitor),
    };
  }

  const legacyImapAccount = {
    id: cleanString(account.id, 32),
    emailMasked: cleanString(account.emailMasked, 320),
    connectedAt: cleanIsoDate(account.connectedAt),
    enabled: true,
    monitor: normaliseMonitor(source.monitor),
  };
  const rawAccounts = Array.isArray(source.accounts) ? source.accounts : [];
  const accounts = rawAccounts
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const id = cleanString(item.id, 32);
      const emailMasked = cleanString(item.emailMasked, 320);
      if (!id || !/^[a-f0-9]{16}$/.test(id) || !emailMasked) return null;
      return {
        id,
        emailMasked,
        connectedAt: cleanIsoDate(item.connectedAt),
        enabled: item.enabled !== false,
        monitor: normaliseMonitor(item.monitor),
      };
    })
    .filter(Boolean);
  if (
    !accounts.length &&
    legacyImapAccount.id &&
    /^[a-f0-9]{16}$/.test(legacyImapAccount.id) &&
    legacyImapAccount.emailMasked
  ) {
    accounts.push(legacyImapAccount);
  }
  return {
    account: {
      emailMasked: accounts[0]?.emailMasked ?? legacyImapAccount.emailMasked,
      connectedAt: accounts[0]?.connectedAt ?? legacyImapAccount.connectedAt,
    },
    monitor: normaliseMonitor(source.monitor),
    accounts: accounts.slice(0, 5),
  };
}

function normaliseSeenKey(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > 220) return null;
  if (
    cleaned.startsWith("gmail:") ||
    cleaned.startsWith("netease:") ||
    cleaned.startsWith("qq:")
  ) {
    return cleaned;
  }
  return `gmail:${cleaned}`;
}

function normaliseAlert(item) {
  if (!item || typeof item !== "object") return null;
  const provider = PROVIDERS.has(item.provider) ? item.provider : "gmail";
  const rawId = cleanString(item.id, 220);
  const rawSourceId = cleanString(item.sourceId, 200);
  const sourceId = rawSourceId || rawId?.replace(/^(?:gmail|netease|qq):/, "");
  if (!sourceId) return null;
  const id = rawId?.startsWith(`${provider}:`) ? rawId : `${provider}:${sourceId}`;
  const mailUrl = cleanString(item.mailUrl ?? item.gmailUrl, 1000);
  const neteaseMailUrl = new Set([
    "https://mail.163.com/",
    "https://mail.126.com/",
    "https://mail.yeah.net/",
  ]).has(mailUrl)
    ? mailUrl
    : "https://mail.163.com/";

  return {
    id,
    sourceId,
    provider,
    accountId:
      provider !== "gmail" && /^[a-f0-9]{16}$/.test(String(item.accountId || ""))
        ? String(item.accountId)
        : null,
    accountLabel: provider !== "gmail"
      ? cleanString(item.accountLabel, 320)
      : null,
    threadId: cleanString(item.threadId, 200),
    messageId: cleanString(item.messageId, 500),
    sender: cleanString(item.sender, 320, "未知发件人"),
    subject: cleanString(item.subject, 320, "（无主题）"),
    receivedAt: cleanIsoDate(item.receivedAt) ?? new Date(0).toISOString(),
    mailUrl:
      provider === "netease"
        ? neteaseMailUrl
        : provider === "qq"
          ? "https://mail.qq.com/"
          : mailUrl,
    keyword: cleanString(item.keyword, 200, "Usage Policy Violation"),
    createdAt: cleanIsoDate(item.createdAt) ?? new Date(0).toISOString(),
    read: Boolean(item.read),
    attentionStatus: ATTENTION_STATUSES.has(item.attentionStatus)
      ? item.attentionStatus
      : "acknowledged",
    notificationStatus: NOTIFICATION_STATUSES.has(item.notificationStatus)
      ? item.notificationStatus
      : "disabled",
    notifiedAt: cleanIsoDate(item.notifiedAt),
  };
}

function normaliseEvent(item) {
  if (!item || typeof item !== "object") return null;
  const provider = PROVIDERS.has(item.provider) ? item.provider : "gmail";
  const id = cleanString(item.id, 220);
  const message = cleanString(item.message, 500);
  if (!id || !message) return null;
  return {
    id,
    provider,
    type: EVENT_TYPES.has(item.type) ? item.type : "check",
    at: cleanIsoDate(item.at) ?? new Date(0).toISOString(),
    message,
    source: cleanString(item.source, 80),
  };
}

export function normaliseState(input) {
  const fallback = createInitialState();
  const value = input && typeof input === "object" ? input : {};
  const settings = value.settings ?? {};
  const providers = value.providers && typeof value.providers === "object"
    ? value.providers
    : {};
  const legacySeen = Array.isArray(value.seenMessageIds)
    ? value.seenMessageIds
    : [];
  const currentSeen = Array.isArray(value.seenMessageKeys)
    ? value.seenMessageKeys
    : legacySeen;

  return {
    version: 2,
    settings: {
      keyword:
        typeof settings.keyword === "string" && settings.keyword.trim()
          ? settings.keyword.trim().slice(0, 200)
          : fallback.settings.keyword,
      intervalMinutes: Number.isInteger(settings.intervalMinutes)
        ? Math.min(60, Math.max(1, settings.intervalMinutes))
        : fallback.settings.intervalMinutes,
      lookbackDays: Number.isInteger(settings.lookbackDays)
        ? Math.min(30, Math.max(1, settings.lookbackDays))
        : fallback.settings.lookbackDays,
      monitoringEnabled:
        typeof settings.monitoringEnabled === "boolean"
          ? settings.monitoringEnabled
          : fallback.settings.monitoringEnabled,
      desktopNotifications:
        typeof settings.desktopNotifications === "boolean"
          ? settings.desktopNotifications
          : fallback.settings.desktopNotifications,
      strongNotifications:
        typeof settings.strongNotifications === "boolean"
          ? settings.strongNotifications
          : fallback.settings.strongNotifications,
    },
    providers: {
      gmail: normaliseProvider(providers.gmail, "gmail", value),
      netease: normaliseProvider(providers.netease, "netease", value),
      qq: normaliseProvider(providers.qq, "qq", value),
    },
    seenMessageKeys: Array.from(
      new Set(currentSeen.map(normaliseSeenKey).filter(Boolean)),
    ).slice(-10_000),
    alerts: (Array.isArray(value.alerts) ? value.alerts : [])
      .map(normaliseAlert)
      .filter(Boolean)
      .slice(0, 400),
    events: (Array.isArray(value.events) ? value.events : [])
      .map(normaliseEvent)
      .filter(Boolean)
      .slice(0, 400),
  };
}

export function appendEvent(state, event) {
  const normalised = normaliseEvent(event);
  if (!normalised) return;
  state.events.unshift(normalised);
  state.events = state.events.slice(0, 400);
}

export function mergeStateHistory(primaryInput, ...archiveInputs) {
  const primary = normaliseState(primaryInput);
  const archives = archiveInputs.map(normaliseState);

  const alertMap = new Map();
  for (const state of [...archives, primary]) {
    for (const alert of state.alerts) alertMap.set(alert.id, alert);
  }
  const alerts = [...alertMap.values()]
    .sort(
      (left, right) =>
        new Date(right.receivedAt).getTime() - new Date(left.receivedAt).getTime(),
    )
    .slice(0, 400);

  const eventMap = new Map();
  for (const state of [...archives, primary]) {
    for (const event of state.events) eventMap.set(event.id, event);
  }
  const events = [...eventMap.values()]
    .sort(
      (left, right) =>
        new Date(right.at).getTime() - new Date(left.at).getTime(),
    )
    .slice(0, 400);

  const seenMessageKeys = Array.from(
    new Set([
      ...archives.flatMap((state) => state.seenMessageKeys),
      ...primary.seenMessageKeys,
      ...alerts.map((alert) => alert.id),
    ]),
  ).slice(-10_000);

  return normaliseState({
    ...primary,
    alerts,
    events,
    seenMessageKeys,
  });
}

async function readStateFile(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return { raw, parsed: JSON.parse(raw) };
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeDurably(filePath, body) {
  const handle = await fs.open(filePath, "w", 0o600);
  try {
    await handle.writeFile(body, { encoding: "utf8" });
    await handle.sync();
  } finally {
    await handle.close();
  }
  hardenPrivateFile(filePath);
}

export class JsonStateStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.previousPath = `${filePath}.previous`;
    this.state = createInitialState();
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let document;
    let recovered = false;
    try {
      document = await readStateFile(this.filePath);
    } catch (primaryError) {
      if (primaryError.code !== "ENOENT") {
        const invalidPath = `${this.filePath}.invalid-${Date.now()}`;
        await fs.rename(this.filePath, invalidPath).catch(() => undefined);
      }
      try {
        document = await readStateFile(this.previousPath);
        recovered = true;
      } catch {
        this.state = createInitialState();
        await this.persist();
        return this.snapshot();
      }
    }

    if (document.parsed?.version !== 2) {
      const backupPath = path.join(path.dirname(this.filePath), "state.v1-backup.json");
      await fs.writeFile(backupPath, document.raw, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      })
        .then(() => hardenPrivateFile(backupPath))
        .catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
    }
    this.state = normaliseState(document.parsed);
    if (recovered) {
      appendEvent(this.state, {
        id: crypto.randomUUID(),
        provider: "gmail",
        type: "recovered",
        at: new Date().toISOString(),
        message: "本地监控记录已从安全副本自动恢复。",
        source: "startup",
      });
    }
    if (recovered || document.parsed?.version !== 2) await this.persist();
    return this.snapshot();
  }

  snapshot() {
    return structuredClone(this.state);
  }

  async update(mutator) {
    const operation = this.writeQueue.catch(() => undefined).then(async () => {
      const draft = structuredClone(this.state);
      const result = await mutator(draft);
      this.state = normaliseState(draft);
      await this.persist();
      return result ?? this.snapshot();
    });
    this.writeQueue = operation;
    return operation;
  }

  async flush() {
    await this.writeQueue;
  }

  async persist() {
    const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const temporaryPath = `${this.filePath}.tmp-${suffix}`;
    const previousTemporaryPath = `${this.previousPath}.tmp-${suffix}`;
    const body = `${JSON.stringify(this.state, null, 2)}\n`;
    await writeDurably(temporaryPath, body);

    const hasPrimary = await fileExists(this.filePath);
    try {
      if (hasPrimary) {
        await fs.copyFile(this.filePath, previousTemporaryPath);
        hardenPrivateFile(previousTemporaryPath);
        await fs.rm(this.previousPath, { force: true });
        await fs.rename(previousTemporaryPath, this.previousPath);
        hardenPrivateFile(this.previousPath);
      }

      try {
        await fs.rename(temporaryPath, this.filePath);
      } catch (error) {
        if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
        await fs.rm(this.filePath, { force: true });
        await fs.rename(temporaryPath, this.filePath);
      }
      hardenPrivateFile(this.filePath);
    } catch (error) {
      if (!(await fileExists(this.filePath)) && (await fileExists(this.previousPath))) {
        await fs.copyFile(this.previousPath, this.filePath).catch(() => undefined);
        if (await fileExists(this.filePath)) hardenPrivateFile(this.filePath);
      }
      throw error;
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
      await fs.rm(previousTemporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

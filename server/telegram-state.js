import fs from "node:fs/promises";
import path from "node:path";
import { hardenPrivateFile } from "./file-security.js";

const MAX_IMAP_UID = 0xffffffff;

function normaliseAccountFingerprint(value) {
  const fingerprint = String(value || "").trim().toLowerCase();
  return /^[a-f0-9]{16}$/.test(fingerprint) ? fingerprint : null;
}

function normaliseUidValidity(value) {
  const candidate = String(value ?? "");
  if (!/^[1-9]\d{0,9}$/.test(candidate)) return null;
  return BigInt(candidate) <= BigInt(MAX_IMAP_UID) ? candidate : null;
}

export function createInitialTelegramState(configuredOwnerUserId = "") {
  const ownerUserId = /^\d{1,20}$/.test(String(configuredOwnerUserId))
    ? String(configuredOwnerUserId)
    : null;
  return {
    version: 1,
    ownerUserId,
    ownerChatId: ownerUserId,
    pairedAt: ownerUserId ? new Date(0).toISOString() : null,
    baselineReady: false,
    seenMessageIds: [],
    imap163BaselineReady: false,
    imap163AccountFingerprint: null,
    imap163UidValidity: null,
    imap163LastProcessedUid: 0,
  };
}

function normaliseTelegramState(input, configuredOwnerUserId = "") {
  const fallback = createInitialTelegramState(configuredOwnerUserId);
  const value = input && typeof input === "object" ? input : {};
  const configuredOwner = fallback.ownerUserId;
  const storedOwner = /^\d{1,20}$/.test(String(value.ownerUserId || ""))
    ? String(value.ownerUserId)
    : null;
  const ownerUserId = configuredOwner || storedOwner;
  const configuredOwnerChanged = Boolean(
    configuredOwner && storedOwner && configuredOwner !== storedOwner,
  );
  const storedChat = /^-?\d{1,20}$/.test(String(value.ownerChatId || ""))
    ? String(value.ownerChatId)
    : null;
  const imap163AccountFingerprint = normaliseAccountFingerprint(
    value.imap163AccountFingerprint,
  );
  const preserveImap163State = Boolean(
    !configuredOwnerChanged && imap163AccountFingerprint,
  );

  return {
    version: 1,
    ownerUserId,
    ownerChatId: configuredOwner || (ownerUserId ? storedChat || ownerUserId : null),
    pairedAt:
      ownerUserId && !configuredOwnerChanged && typeof value.pairedAt === "string"
        ? value.pairedAt
        : fallback.pairedAt,
    baselineReady: configuredOwnerChanged ? false : Boolean(value.baselineReady),
    seenMessageIds: configuredOwnerChanged ? [] : Array.from(
      new Set(
        (Array.isArray(value.seenMessageIds) ? value.seenMessageIds : []).filter(
          (item) => typeof item === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(item),
        ),
      ),
    ).slice(-500),
    imap163BaselineReady:
      preserveImap163State && Boolean(value.imap163BaselineReady),
    imap163AccountFingerprint: preserveImap163State
      ? imap163AccountFingerprint
      : null,
    imap163UidValidity: preserveImap163State
      ? normaliseUidValidity(value.imap163UidValidity)
      : null,
    imap163LastProcessedUid:
      preserveImap163State &&
      Number.isSafeInteger(value.imap163LastProcessedUid) &&
      value.imap163LastProcessedUid <= MAX_IMAP_UID
      ? Math.max(0, value.imap163LastProcessedUid)
      : 0,
  };
}

export class TelegramStateStore {
  constructor(filePath, configuredOwnerUserId = "") {
    this.filePath = filePath;
    this.configuredOwnerUserId = String(configuredOwnerUserId || "");
    this.state = createInitialTelegramState(this.configuredOwnerUserId);
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      this.state = normaliseTelegramState(
        JSON.parse(raw),
        this.configuredOwnerUserId,
      );
    } catch (error) {
      if (error.code !== "ENOENT") {
        await fs.rename(this.filePath, `${this.filePath}.invalid-${Date.now()}`).catch(() => undefined);
      }
      this.state = createInitialTelegramState(this.configuredOwnerUserId);
    }
    await this.persist();
    return this.snapshot();
  }

  snapshot() {
    return structuredClone(this.state);
  }

  async update(mutator) {
    const operation = this.writeQueue.catch(() => undefined).then(async () => {
      const draft = structuredClone(this.state);
      await mutator(draft);
      this.state = normaliseTelegramState(draft, this.configuredOwnerUserId);
      await this.persist();
      return this.snapshot();
    });
    this.writeQueue = operation;
    return operation;
  }

  async persist() {
    const temporaryPath = `${this.filePath}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(this.state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
      await fs.rm(this.filePath, { force: true });
      await fs.rename(temporaryPath, this.filePath);
    }
    hardenPrivateFile(this.filePath);
  }
}

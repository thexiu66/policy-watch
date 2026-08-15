import crypto from "node:crypto";
import { ImapFlow } from "imapflow";
import { cleanMailText } from "./gmail-client.js";
import { Imap163Client } from "./imap163-client.js";

export const QQ_IMAP_HOST = "imap.qq.com";
export const QQ_IMAP_PORT = 993;
export const QQ_MAIL_URL = "https://mail.qq.com/";

export function validateQqCredentials(input) {
  const body = input && typeof input === "object" && !Array.isArray(input)
    ? input
    : {};
  if (typeof body.email !== "string" || typeof body.authorizationCode !== "string") {
    const error = new Error("请输入 QQ 邮箱地址和客户端授权码。");
    error.code = "QQ_INPUT_INVALID";
    throw error;
  }

  const email = body.email.trim().toLowerCase();
  const authorizationCode = body.authorizationCode.trim();
  if (
    email.length > 254 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(email) ||
    !/^[1-9][0-9]{4,11}@qq\.com$/i.test(email)
  ) {
    const error = new Error("请输入完整且有效的 QQ 邮箱地址，例如 123456@qq.com。");
    error.code = "QQ_INPUT_INVALID";
    throw error;
  }
  if (!/^[A-Za-z0-9]{16}$/.test(authorizationCode)) {
    const error = new Error("客户端授权码应为 16 位英文字母或数字，不是邮箱登录密码。");
    error.code = "QQ_INPUT_INVALID";
    throw error;
  }

  return { email, authorizationCode };
}

export function maskEmail(email) {
  const [local = "", domain = "qq.com"] = String(email).split("@");
  if (local.length <= 1) return `${local || "*"}***@${domain}`;
  return `${local[0]}***${local.at(-1)}@${domain}`;
}

export function accountFingerprint(email) {
  return crypto
    .createHash("sha256")
    .update(String(email).trim().toLowerCase())
    .digest("hex")
    .slice(0, 16);
}

export function buildQqMessageKey(fingerprint, uidValidity, uid) {
  const safeFingerprint = String(fingerprint || "").trim().toLowerCase();
  const safeUidValidity = String(uidValidity ?? "").trim();
  const safeUid = Number(uid);
  if (
    !/^[a-f0-9]{16}$/.test(safeFingerprint) ||
    !/^\d+$/.test(safeUidValidity) ||
    !Number.isSafeInteger(safeUid) ||
    safeUid < 1
  ) {
    const error = new Error("QQ 邮件缺少稳定的 UID 标识。");
    error.code = "QQ_MESSAGE_ID_INVALID";
    throw error;
  }
  return `qq:${safeFingerprint}:${safeUidValidity}:${safeUid}`;
}

function formatAddress(address) {
  const name = cleanMailText(address?.name, "", 160);
  const mailbox = cleanMailText(address?.address, "", 254);
  if (name && mailbox) return `${name} <${mailbox}>`;
  return name || mailbox;
}

export function normaliseQqMessage(message, { email, uidValidity }) {
  const fingerprint = accountFingerprint(email);
  const id = buildQqMessageKey(fingerprint, uidValidity, message?.uid);
  const received = new Date(message?.internalDate ?? message?.envelope?.date ?? 0);
  const sender = (message?.envelope?.from ?? [])
    .map(formatAddress)
    .filter(Boolean)
    .join(", ");

  return {
    id,
    sourceId: id.slice("qq:".length),
    messageId: cleanMailText(message?.envelope?.messageId, "", 500) || null,
    sender: cleanMailText(sender, "未知发件人", 320),
    subject: cleanMailText(message?.envelope?.subject, "（无主题）", 320),
    receivedAt: Number.isNaN(received.getTime())
      ? new Date(0).toISOString()
      : received.toISOString(),
    mailUrl: QQ_MAIL_URL,
  };
}

async function closeClient(client, connected) {
  if (!client) return;
  if (connected && typeof client.logout === "function") {
    try {
      await client.logout();
      return;
    } catch {
      // Fall through to a local socket close.
    }
  }
  if (typeof client.close === "function") client.close();
}

export class QqClient {
  #credentials = new Map();

  constructor({
    vault,
    clientFactory = (options) => new ImapFlow(options),
    now = () => new Date(),
    proxy = "",
  }) {
    this.vault = vault;
    this.clientFactory = clientFactory;
    this.now = now;
    this.proxy = proxy;
    this.operationQueue = Promise.resolve();
  }

  runSerialized(operation) {
    const current = this.operationQueue
      .catch(() => undefined)
      .then(operation);
    this.operationQueue = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }

  hasCredentials(accountId = null) {
    if (accountId) return this.#credentials.has(String(accountId));
    return this.#credentials.size > 0;
  }

  isConfigured() {
    return this.hasCredentials();
  }

  createTelegramReader() {
    const credentials = this.#credentials.values().next().value;
    if (!credentials) {
      const error = new Error("请先连接 QQ 邮箱。");
      error.code = "QQ_NOT_CONNECTED";
      throw error;
    }
    return new Imap163Client({
      appConfig: {
        imap163Email: credentials.email,
        imap163AuthCode: credentials.authorizationCode,
        imap163Host: QQ_IMAP_HOST,
        imap163Port: QQ_IMAP_PORT,
        imap163ProxyUrl: this.proxy,
        imap163AccountFingerprint: accountFingerprint(credentials.email),
      },
    });
  }

  listLatest(limit) {
    return this.runSerialized(() => this.createTelegramReader().listLatest(limit));
  }

  listUnread(limit) {
    return this.runSerialized(() => this.createTelegramReader().listUnread(limit));
  }

  searchMessages(query, limit) {
    return this.runSerialized(() =>
      this.createTelegramReader().searchMessages(query, limit));
  }

  getMessageDetails(reference) {
    return this.runSerialized(() =>
      this.createTelegramReader().getMessageDetails(reference));
  }

  getNewUnreadSnapshot(lastProcessedUid, limit) {
    return this.runSerialized(() =>
      this.createTelegramReader().getNewUnreadSnapshot(
        lastProcessedUid,
        limit,
      ));
  }

  getEmail() {
    return this.#credentials.values().next().value?.email ?? null;
  }

  getMaskedEmail() {
    const email = this.getEmail();
    return email ? maskEmail(email) : null;
  }

  getAccountFingerprint() {
    const email = this.getEmail();
    return email ? accountFingerprint(email) : null;
  }

  listAccounts() {
    return [...this.#credentials.values()].map((credentials) => ({
      id: accountFingerprint(credentials.email),
      email: credentials.email,
      emailMasked: maskEmail(credentials.email),
    }));
  }

  toJSON() {
    return {
      configured: this.hasCredentials(),
      emailMasked: this.getMaskedEmail(),
      accountCount: this.#credentials.size,
    };
  }

  async restore() {
    const saved = await this.vault.loadQqCredentials();
    if (!saved) return false;
    const list = Array.isArray(saved) ? saved : [saved];
    this.#credentials = new Map(
      list.map((item) => {
        const credentials = validateQqCredentials(item);
        return [accountFingerprint(credentials.email), credentials];
      }),
    );
    return this.#credentials.size > 0;
  }

  createConnection(credentials) {
    const client = this.clientFactory({
      host: QQ_IMAP_HOST,
      port: QQ_IMAP_PORT,
      secure: true,
      servername: QQ_IMAP_HOST,
      doSTARTTLS: false,
      auth: {
        user: credentials.email,
        pass: credentials.authorizationCode,
        loginMethod: "LOGIN",
      },
      clientInfo: {
        name: "Policy Watch",
        version: "1.0.0",
        vendor: "Local user",
      },
      disableAutoIdle: true,
      logger: false,
      logRaw: false,
      emitLogs: false,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 45_000,
      maxLineLength: 1024 * 1024,
      maxLiteralSize: 1024 * 1024,
      maxResponseSize: 4 * 1024 * 1024,
      proxy: this.proxy || undefined,
      tls: {
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
      },
    });
    client.on?.("error", () => undefined);
    return client;
  }

  async withReadOnlyInbox(credentials, operation) {
    const client = this.createConnection(credentials);
    let connected = false;
    try {
      await client.connect();
      connected = true;
      const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
      if (mailbox?.readOnly !== true || mailbox?.uidValidity == null) {
        const error = new Error("QQ 邮箱服务器没有确认只读访问。");
        error.code = "QQ_READONLY_REQUIRED";
        throw error;
      }
      return await operation(client, mailbox);
    } finally {
      await closeClient(client, connected);
    }
  }

  async verifyCredentials(input) {
    const credentials = validateQqCredentials(input);
    return this.runSerialized(async () => {
      await this.withReadOnlyInbox(credentials, async () => true);
      return credentials;
    });
  }

  async connect(input) {
    const credentials = validateQqCredentials(input);
    return this.runSerialized(async () => {
      await this.withReadOnlyInbox(credentials, async () => true);
      const id = accountFingerprint(credentials.email);
      this.#credentials.set(id, credentials);
      await this.vault.saveQqCredentials([...this.#credentials.values()]);
      return {
        id,
        email: credentials.email,
        emailMasked: maskEmail(credentials.email),
      };
    });
  }

  async listMatchingMessages(keyword, lookbackDays, accountId = null) {
    const phrase = String(keyword || "").trim().slice(0, 200);
    const days = Math.min(30, Math.max(1, Number.parseInt(lookbackDays, 10) || 7));
    const since = new Date(this.now().getTime() - days * 24 * 60 * 60_000);
    return this.runSerialized(async () => {
      const id = accountId || this.getAccountFingerprint();
      const credentials = this.#credentials.get(String(id));
      if (!credentials) {
        const error = new Error("请先连接 QQ 邮箱。");
        error.code = "QQ_NOT_CONNECTED";
        throw error;
      }
      return this.withReadOnlyInbox(credentials, async (client, mailbox) => {
        const matches = await client.search(
          {
            since,
            or: [{ subject: phrase }, { body: phrase }],
          },
          { uid: true },
        );
        const uids = Array.isArray(matches)
          ? Array.from(new Set(matches.filter((uid) => Number.isSafeInteger(uid) && uid > 0)))
          : [];
        if (!uids.length) return [];

        const messages = [];
        for await (const message of client.fetch(
          uids,
          { uid: true, envelope: true, internalDate: true },
          { uid: true },
        )) {
          const normalised = normaliseQqMessage(message, {
            email: credentials.email,
            uidValidity: mailbox.uidValidity,
          });
          if (new Date(normalised.receivedAt).getTime() >= since.getTime()) {
            messages.push(normalised);
          }
        }

        return messages.sort(
          (left, right) =>
            new Date(left.receivedAt).getTime() - new Date(right.receivedAt).getTime(),
        );
      });
    });
  }

  async disconnectLocal(accountId = null) {
    return this.runSerialized(async () => {
      if (accountId) this.#credentials.delete(String(accountId));
      else this.#credentials.clear();
      if (this.#credentials.size) {
        await this.vault.saveQqCredentials([...this.#credentials.values()]);
      } else {
        await this.vault.clearQqCredentials();
      }
    });
  }
}

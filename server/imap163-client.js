import { ImapFlow } from "imapflow";
import { Readable } from "node:stream";

import {
  cleanMailBody,
  cleanMailText,
  htmlToText,
} from "./gmail-client.js";

const WEBMAIL_163_URL = "https://email.163.com/";
const MAX_PREVIEW_BYTES = 4 * 1024;
const MAX_BODY_BYTES = 192 * 1024;
const MAX_IMAP_UID = 0xffffffff;

function normaliseAccountFingerprint(value) {
  const fingerprint = String(value || "").trim().toLowerCase();
  return /^[a-f0-9]{16}$/.test(fingerprint) ? fingerprint : "";
}

function mailboxLastUid(mailbox) {
  const uidNext = Number(mailbox?.uidNext);
  if (!Number.isSafeInteger(uidNext) || uidNext < 1) return 0;
  return Math.min(MAX_IMAP_UID, uidNext - 1);
}

function formatAddresses(addresses) {
  return (addresses ?? [])
    .map((address) => {
      const name = cleanMailText(address?.name, "", 160);
      const email = cleanMailText(address?.address, "", 254);
      if (name && email) return `${name} <${email}>`;
      return email || name;
    })
    .filter(Boolean)
    .join(", ");
}

export function findPreferredTextPart(structure) {
  const candidates = [];

  function visit(node, parentIsAttachment = false) {
    if (!node || typeof node !== "object") return;
    const type = String(node.type || "").toLowerCase();
    const disposition = String(node.disposition || "").toLowerCase();
    const isAttachment = parentIsAttachment || disposition === "attachment";
    if (!isAttachment) {
      const priority =
        type === "text/plain" ? 0 :
          type === "text/html" ? 1 :
            type === "text/x-amp-html" ? 2 : null;
      if (priority !== null) {
        candidates.push({
          part: String(node.part || "1"),
          type,
          priority,
        });
      }
    }
    for (const child of node.childNodes ?? []) visit(child, isAttachment);
  }

  visit(structure);
  candidates.sort((left, right) => left.priority - right.priority);
  return candidates[0] ?? null;
}

async function streamToUtf8(stream) {
  if (!(stream instanceof Readable) && !stream?.[Symbol.asyncIterator]) return "";
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function normaliseImap163Message(
  message,
  uidValidity,
  bodyText = "",
  accountFingerprint = "",
) {
  const uid = Number(message?.uid);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new Error("Invalid IMAP UID.");
  }
  const validity = String(uidValidity || "0");
  const fingerprint = normaliseAccountFingerprint(accountFingerprint);
  const receivedAt = new Date(
    message.internalDate || message.envelope?.date || 0,
  );

  return {
    id: String(uid),
    provider: "imap163",
    providerKey: fingerprint
      ? `${fingerprint}:${validity}:${uid}`
      : `${validity}:${uid}`,
    accountFingerprint: fingerprint || null,
    uid,
    uidValidity: validity,
    sender: cleanMailText(
      formatAddresses(message.envelope?.from),
      "未知发件人",
      320,
    ),
    subject: cleanMailText(message.envelope?.subject, "（无主题）", 320),
    receivedAt: Number.isNaN(receivedAt.getTime())
      ? new Date(0).toISOString()
      : receivedAt.toISOString(),
    snippet: cleanMailText(bodyText, "（无摘要）", 600),
    body: cleanMailBody(bodyText),
    webUrl: WEBMAIL_163_URL,
    seen: Boolean(message.flags?.has?.("\\Seen")),
  };
}

function safeLimit(value) {
  return Math.min(10, Math.max(1, Number.parseInt(value, 10) || 5));
}

export class Imap163Client {
  constructor({ appConfig, clientFactory } = {}) {
    this.config = appConfig;
    this.clientFactory = clientFactory ?? ((options) => new ImapFlow(options));
  }

  isConfigured() {
    return Boolean(this.config.imap163Email && this.config.imap163AuthCode);
  }

  createClient() {
    if (!this.isConfigured()) {
      const error = new Error("163 邮箱尚未配置。");
      error.code = "IMAP163_NOT_CONFIGURED";
      throw error;
    }
    const client = this.clientFactory({
      host: this.config.imap163Host,
      port: this.config.imap163Port,
      secure: true,
      servername: this.config.imap163Host,
      auth: {
        user: this.config.imap163Email,
        pass: this.config.imap163AuthCode,
      },
      clientInfo: {
        name: "Telegram Gmail Reader Bot",
        version: "1.0.0",
        vendor: "Local",
      },
      disableAutoIdle: true,
      logger: false,
      emitLogs: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      maxLineLength: 256 * 1024,
      maxLiteralSize: 2 * 1024 * 1024,
      maxResponseSize: 3 * 1024 * 1024,
      ...(this.config.imap163ProxyUrl
        ? { proxy: this.config.imap163ProxyUrl }
        : {}),
    });
    client.on?.("error", () => undefined);
    return client;
  }

  async withInbox(operation) {
    const client = this.createClient();
    let connected = false;
    let lock;
    try {
      await client.connect();
      connected = true;
      lock = await client.getMailboxLock("INBOX", {
        readOnly: true,
        acquireTimeout: 10_000,
      });
      if (client.mailbox?.readOnly !== true) {
        const error = new Error("163 邮箱服务器没有确认只读访问。");
        error.code = "IMAP163_READONLY_REQUIRED";
        throw error;
      }
      const uidValidity = String(client.mailbox?.uidValidity ?? "");
      if (
        !/^[1-9]\d{0,9}$/.test(uidValidity) ||
        BigInt(uidValidity) > BigInt(MAX_IMAP_UID)
      ) {
        const error = new Error("163 邮箱返回了无效的邮箱标识。");
        error.code = "IMAP163_UIDVALIDITY_INVALID";
        throw error;
      }
      return await operation(client, uidValidity);
    } catch (error) {
      const message = String(error?.message || "163 IMAP request failed.")
        .split(this.config.imap163AuthCode || "__never__")
        .join("[redacted]");
      const wrapped = new Error(message);
      wrapped.code =
        error?.authenticationFailed || /auth|login|credential|password/i.test(message)
          ? "IMAP163_AUTH_FAILED"
          : error?.code || "IMAP163_ERROR";
      wrapped.cause = error;
      throw wrapped;
    } finally {
      lock?.release();
      if (connected) {
        await client.logout().catch(() => client.close());
      } else {
        client.close?.();
      }
    }
  }

  async downloadText(client, message, maxBytes) {
    const choice = findPreferredTextPart(message.bodyStructure);
    if (!choice) return "";
    const downloaded = await client.download(String(message.uid), choice.part, {
      uid: true,
      maxBytes,
      chunkSize: Math.min(64 * 1024, maxBytes),
    });
    const raw = await streamToUtf8(downloaded?.content);
    const type = String(downloaded?.meta?.contentType || choice.type).toLowerCase();
    return type === "text/html" || type === "text/x-amp-html"
      ? htmlToText(raw)
      : raw;
  }

  async collectMessages(client, uidValidity, criteria, limit, newestFirst) {
    const uids = (await client.search(criteria, { uid: true })) || [];
    const selected = newestFirst
      ? uids.slice(-safeLimit(limit)).reverse()
      : uids.slice(0, safeLimit(limit));
    if (!selected.length) return [];
    const fetched = await client.fetchAll(
      selected,
      {
        uid: true,
        flags: true,
        envelope: true,
        internalDate: true,
        bodyStructure: true,
      },
      { uid: true },
    );
    const byUid = new Map(fetched.map((message) => [message.uid, message]));
    const messages = [];
    for (const uid of selected) {
      const message = byUid.get(uid);
      if (!message) continue;
      const bodyText = await this.downloadText(client, message, MAX_PREVIEW_BYTES);
      messages.push(normaliseImap163Message(
        message,
        uidValidity,
        bodyText,
        this.config.imap163AccountFingerprint,
      ));
    }
    return messages;
  }

  async listByCriteria(criteria, limit = 5, { newestFirst = true } = {}) {
    return this.withInbox((client, uidValidity) =>
      this.collectMessages(client, uidValidity, criteria, limit, newestFirst),
    );
  }

  listLatest(limit = 5) {
    return this.listByCriteria({ all: true }, limit);
  }

  listUnread(limit = 5) {
    return this.listByCriteria({ seen: false }, limit);
  }

  searchMessages(query, limit = 10) {
    const safeQuery = String(query || "").trim().slice(0, 200);
    if (!safeQuery) return Promise.resolve([]);
    return this.listByCriteria(
      {
        or: [
          { subject: safeQuery },
          { from: safeQuery },
          { body: safeQuery },
        ],
      },
      limit,
    );
  }

  listNewUnreadAfter(lastProcessedUid, limit = 10) {
    const cursor = Math.min(
      MAX_IMAP_UID,
      Math.max(0, Number.parseInt(lastProcessedUid, 10) || 0),
    );
    return this.withInbox((client, uidValidity) => {
      const lastUid = mailboxLastUid(client.mailbox);
      if (cursor >= lastUid) return [];
      return this.collectMessages(
        client,
        uidValidity,
        { seen: false, uid: `${cursor + 1}:${lastUid}` },
        limit,
        false,
      );
    });
  }

  getNewUnreadSnapshot(lastProcessedUid, limit = 10) {
    const cursor = Math.min(
      MAX_IMAP_UID,
      Math.max(0, Number.parseInt(lastProcessedUid, 10) || 0),
    );
    return this.withInbox(async (client, uidValidity) => {
      const lastUid = mailboxLastUid(client.mailbox);
      const messages = cursor >= lastUid
        ? []
        : await this.collectMessages(
          client,
          uidValidity,
          { seen: false, uid: `${cursor + 1}:${lastUid}` },
          limit,
          false,
        );
      return {
        accountFingerprint:
          normaliseAccountFingerprint(this.config.imap163AccountFingerprint) || null,
        uidValidity,
        lastUid,
        messages,
      };
    });
  }

  async getMessageDetails(reference) {
    const rawUid = reference && typeof reference === "object" ? reference.uid : reference;
    const expectedUidValidity =
      reference && typeof reference === "object"
        ? String(reference.uidValidity || "")
        : "";
    const expectedAccountFingerprint =
      reference && typeof reference === "object"
        ? normaliseAccountFingerprint(reference.accountFingerprint)
        : "";
    const currentAccountFingerprint = normaliseAccountFingerprint(
      this.config.imap163AccountFingerprint,
    );
    const uid = Number.parseInt(String(rawUid || ""), 10);
    if (!Number.isInteger(uid) || uid <= 0) {
      throw new Error("Invalid 163 IMAP message id.");
    }
    if (
      currentAccountFingerprint &&
      expectedAccountFingerprint !== currentAccountFingerprint
    ) {
      const error = new Error("163 邮箱账号已变化，请重新执行查询后再读取。");
      error.code = "IMAP163_ACCOUNT_CHANGED";
      throw error;
    }
    return this.withInbox(async (client, uidValidity) => {
      if (expectedUidValidity && expectedUidValidity !== uidValidity) {
        const error = new Error("163 邮箱标识已变化，请重新执行查询后再读取。");
        error.code = "IMAP163_UIDVALIDITY_CHANGED";
        throw error;
      }
      const message = await client.fetchOne(
        String(uid),
        {
          uid: true,
          flags: true,
          envelope: true,
          internalDate: true,
          bodyStructure: true,
        },
        { uid: true },
      );
      if (!message) {
        const error = new Error("这封 163 邮件已不存在或已被移动。");
        error.code = "IMAP163_MESSAGE_NOT_FOUND";
        throw error;
      }
      const bodyText = await this.downloadText(client, message, MAX_BODY_BYTES);
      return normaliseImap163Message(
        message,
        uidValidity,
        bodyText,
        currentAccountFingerprint,
      );
    });
  }

  async verifyConnection() {
    return this.withInbox(async (client, uidValidity) => ({
      email: this.config.imap163Email,
      accountFingerprint:
        normaliseAccountFingerprint(this.config.imap163AccountFingerprint) || null,
      uidValidity,
      mailbox: client.mailbox?.path || "INBOX",
      readOnly: Boolean(client.mailbox?.readOnly),
      lastUid: mailboxLastUid(client.mailbox),
    }));
  }
}

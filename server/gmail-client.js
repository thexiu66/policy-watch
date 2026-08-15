import { google } from "googleapis";

export const GMAIL_READONLY_SCOPE =
  "https://www.googleapis.com/auth/gmail.readonly";

export function cleanMailText(value, fallback, maxLength = 240) {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || fallback).slice(0, maxLength);
}

export function cleanMailBody(value, fallback = "（邮件没有可显示的纯文本正文）", maxLength = 3600) {
  const cleaned = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
  return (cleaned || fallback).slice(0, maxLength);
}

export function decodeBodyData(value, maxBytes = 256 * 1024) {
  if (typeof value !== "string" || !value) return "";
  const normalised = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = "=".repeat((4 - (normalised.length % 4)) % 4);
  const decoded = Buffer.from(`${normalised}${padding}`, "base64");
  return decoded.subarray(0, Math.max(0, maxBytes)).toString("utf8");
}

function decodeHtmlEntities(value) {
  const named = new Map([
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", '"'],
    ["apos", "'"],
    ["nbsp", " "],
  ]);

  return value.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== "#") return named.get(entity.toLowerCase()) ?? match;
    const hexadecimal = entity[1]?.toLowerCase() === "x";
    const number = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    if (!Number.isInteger(number) || number < 0 || number > 0x10ffff) return match;
    try {
      return String.fromCodePoint(number);
    } catch {
      return match;
    }
  });
}

export function htmlToText(value) {
  const withoutMarkup = String(value ?? "")
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/\s*(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutMarkup);
}

export function extractMessageBody(payload) {
  const candidates = [];

  function visit(part) {
    if (!part || typeof part !== "object") return;
    const mimeType = String(part.mimeType || "").toLowerCase();
    const data = part.body?.data;
    const isAttachment = Boolean(String(part.filename || "").trim());

    if (!isAttachment && typeof data === "string" && data) {
      if (mimeType === "text/plain") {
        candidates.push({ priority: 0, value: decodeBodyData(data) });
      } else if (mimeType === "text/html") {
        candidates.push({ priority: 1, value: htmlToText(decodeBodyData(data)) });
      }
    }

    for (const child of part.parts ?? []) visit(child);
  }

  visit(payload);
  candidates.sort((left, right) => left.priority - right.priority);
  return cleanMailBody(candidates.find((candidate) => candidate.value.trim())?.value);
}

export function normaliseMessage(message) {
  const headers = new Map(
    (message.payload?.headers ?? []).map((header) => [
      String(header.name || "").toLowerCase(),
      header.value || "",
    ]),
  );
  const internalTimestamp = Number(message.internalDate);
  const receivedAt = Number.isFinite(internalTimestamp)
    ? new Date(internalTimestamp).toISOString()
    : new Date(0).toISOString();
  const safeThreadId = /^[a-zA-Z0-9_-]+$/.test(message.threadId || "")
    ? message.threadId
    : message.id;

  return {
    id: String(message.id),
    threadId: String(message.threadId || message.id),
    sender: cleanMailText(headers.get("from"), "未知发件人", 320),
    subject: cleanMailText(headers.get("subject"), "（无主题）", 320),
    receivedAt,
    gmailUrl: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(safeThreadId)}`,
  };
}

export function normaliseDetailedMessage(message) {
  return {
    ...normaliseMessage(message),
    snippet: cleanMailText(message.snippet, "（无摘要）", 600),
    body: extractMessageBody(message.payload),
  };
}

async function mapInBatches(items, batchSize, mapper) {
  const results = [];
  for (let index = 0; index < items.length; index += batchSize) {
    const batch = items.slice(index, index + batchSize);
    results.push(...(await Promise.all(batch.map(mapper))));
  }
  return results;
}

export async function collectMessageRefs(listPage) {
  const messageRefs = [];
  let pageToken;

  do {
    const page = await listPage(pageToken);
    messageRefs.push(...(page.messages ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);

  return Array.from(
    new Map(
      messageRefs
        .filter((message) => typeof message?.id === "string" && message.id)
        .map((message) => [message.id, message]),
    ).values(),
  );
}

export class GmailClient {
  constructor({ appConfig, vault }) {
    this.config = appConfig;
    this.vault = vault;
    this.oauth = new google.auth.OAuth2(
      appConfig.googleClientId,
      appConfig.googleClientSecret,
      appConfig.googleRedirectUri,
    );

    this.oauth.on("tokens", (tokens) => {
      this.vault.mergeTokens(tokens).catch(() => undefined);
    });
  }

  isConfigured() {
    return Boolean(
      this.config.googleClientId && this.config.googleClientSecret,
    );
  }

  hasCredentials() {
    const credentials = this.oauth.credentials;
    return Boolean(credentials?.refresh_token || credentials?.access_token);
  }

  async restore() {
    if (!this.isConfigured()) return false;
    const tokens = await this.vault.loadTokens();
    if (!tokens) return false;
    this.oauth.setCredentials(tokens);
    return true;
  }

  createAuthorizationUrl({ state, codeChallenge }) {
    return this.oauth.generateAuthUrl({
      access_type: "offline",
      scope: [GMAIL_READONLY_SCOPE],
      include_granted_scopes: true,
      prompt: "consent",
      ...(this.config.allowedEmail ? { login_hint: this.config.allowedEmail } : {}),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
  }

  async exchangeCode({ code, codeVerifier }) {
    const { tokens } = await this.oauth.getToken({ code, codeVerifier });
    this.oauth.setCredentials(tokens);
    const profile = await this.getProfile();
    const email = String(profile.emailAddress || "").toLowerCase();

    if (this.config.allowedEmail && email !== this.config.allowedEmail) {
      this.oauth.setCredentials({});
      const error = new Error(
        `请使用 ${this.config.allowedEmail} 授权。当前选择的是 ${email || "未知账号"}。`,
      );
      error.code = "WRONG_GMAIL_ACCOUNT";
      throw error;
    }

    await this.vault.mergeTokens(tokens);
    return profile;
  }

  async getProfile() {
    const gmail = google.gmail({ version: "v1", auth: this.oauth });
    const response = await gmail.users.getProfile({ userId: "me" });
    return response.data;
  }

  async listMatchingMessages(query) {
    const gmail = google.gmail({ version: "v1", auth: this.oauth });
    const messageRefs = await collectMessageRefs(async (pageToken) => {
      const response = await gmail.users.messages.list({
        userId: "me",
        q: query,
        includeSpamTrash: true,
        maxResults: 100,
        pageToken,
      });
      return response.data;
    });

    const messages = await mapInBatches(messageRefs, 10, async (ref) => {
      const response = await gmail.users.messages.get({
        userId: "me",
        id: ref.id,
        format: "metadata",
        metadataHeaders: ["From", "Subject"],
      });
      return normaliseMessage(response.data);
    });

    return messages.sort(
      (left, right) =>
        new Date(left.receivedAt).getTime() - new Date(right.receivedAt).getTime(),
    );
  }

  async searchMessages(query, limit = 5) {
    const safeLimit = Math.min(10, Math.max(1, Number.parseInt(limit, 10) || 5));
    const safeQuery = String(query ?? "").trim().slice(0, 300);
    const gmail = google.gmail({ version: "v1", auth: this.oauth });
    const response = await gmail.users.messages.list({
      userId: "me",
      q: safeQuery || "in:anywhere",
      includeSpamTrash: true,
      maxResults: safeLimit,
    });

    const messages = await mapInBatches(
      (response.data.messages ?? []).slice(0, safeLimit),
      10,
      async (ref) => {
        const message = await gmail.users.messages.get({
          userId: "me",
          id: ref.id,
          format: "metadata",
          metadataHeaders: ["From", "Subject", "Date"],
        });
        return {
          ...normaliseMessage(message.data),
          snippet: cleanMailText(message.data.snippet, "（无摘要）", 600),
        };
      },
    );

    return messages.sort(
      (left, right) =>
        new Date(right.receivedAt).getTime() - new Date(left.receivedAt).getTime(),
    );
  }

  async getMessageDetails(messageId) {
    const safeId = String(messageId || "").trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(safeId)) {
      throw new Error("Invalid Gmail message id.");
    }

    const gmail = google.gmail({ version: "v1", auth: this.oauth });
    const response = await gmail.users.messages.get({
      userId: "me",
      id: safeId,
      format: "full",
    });
    return normaliseDetailedMessage(response.data);
  }

  async disconnectLocal() {
    this.oauth.setCredentials({});
    await this.vault.clear();
  }
}

const DEFAULT_API_BASE_URL = "https://api.telegram.org";

export const TELEGRAM_MESSAGE_CHUNK_SIZE = 4000;

const TOKEN_PATTERN = /^\d{5,20}:[A-Za-z0-9_-]{20,128}$/;
const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

function redact(value, secret) {
  return String(value ?? "")
    .split(secret)
    .join("[redacted]")
    .split(encodeURIComponent(secret))
    .join("[redacted]");
}

function createAbortError(method) {
  const error = new Error(`Telegram API ${method} request was aborted.`);
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function validateTelegramBotToken(token) {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    throw new TypeError("Telegram bot token has an invalid format.");
  }
  return token;
}

export class TelegramApiError extends Error {
  constructor(message, { method, status, errorCode, parameters } = {}) {
    super(message);
    this.name = "TelegramApiError";
    this.code = "TELEGRAM_API_ERROR";
    this.method = method;
    this.status = status;
    this.errorCode = errorCode;
    this.parameters = parameters;
  }
}

export function escapeTelegramHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function parseTelegramCommand(text, expectedBotUsername) {
  if (typeof text !== "string") return null;

  const match = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{1,64}))?(?=$|\s)(?:\s+([\s\S]*))?$/.exec(
    text,
  );
  if (!match) return null;

  const botUsername = match[2] ?? null;
  if (expectedBotUsername && botUsername) {
    const expected = String(expectedBotUsername).replace(/^@/, "");
    if (botUsername.toLowerCase() !== expected.toLowerCase()) return null;
  }

  return {
    command: match[1].toLowerCase(),
    botUsername,
    args: (match[3] ?? "").trim(),
  };
}

function hardChunkEnd(text, start, maxLength) {
  let end = Math.min(start + maxLength, text.length);
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);

  if (
    end < text.length &&
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  ) {
    end -= 1;
  }

  return end;
}

export function splitTelegramText(value, maxLength = TELEGRAM_MESSAGE_CHUNK_SIZE) {
  if (
    !Number.isInteger(maxLength) ||
    maxLength < 2 ||
    maxLength > TELEGRAM_MESSAGE_CHUNK_SIZE
  ) {
    throw new RangeError(
      `Telegram chunk length must be an integer from 2 to ${TELEGRAM_MESSAGE_CHUNK_SIZE}.`,
    );
  }

  const text = String(value ?? "");
  if (!text) return [];

  const chunks = [];
  let start = 0;

  while (text.length - start > maxLength) {
    const hardEnd = hardChunkEnd(text, start, maxLength);
    const candidate = text.slice(start, hardEnd);
    const newlineIndex = candidate.lastIndexOf("\n");
    let end = newlineIndex >= 0 ? start + newlineIndex + 1 : hardEnd;

    if (newlineIndex < 0) {
      for (let index = candidate.length - 1; index > 0; index -= 1) {
        if (/\s/u.test(candidate[index])) {
          end = start + index + 1;
          break;
        }
      }
    }

    chunks.push(text.slice(start, end));
    start = end;
  }

  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

export const chunkTelegramText = splitTelegramText;

export class TelegramApiClient {
  #token;

  constructor({
    token,
    fetchImpl,
    fetch: injectedFetch,
    dispatcher,
    baseUrl = DEFAULT_API_BASE_URL,
  } = {}) {
    this.#token = validateTelegramBotToken(token);
    const selectedFetch = fetchImpl ?? injectedFetch ?? globalThis.fetch;
    if (typeof selectedFetch !== "function") {
      throw new TypeError("A fetch implementation is required.");
    }

    this.fetch = selectedFetch;
    this.dispatcher = dispatcher;
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
  }

  async call(method, payload = {}, { signal } = {}) {
    if (typeof method !== "string" || !METHOD_PATTERN.test(method)) {
      throw new TypeError("Telegram API method name is invalid.");
    }
    if (
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    ) {
      throw new TypeError("Telegram API payload must be an object.");
    }
    if (signal?.aborted) throw createAbortError(method);

    let body;
    try {
      body = JSON.stringify(payload);
    } catch {
      throw new TypeError(`Telegram API ${method} payload is not serializable.`);
    }

    let response;
    try {
      response = await this.fetch(`${this.baseUrl}/bot${this.#token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      });
    } catch {
      if (signal?.aborted) throw createAbortError(method);
      const error = new Error(`Telegram API ${method} request failed.`);
      error.name = "TelegramNetworkError";
      error.code = "TELEGRAM_NETWORK_ERROR";
      throw error;
    }

    let data;
    try {
      const responseText = await response.text();
      data = JSON.parse(responseText);
    } catch {
      if (signal?.aborted) throw createAbortError(method);
      throw new TelegramApiError(
        `Telegram API ${method} returned an invalid JSON response (HTTP ${response?.status ?? "unknown"}).`,
        { method, status: response?.status },
      );
    }

    if (!response.ok || data?.ok !== true) {
      const status = Number.isInteger(response.status)
        ? response.status
        : undefined;
      const errorCode = Number.isInteger(data?.error_code)
        ? data.error_code
        : undefined;
      const codes = [
        status === undefined ? null : `HTTP ${status}`,
        errorCode === undefined ? null : `Telegram ${errorCode}`,
      ].filter(Boolean);
      const description = data?.description
        ? `: ${redact(data.description, this.#token)}`
        : "";
      const suffix = codes.length ? ` (${codes.join(", ")})` : "";

      throw new TelegramApiError(
        `Telegram API ${method} failed${suffix}${description}`,
        {
          method,
          status,
          errorCode,
          parameters: data?.parameters,
        },
      );
    }

    return data.result;
  }

  getMe(options) {
    return this.call("getMe", {}, options);
  }

  deleteWebhook(dropPendingUpdates, options) {
    if (
      dropPendingUpdates !== undefined &&
      typeof dropPendingUpdates !== "boolean"
    ) {
      throw new TypeError("dropPendingUpdates must be a boolean when provided.");
    }

    const payload =
      dropPendingUpdates === undefined
        ? {}
        : { drop_pending_updates: dropPendingUpdates };
    return this.call("deleteWebhook", payload, options);
  }

  setMyCommands(commands, options) {
    if (!Array.isArray(commands)) {
      throw new TypeError("Telegram bot commands must be an array.");
    }
    return this.call("setMyCommands", { commands }, options);
  }

  getUpdates(offset, timeout = 30, signal) {
    if (offset !== undefined && !Number.isInteger(offset)) {
      throw new TypeError("Telegram update offset must be an integer.");
    }
    if (!Number.isInteger(timeout) || timeout < 0) {
      throw new TypeError("Telegram long-poll timeout must be a non-negative integer.");
    }

    const payload = { timeout };
    if (offset !== undefined) payload.offset = offset;
    return this.call("getUpdates", payload, { signal });
  }

  sendMessage(chatId, text, extra = {}) {
    if (chatId === undefined || chatId === null || chatId === "") {
      throw new TypeError("Telegram chat id is required.");
    }
    if (typeof text !== "string" || !text) {
      throw new TypeError("Telegram message text is required.");
    }
    if (extra === null || typeof extra !== "object" || Array.isArray(extra)) {
      throw new TypeError("Telegram sendMessage options must be an object.");
    }

    return this.call("sendMessage", {
      ...extra,
      chat_id: chatId,
      text,
    });
  }
}

export const TelegramApi = TelegramApiClient;

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(serverDir, "..");

dotenv.config({ path: path.join(rootDir, ".env") });

function parsePort(value) {
  const port = Number.parseInt(value ?? "4173", 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("PORT must be an integer between 1024 and 65535.");
  }
  return port;
}

function parseBoolean(value, fallback) {
  if (value == null || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(String(value).toLowerCase());
}

function parseIntegerInRange(value, fallback, minimum, maximum, label) {
  if (value == null || value === "") return fallback;
  const number = Number.parseInt(value, 10);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return number;
}

function parseHost(value) {
  const host = String(value || "127.0.0.1").trim().toLowerCase();
  if (host !== "127.0.0.1") {
    throw new Error("HOST must remain 127.0.0.1 so the service stays local-only.");
  }
  return host;
}

function parseProxyUrl(value, label = "PROXY_URL") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`${label} must use http:// or https://.`);
  }
  return parsed.toString();
}

function loadGoogleOAuthClient(filePath) {
  if (!filePath) return null;

  const resolvedPath = path.resolve(filePath);
  let document;
  try {
    document = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    const wrapped = new Error(`Unable to read GOOGLE_OAUTH_CLIENT_FILE: ${resolvedPath}`);
    wrapped.cause = error;
    throw wrapped;
  }

  const client = document.installed ?? document.web;
  if (!client?.client_id || !client?.client_secret) {
    throw new Error(
      "GOOGLE_OAUTH_CLIENT_FILE must contain an installed or web OAuth client.",
    );
  }

  return {
    clientId: String(client.client_id).trim(),
    clientSecret: String(client.client_secret).trim(),
  };
}

function loadOptionalSecret(filePath) {
  if (!filePath) return "";
  try {
    return fs.readFileSync(path.resolve(filePath), "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return "";
    const wrapped = new Error(`Unable to read secret file: ${path.resolve(filePath)}`);
    wrapped.cause = error;
    throw wrapped;
  }
}

const port = parsePort(process.env.PORT);
const oauthClient = loadGoogleOAuthClient(
  process.env.GOOGLE_OAUTH_CLIENT_FILE?.trim(),
);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(rootDir, "data"));
const telegramBotTokenFile = path.resolve(
  process.env.TELEGRAM_BOT_TOKEN_FILE?.trim() ||
    path.join(dataDir, "telegram-bot-token.txt"),
);
const telegramBotToken =
  process.env.TELEGRAM_BOT_TOKEN?.trim() || loadOptionalSecret(telegramBotTokenFile);
const telegramOwnerUserId = String(process.env.TELEGRAM_OWNER_USER_ID || "").trim();

if (telegramOwnerUserId && !/^\d{1,20}$/.test(telegramOwnerUserId)) {
  throw new Error("TELEGRAM_OWNER_USER_ID must contain digits only.");
}

export const config = Object.freeze({
  rootDir,
  publicDir: path.join(rootDir, "public"),
  dataDir,
  host: parseHost(process.env.HOST),
  port,
  googleClientId:
    process.env.GOOGLE_CLIENT_ID?.trim() || oauthClient?.clientId || "",
  googleClientSecret:
    process.env.GOOGLE_CLIENT_SECRET?.trim() || oauthClient?.clientSecret || "",
  googleRedirectUri:
    process.env.GOOGLE_REDIRECT_URI?.trim() ||
    `http://localhost:${port}`,
  allowedEmail: String(process.env.ALLOWED_GMAIL_ADDRESS || "")
    .trim()
    .toLowerCase(),
  windowsNotifications: parseBoolean(process.env.WINDOWS_NOTIFICATIONS, true),
  telegramBotToken,
  telegramBotTokenFile,
  telegramOwnerUserId,
  telegramNotifyNewMail: parseBoolean(process.env.TELEGRAM_NOTIFY_NEW_MAIL, true),
  telegramMailPollSeconds: parseIntegerInRange(
    process.env.TELEGRAM_MAIL_POLL_SECONDS,
    120,
    30,
    3600,
    "TELEGRAM_MAIL_POLL_SECONDS",
  ),
  telegramProxyUrl: parseProxyUrl(process.env.TELEGRAM_PROXY_URL, "TELEGRAM_PROXY_URL"),
  imapProxyUrl: parseProxyUrl(
    process.env.IMAP_PROXY_URL || process.env.IMAP163_PROXY_URL,
    "IMAP_PROXY_URL",
  ),
  imap163ProxyUrl: parseProxyUrl(
    process.env.IMAP_PROXY_URL || process.env.IMAP163_PROXY_URL,
    "IMAP_PROXY_URL",
  ),
  telegramNotify163NewMail: parseBoolean(
    process.env.TELEGRAM_NOTIFY_163_NEW_MAIL,
    true,
  ),
});

export function oauthConfigured(appConfig = config) {
  return Boolean(appConfig.googleClientId && appConfig.googleClientSecret);
}

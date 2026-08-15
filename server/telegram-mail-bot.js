import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { hardenPrivateFile } from "./file-security.js";
import {
  parseTelegramCommand,
  splitTelegramText,
} from "./telegram-api.js";

const COMMANDS = [
  { command: "start", description: "显示使用说明与连接状态" },
  { command: "latest", description: "查看最近邮件，例如 /latest 5" },
  { command: "unread", description: "查看未读邮件，例如 /unread 5" },
  { command: "search", description: "使用 Gmail 查询语法搜索" },
  { command: "latest163", description: "查看最近 163 邮件" },
  { command: "unread163", description: "查看未读 163 邮件" },
  { command: "search163", description: "按关键词搜索 163 邮件" },
  { command: "read", description: "读取上一批结果中的邮件正文" },
  { command: "status", description: "查看 Bot 与邮箱状态" },
  { command: "help", description: "显示帮助" },
];

const HELP_TEXT = [
  "邮箱只读 Bot",
  "",
  "/latest 5  查看最近 5 封邮件",
  "/unread 5  查看最近 5 封未读邮件",
  "/search from:example.com newer_than:7d",
  "/latest163 5  查看最近 5 封 163 邮件",
  "/unread163 5  查看最近 5 封未读 163 邮件",
  "/search163 关键词  搜索 163 邮件",
  "/read 1  读取上一批结果中的第 1 封正文",
  "/status  查看连接状态",
  "",
  "Gmail 和 163 均为只读，不会发送、删除、归档或把邮件标记为已读。",
].join("\n");

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""), "utf8");
  const b = Buffer.from(String(right || ""), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function parseMailLimit(value, fallback = 5) {
  const raw = String(value ?? "").trim();
  if (!raw) return fallback;
  if (!/^\d{1,2}$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return parsed >= 1 && parsed <= 10 ? parsed : null;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知时间";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function normaliseOutput(value, fallback, maxLength) {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .trim();
  return (cleaned || fallback).slice(0, maxLength);
}

export function formatMailList(title, messages) {
  if (!messages.length) return `${title}\n\n没有找到符合条件的邮件。`;
  const items = messages.map((message, index) => {
    const provider = message.provider === "imap163" ? "163邮箱" : "Gmail";
    const webUrl = message.webUrl || message.gmailUrl;
    return [
      `${index + 1}. ${normaliseOutput(message.subject, "（无主题）", 320)}`,
      `来源：${provider}`,
      `发件人：${normaliseOutput(message.sender, "未知发件人", 320)}`,
      `时间：${formatDate(message.receivedAt)}`,
      `摘要：${normaliseOutput(message.snippet, "（无摘要）", 500)}`,
      ...(webUrl ? [`打开：${webUrl}`] : []),
    ].join("\n");
  });
  return `${title}\n\n${items.join("\n\n")}`;
}

export function formatMailDetails(message) {
  const provider = message.provider === "imap163" ? "163邮箱" : "Gmail";
  const webUrl = message.webUrl || message.gmailUrl;
  return [
    normaliseOutput(message.subject, "（无主题）", 320),
    `来源：${provider}`,
    `发件人：${normaliseOutput(message.sender, "未知发件人", 320)}`,
    `时间：${formatDate(message.receivedAt)}`,
    ...(webUrl ? [`打开：${webUrl}`] : []),
    "",
    normaliseOutput(message.body, "（邮件没有可显示的纯文本正文）", 3600),
  ].join("\n");
}

export class TelegramMailBot {
  constructor({ api, gmail, imap163 = null, stateStore, appConfig, logger = console }) {
    this.api = api;
    this.gmail = gmail;
    this.imap163 = imap163;
    this.stateStore = stateStore;
    this.config = appConfig;
    this.logger = logger;
    this.botUsername = "";
    this.pairingCode = null;
    this.pairingFile = path.join(appConfig.dataDir, "telegram-pairing-code.txt");
    this.running = false;
    this.updateOffset = undefined;
    this.abortController = null;
    this.pollPromise = null;
    this.mailTimer = null;
    this.lastResults = [];
    this.lastMailErrorKeys = new Map();
  }

  async start() {
    await this.stateStore.init();
    const startupController = new AbortController();
    const startupTimer = setTimeout(() => startupController.abort(), 20_000);
    let me;
    try {
      me = await this.api.getMe({ signal: startupController.signal });
      this.botUsername = String(me.username || "");
      const webhook = await this.api.call(
        "getWebhookInfo",
        {},
        { signal: startupController.signal },
      );
      if (webhook?.url) {
        await this.api.deleteWebhook(false, { signal: startupController.signal });
      }
      await this.api.setMyCommands(COMMANDS, {
        signal: startupController.signal,
      });
    } finally {
      clearTimeout(startupTimer);
    }

    if (!this.stateStore.snapshot().ownerUserId) {
      await this.createPairingCode();
    } else {
      await fs.rm(this.pairingFile, { force: true });
    }

    this.running = true;
    this.abortController = new AbortController();
    this.pollPromise = this.pollUpdates();
    this.scheduleMailCheck(5_000);
    this.logger.log(
      `Telegram Gmail bot @${this.botUsername || "unknown"} is running.`,
    );
    return me;
  }

  async stop() {
    this.running = false;
    this.abortController?.abort();
    if (this.mailTimer) clearTimeout(this.mailTimer);
    await this.pollPromise?.catch(() => undefined);
  }

  async createPairingCode() {
    this.pairingCode = crypto.randomBytes(6).toString("hex").toUpperCase();
    await fs.mkdir(this.config.dataDir, { recursive: true });
    await fs.writeFile(this.pairingFile, `${this.pairingCode}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    hardenPrivateFile(this.pairingFile);
    this.logger.log(`Telegram pairing code written to ${this.pairingFile}`);
  }

  scheduleMailCheck(delayMilliseconds = this.config.telegramMailPollSeconds * 1000) {
    if (
      !this.running ||
      (!this.config.telegramNotifyNewMail && !this.config.telegramNotify163NewMail)
    ) return;
    if (this.mailTimer) clearTimeout(this.mailTimer);
    this.mailTimer = setTimeout(async () => {
      try {
        await this.checkNewMail();
      } catch (error) {
        this.logger.error(`Telegram mail polling failed: ${error.message}`);
      } finally {
        this.scheduleMailCheck();
      }
    }, delayMilliseconds);
  }

  async pollUpdates() {
    let backoffMilliseconds = 1_000;
    while (this.running) {
      try {
        const updates = await this.api.getUpdates(
          this.updateOffset,
          25,
          this.abortController.signal,
        );
        backoffMilliseconds = 1_000;
        for (const update of updates ?? []) {
          if (Number.isInteger(update.update_id)) this.updateOffset = update.update_id + 1;
          await this.handleUpdate(update).catch(async (error) => {
            this.logger.error(`Telegram update failed: ${error.message}`);
            const chatId = update.message?.chat?.id;
            if (chatId && this.isOwnerMessage(update.message)) {
              await this.sendText(chatId, "处理请求时发生错误，请稍后重试。").catch(() => undefined);
            }
          });
        }
      } catch (error) {
        if (!this.running || error?.name === "AbortError") break;
        this.logger.error(`Telegram polling failed: ${error.message}`);
        await delay(backoffMilliseconds);
        backoffMilliseconds = Math.min(30_000, backoffMilliseconds * 2);
      }
    }
  }

  isOwnerMessage(message) {
    const state = this.stateStore.snapshot();
    return Boolean(
      state.ownerUserId &&
        message?.chat?.type === "private" &&
        String(message.from?.id) === state.ownerUserId &&
        String(message.chat?.id) === state.ownerChatId,
    );
  }

  async handleUpdate(update) {
    const message = update?.message;
    if (!message || message.chat?.type !== "private" || typeof message.text !== "string") return;
    const parsed = parseTelegramCommand(message.text, this.botUsername);
    if (!parsed) return;

    if (!this.stateStore.snapshot().ownerUserId) {
      await this.handlePairing(message, parsed);
      return;
    }
    if (!this.isOwnerMessage(message)) return;

    switch (parsed.command) {
      case "start":
      case "help":
        await this.sendText(message.chat.id, HELP_TEXT);
        break;
      case "status":
        await this.sendStatus(message.chat.id);
        break;
      case "latest":
        await this.sendSearch(message.chat.id, "最近收件箱邮件", "in:inbox", parsed.args);
        break;
      case "unread":
        await this.sendSearch(message.chat.id, "未读收件箱邮件", "is:unread in:inbox", parsed.args);
        break;
      case "search":
        await this.handleSearchCommand(message.chat.id, parsed.args);
        break;
      case "latest163":
        await this.sendImap163List(message.chat.id, "最近 163 收件箱邮件", "latest", parsed.args);
        break;
      case "unread163":
        await this.sendImap163List(message.chat.id, "未读 163 收件箱邮件", "unread", parsed.args);
        break;
      case "search163":
        await this.handleImap163Search(message.chat.id, parsed.args);
        break;
      case "read":
        await this.handleReadCommand(message.chat.id, parsed.args);
        break;
      default:
        await this.sendText(message.chat.id, "未知命令。发送 /help 查看用法。");
    }
  }

  async handlePairing(message, parsed) {
    if (parsed.command !== "pair" || !safeEqual(parsed.args.toUpperCase(), this.pairingCode)) {
      await this.sendText(message.chat.id, "这是私人 Bot。请使用本机生成的一次性配对码。\n格式：/pair 配对码");
      return;
    }

    await this.stateStore.update((draft) => {
      draft.ownerUserId = String(message.from.id);
      draft.ownerChatId = String(message.chat.id);
      draft.pairedAt = new Date().toISOString();
      draft.baselineReady = false;
      draft.seenMessageIds = [];
      draft.imap163BaselineReady = false;
      draft.imap163AccountFingerprint = null;
      draft.imap163UidValidity = null;
      draft.imap163LastProcessedUid = 0;
    });
    this.pairingCode = null;
    await fs.rm(this.pairingFile, { force: true });
    await this.sendText(message.chat.id, `绑定成功。\n\n${HELP_TEXT}`);
    this.scheduleMailCheck(1_000);
  }

  ensureGmailConnected() {
    if (!this.gmail.hasCredentials()) {
      const error = new Error(
        `Gmail 尚未授权。请在这台电脑打开 http://localhost:${this.config.port} 完成连接。`,
      );
      error.code = "GMAIL_NOT_CONNECTED";
      throw error;
    }
  }

  ensureImap163Configured() {
    if (!this.imap163?.isConfigured()) {
      const error = new Error(
        `163 邮箱尚未配置。请在这台电脑打开 http://localhost:${this.config.port} 完成连接。`,
      );
      error.code = "IMAP163_NOT_CONFIGURED";
      throw error;
    }
  }

  async sendStatus(chatId) {
    const state = this.stateStore.snapshot();
    await this.sendText(
      chatId,
      [
        "连接状态",
        "",
        `Telegram：已绑定${this.botUsername ? ` @${this.botUsername}` : ""}`,
        `Gmail：${this.gmail.hasCredentials() ? "已授权（只读）" : "未授权"}`,
        `163邮箱：${this.imap163?.isConfigured() ? "已配置（只读 IMAP）" : "未配置"}`,
        `Gmail 新邮件提醒：${this.config.telegramNotifyNewMail ? "已开启" : "已关闭"}`,
        `163 新邮件提醒：${this.config.telegramNotify163NewMail ? "已开启" : "已关闭"}`,
        `检查间隔：${this.config.telegramMailPollSeconds} 秒`,
        `Gmail 基线：${state.baselineReady ? "已建立" : "待建立"}`,
        `163 基线：${state.imap163BaselineReady ? "已建立" : "待建立"}`,
      ].join("\n"),
    );
  }

  async sendSearch(chatId, title, query, rawLimit) {
    const limit = parseMailLimit(rawLimit);
    if (!limit) {
      await this.sendText(chatId, "数量必须是 1 到 10，例如 /latest 5。");
      return;
    }
    this.ensureGmailConnected();
    const messages = await this.gmail.searchMessages(query, limit);
    this.lastResults = messages.map((message) => ({
      provider: "gmail",
      id: message.id,
    }));
    await this.sendText(chatId, formatMailList(title, messages));
    if (messages.length) {
      await this.sendText(chatId, "发送 /read 序号 可以读取对应邮件正文，例如 /read 1。");
    }
  }

  async handleSearchCommand(chatId, args) {
    const query = String(args || "").trim();
    if (!query) {
      await this.sendText(chatId, "请提供 Gmail 查询，例如 /search from:example.com newer_than:7d");
      return;
    }
    if (query.length > 300) {
      await this.sendText(chatId, "查询条件过长，请控制在 300 个字符以内。");
      return;
    }
    this.ensureGmailConnected();
    const messages = await this.gmail.searchMessages(query, 10);
    this.lastResults = messages.map((message) => ({
      provider: "gmail",
      id: message.id,
    }));
    await this.sendText(chatId, formatMailList(`搜索：${query}`, messages));
    if (messages.length) {
      await this.sendText(chatId, "发送 /read 序号 可以读取对应邮件正文，例如 /read 1。");
    }
  }

  setImap163Results(messages) {
    this.lastResults = messages.map((message) => ({
      provider: "imap163",
      uid: message.uid,
      uidValidity: message.uidValidity,
      accountFingerprint: message.accountFingerprint,
    }));
  }

  async sendImap163List(chatId, title, mode, rawLimit) {
    const limit = parseMailLimit(rawLimit);
    if (!limit) {
      await this.sendText(chatId, "数量必须是 1 到 10，例如 /latest163 5。");
      return;
    }
    this.ensureImap163Configured();
    const messages = mode === "unread"
      ? await this.imap163.listUnread(limit)
      : await this.imap163.listLatest(limit);
    this.setImap163Results(messages);
    await this.sendText(chatId, formatMailList(title, messages));
    if (messages.length) {
      await this.sendText(chatId, "发送 /read 序号 可以读取对应邮件正文，例如 /read 1。");
    }
  }

  async handleImap163Search(chatId, args) {
    const query = String(args || "").trim();
    if (!query) {
      await this.sendText(chatId, "请提供关键词，例如 /search163 账单。");
      return;
    }
    if (query.length > 200) {
      await this.sendText(chatId, "163 搜索关键词过长，请控制在 200 个字符以内。");
      return;
    }
    this.ensureImap163Configured();
    const messages = await this.imap163.searchMessages(query, 10);
    this.setImap163Results(messages);
    await this.sendText(chatId, formatMailList(`163 搜索：${query}`, messages));
    if (messages.length) {
      await this.sendText(chatId, "发送 /read 序号 可以读取对应邮件正文，例如 /read 1。");
    }
  }

  async handleReadCommand(chatId, args) {
    const index = Number.parseInt(String(args || ""), 10);
    if (!/^\d{1,2}$/.test(String(args || "").trim()) || index < 1 || index > this.lastResults.length) {
      await this.sendText(chatId, "请先查询 Gmail 或 163 邮件，再发送有效序号，例如 /read 1。");
      return;
    }
    const reference = this.lastResults[index - 1];
    let message;
    if (reference.provider === "imap163") {
      this.ensureImap163Configured();
      message = await this.imap163.getMessageDetails(reference);
    } else {
      this.ensureGmailConnected();
      message = await this.gmail.getMessageDetails(reference.id);
    }
    await this.sendText(chatId, formatMailDetails(message));
  }

  async sendText(chatId, text) {
    for (const chunk of splitTelegramText(text)) {
      await this.api.sendMessage(chatId, chunk, {
        disable_web_page_preview: true,
        protect_content: true,
      });
    }
  }

  async checkNewMail() {
    const checks = [];
    if (this.config.telegramNotifyNewMail) {
      checks.push(this.runMailCheck("gmail", () => this.checkNewGmailMail()));
    }
    if (this.config.telegramNotify163NewMail && this.imap163?.isConfigured()) {
      checks.push(this.runMailCheck("imap163", () => this.checkNewImap163Mail()));
    }
    await Promise.all(checks);
  }

  async runMailCheck(provider, operation) {
    try {
      await operation();
      this.lastMailErrorKeys.delete(provider);
    } catch (error) {
      const key = error?.code || error?.name || `${provider}-mail-check`;
      if (this.lastMailErrorKeys.get(provider) !== key) {
        this.logger.error(`${provider} mail check failed: ${error.message}`);
        this.lastMailErrorKeys.set(provider, key);
      }
    }
  }

  async checkNewGmailMail() {
    const state = this.stateStore.snapshot();
    if (!state.ownerChatId || !this.gmail.hasCredentials()) return;

    const messages = await this.gmail.searchMessages("is:unread in:inbox newer_than:2d", 10);
    const currentIds = messages.map((message) => message.id);
    if (!state.baselineReady) {
      await this.stateStore.update((draft) => {
        draft.baselineReady = true;
        draft.seenMessageIds = currentIds;
      });
      return;
    }

    const seen = new Set(state.seenMessageIds);
    const newMessages = messages.filter((message) => !seen.has(message.id)).reverse();
    for (const message of newMessages) {
      await this.sendText(state.ownerChatId, formatMailList("收到新邮件", [message]));
      await this.stateStore.update((draft) => {
        draft.seenMessageIds = [...draft.seenMessageIds, message.id].slice(-500);
      });
    }
  }

  async checkNewImap163Mail() {
    const state = this.stateStore.snapshot();
    if (!state.ownerChatId || !this.imap163?.isConfigured()) return;

    const snapshot = await this.imap163.getNewUnreadSnapshot(
      state.imap163LastProcessedUid,
      10,
    );
    if (
      !state.imap163BaselineReady ||
      state.imap163AccountFingerprint !== snapshot.accountFingerprint ||
      state.imap163UidValidity !== snapshot.uidValidity
    ) {
      await this.stateStore.update((draft) => {
        draft.imap163BaselineReady = true;
        draft.imap163AccountFingerprint = snapshot.accountFingerprint;
        draft.imap163UidValidity = snapshot.uidValidity;
        draft.imap163LastProcessedUid = snapshot.lastUid;
      });
      return;
    }

    for (const message of snapshot.messages) {
      await this.sendText(
        state.ownerChatId,
        formatMailList("163 收到新邮件", [message]),
      );
      await this.stateStore.update((draft) => {
        draft.imap163AccountFingerprint = snapshot.accountFingerprint;
        draft.imap163UidValidity = snapshot.uidValidity;
        draft.imap163LastProcessedUid = Math.max(
          draft.imap163LastProcessedUid,
          message.uid,
        );
      });
    }

    if (snapshot.messages.length < 10) {
      await this.stateStore.update((draft) => {
        draft.imap163AccountFingerprint = snapshot.accountFingerprint;
        draft.imap163UidValidity = snapshot.uidValidity;
        draft.imap163LastProcessedUid = Math.max(
          draft.imap163LastProcessedUid,
          snapshot.lastUid,
        );
      });
    }
  }
}

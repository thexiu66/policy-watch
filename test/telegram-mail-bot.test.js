import assert from "node:assert/strict";
import test from "node:test";

import {
  formatMailDetails,
  formatMailList,
  parseMailLimit,
  TelegramMailBot,
} from "../server/telegram-mail-bot.js";

const message = {
  id: "abc",
  sender: "sender@example.com",
  subject: "Subject",
  receivedAt: "2026-08-10T01:02:00.000Z",
  snippet: "Preview",
  body: "Full body",
  gmailUrl: "https://mail.google.com/mail/u/0/#all/abc",
};

test("parseMailLimit accepts only 1 through 10", () => {
  assert.equal(parseMailLimit(""), 5);
  assert.equal(parseMailLimit("1"), 1);
  assert.equal(parseMailLimit("10"), 10);
  assert.equal(parseMailLimit("0"), null);
  assert.equal(parseMailLimit("11"), null);
  assert.equal(parseMailLimit("five"), null);
});

test("mail list output is readable and contains the Gmail link", () => {
  const output = formatMailList("最近邮件", [message]);
  assert.match(output, /最近邮件/);
  assert.match(output, /1\. Subject/);
  assert.match(output, /sender@example\.com/);
  assert.match(output, /https:\/\/mail\.google\.com/);
});

test("mail detail output includes body and remains plain text", () => {
  const output = formatMailDetails({ ...message, subject: "<b>Not markup</b>" });
  assert.match(output, /<b>Not markup<\/b>/);
  assert.match(output, /Full body/);
});

function createMemoryState(ownerUserId = "123") {
  let state = {
    ownerUserId,
    ownerChatId: ownerUserId,
    pairedAt: ownerUserId ? "2026-08-10T00:00:00.000Z" : null,
    baselineReady: false,
    seenMessageIds: [],
    imap163BaselineReady: false,
    imap163AccountFingerprint: null,
    imap163UidValidity: null,
    imap163LastProcessedUid: 0,
  };
  return {
    snapshot: () => structuredClone(state),
    update: async (mutator) => {
      const draft = structuredClone(state);
      await mutator(draft);
      state = draft;
      return structuredClone(state);
    },
  };
}

function createBot({ ownerUserId = "123", searchMessages, imap163 = null } = {}) {
  const sent = [];
  const gmailCalls = [];
  const stateStore = createMemoryState(ownerUserId);
  const bot = new TelegramMailBot({
    api: {
      sendMessage: async (chatId, text, extra) => sent.push({ chatId, text, extra }),
    },
    gmail: {
      hasCredentials: () => true,
      searchMessages: async (query, limit) => {
        gmailCalls.push({ query, limit });
        return searchMessages ? searchMessages(query, limit) : [message];
      },
      getMessageDetails: async () => message,
    },
    imap163,
    stateStore,
    appConfig: {
      dataDir: ".",
      port: 4173,
      telegramNotifyNewMail: true,
      telegramNotify163NewMail: Boolean(imap163),
      telegramMailPollSeconds: 120,
    },
    logger: { log() {}, error() {} },
  });
  bot.botUsername = "mail_reader_bot";
  return { bot, sent, gmailCalls, stateStore };
}

test("non-owner and group messages cannot trigger a Gmail read", async () => {
  const { bot, sent, gmailCalls } = createBot();
  await bot.handleUpdate({
    message: { text: "/latest 5", from: { id: 999 }, chat: { id: 999, type: "private" } },
  });
  await bot.handleUpdate({
    message: { text: "/latest 5", from: { id: 123 }, chat: { id: -100, type: "group" } },
  });

  assert.equal(gmailCalls.length, 0);
  assert.equal(sent.length, 0);
});

test("the paired private owner can search mail", async () => {
  const { bot, sent, gmailCalls } = createBot();
  await bot.handleUpdate({
    message: { text: "/unread 3", from: { id: 123 }, chat: { id: 123, type: "private" } },
  });

  assert.deepEqual(gmailCalls, [{ query: "is:unread in:inbox", limit: 3 }]);
  assert.match(sent[0].text, /未读收件箱邮件/);
  assert.match(sent[1].text, /\/read 1/);
  assert.equal(sent[0].extra.protect_content, true);
});

test("new-mail polling establishes a silent baseline before notifying", async () => {
  let run = 0;
  const secondMessage = { ...message, id: "def", subject: "New arrival" };
  const { bot, sent, stateStore } = createBot({
    searchMessages: async () => {
      run += 1;
      return run === 1 ? [message] : [secondMessage, message];
    },
  });

  await bot.checkNewMail();
  assert.equal(sent.length, 0);
  assert.equal(stateStore.snapshot().baselineReady, true);
  assert.deepEqual(stateStore.snapshot().seenMessageIds, ["abc"]);

  await bot.checkNewMail();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /New arrival/);
});

test("163 list and generic read preserve the provider reference", async () => {
  const calls = [];
  const imapMessage = {
    ...message,
    id: "42",
    uid: 42,
    uidValidity: "99",
    accountFingerprint: "0123456789abcdef",
    provider: "imap163",
    webUrl: "https://email.163.com/",
    gmailUrl: undefined,
  };
  const imap163 = {
    isConfigured: () => true,
    listLatest: async (limit) => {
      calls.push({ method: "latest", limit });
      return [imapMessage];
    },
    getMessageDetails: async (reference) => {
      calls.push({ method: "read", reference });
      return { ...imapMessage, body: "163 full body" };
    },
  };
  const { bot, sent } = createBot({ imap163 });

  await bot.handleUpdate({
    message: { text: "/latest163 2", from: { id: 123 }, chat: { id: 123, type: "private" } },
  });
  await bot.handleUpdate({
    message: { text: "/read 1", from: { id: 123 }, chat: { id: 123, type: "private" } },
  });

  assert.deepEqual(calls, [
    { method: "latest", limit: 2 },
    {
      method: "read",
      reference: {
        provider: "imap163",
        uid: 42,
        uidValidity: "99",
        accountFingerprint: "0123456789abcdef",
      },
    },
  ]);
  assert.match(sent[0].text, /来源：163邮箱/);
  assert.match(sent.at(-1).text, /163 full body/);
});

test("163 notification baseline is silent and advances only after delivery", async () => {
  let snapshotRun = 0;
  const imapMessage = {
    ...message,
    id: "101",
    uid: 101,
    uidValidity: "77",
    accountFingerprint: "0123456789abcdef",
    provider: "imap163",
    providerKey: "0123456789abcdef:77:101",
    webUrl: "https://email.163.com/",
  };
  const imap163 = {
    isConfigured: () => true,
    getNewUnreadSnapshot: async () => {
      snapshotRun += 1;
      return snapshotRun === 1
        ? {
          accountFingerprint: "0123456789abcdef",
          uidValidity: "77",
          lastUid: 100,
          messages: [],
        }
        : {
          accountFingerprint: "0123456789abcdef",
          uidValidity: "77",
          lastUid: 101,
          messages: [imapMessage],
        };
    },
  };
  const { bot, sent, stateStore } = createBot({ imap163 });

  await bot.checkNewImap163Mail();
  assert.equal(sent.length, 0);
  assert.equal(stateStore.snapshot().imap163LastProcessedUid, 100);

  await bot.checkNewImap163Mail();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /163 收到新邮件/);
  assert.equal(stateStore.snapshot().imap163LastProcessedUid, 101);
});

test("switching 163 accounts silently rebuilds the notification baseline", async () => {
  let snapshotRun = 0;
  const imap163 = {
    isConfigured: () => true,
    getNewUnreadSnapshot: async () => {
      snapshotRun += 1;
      return {
        accountFingerprint:
          snapshotRun === 1 ? "0123456789abcdef" : "fedcba9876543210",
        uidValidity: "77",
        lastUid: 101,
        messages: snapshotRun === 1
          ? []
          : [{ ...message, uid: 101, uidValidity: "77", provider: "imap163" }],
      };
    },
  };
  const { bot, sent, stateStore } = createBot({ imap163 });

  await bot.checkNewImap163Mail();
  await bot.checkNewImap163Mail();

  assert.equal(sent.length, 0);
  assert.equal(
    stateStore.snapshot().imap163AccountFingerprint,
    "fedcba9876543210",
  );
  assert.equal(stateStore.snapshot().imap163LastProcessedUid, 101);
});

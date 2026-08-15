import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";

import {
  findPreferredTextPart,
  Imap163Client,
  normaliseImap163Message,
} from "../server/imap163-client.js";

test("findPreferredTextPart prefers inline plain text and ignores attachments", () => {
  const result = findPreferredTextPart({
    type: "multipart/mixed",
    childNodes: [
      { part: "1", type: "text/html" },
      { part: "2", type: "text/plain", disposition: "attachment" },
      { part: "3", type: "text/plain" },
    ],
  });
  assert.deepEqual(result, { part: "3", type: "text/plain", priority: 0 });
});

test("findPreferredTextPart ignores text nested inside an attached message", () => {
  const result = findPreferredTextPart({
    type: "multipart/mixed",
    childNodes: [
      { part: "1", type: "text/html" },
      {
        part: "2",
        type: "message/rfc822",
        disposition: "attachment",
        childNodes: [{ part: "2.1", type: "text/plain" }],
      },
    ],
  });
  assert.deepEqual(result, { part: "1", type: "text/html", priority: 1 });
});

test("normaliseImap163Message creates a stable provider key without changing flags", () => {
  const message = normaliseImap163Message(
    {
      uid: 42,
      internalDate: "2026-08-10T01:00:00.000Z",
      flags: new Set(),
      envelope: {
        subject: " Subject ",
        from: [{ name: "Sender", address: "sender@163.com" }],
      },
    },
    "99",
    "Preview body",
    "0123456789abcdef",
  );
  assert.equal(message.providerKey, "0123456789abcdef:99:42");
  assert.equal(message.accountFingerprint, "0123456789abcdef");
  assert.equal(message.sender, "Sender <sender@163.com>");
  assert.equal(message.seen, false);
  assert.equal(message.webUrl, "https://email.163.com/");
});

class FakeImapClient extends EventEmitter {
  constructor() {
    super();
    this.mailbox = { uidValidity: 99n, uidNext: 13, path: "INBOX", readOnly: true };
    this.lockOptions = null;
    this.searchCriteria = null;
    this.loggedOut = false;
  }

  async connect() {}

  async getMailboxLock(path, options) {
    this.lockOptions = { path, ...options };
    return { release() {} };
  }

  async search(criteria) {
    this.searchCriteria = criteria;
    return [10, 11, 12];
  }

  async fetchAll(uids) {
    return uids.map((uid) => ({
      uid,
      internalDate: new Date(`2026-08-${uid}T00:00:00.000Z`),
      flags: new Set(),
      envelope: { subject: `Message ${uid}`, from: [{ address: "sender@163.com" }] },
      bodyStructure: { part: "1", type: "text/plain" },
    }));
  }

  async fetchOne(uid) {
    return (await this.fetchAll([Number(uid)]))[0];
  }

  async download(uid) {
    return {
      meta: { contentType: "text/plain" },
      content: Readable.from([`Body ${uid}`]),
    };
  }

  async logout() {
    this.loggedOut = true;
  }

  close() {}
}

test("listUnread uses a read-only INBOX lock, UID ordering, and bounded results", async () => {
  const fake = new FakeImapClient();
  const client = new Imap163Client({
    appConfig: {
      imap163Email: "owner@163.com",
      imap163AuthCode: "authorizationcode",
      imap163Host: "imap.163.com",
      imap163Port: 993,
      imap163ProxyUrl: "",
      imap163AccountFingerprint: "0123456789abcdef",
    },
    clientFactory: () => fake,
  });
  const messages = await client.listUnread(2);
  assert.deepEqual(messages.map((message) => message.uid), [12, 11]);
  assert.deepEqual(fake.searchCriteria, { seen: false });
  assert.deepEqual(fake.lockOptions, {
    path: "INBOX",
    readOnly: true,
    acquireTimeout: 10_000,
  });
  assert.equal(fake.loggedOut, true);
});

test("listNewUnreadAfter uses UID search and oldest-first delivery", async () => {
  const fake = new FakeImapClient();
  const client = new Imap163Client({
    appConfig: {
      imap163Email: "owner@163.com",
      imap163AuthCode: "authorizationcode",
      imap163Host: "imap.163.com",
      imap163Port: 993,
      imap163ProxyUrl: "",
      imap163AccountFingerprint: "0123456789abcdef",
    },
    clientFactory: () => fake,
  });
  const messages = await client.listNewUnreadAfter(9, 2);
  assert.deepEqual(messages.map((message) => message.uid), [10, 11]);
  assert.deepEqual(fake.searchCriteria, { seen: false, uid: "10:12" });
});

test("new-mail snapshot skips UID search when the cursor is already current", async () => {
  const fake = new FakeImapClient();
  const client = new Imap163Client({
    appConfig: {
      imap163Email: "owner@163.com",
      imap163AuthCode: "authorizationcode",
      imap163Host: "imap.163.com",
      imap163Port: 993,
      imap163ProxyUrl: "",
      imap163AccountFingerprint: "0123456789abcdef",
    },
    clientFactory: () => fake,
  });
  const snapshot = await client.getNewUnreadSnapshot(12, 10);
  assert.equal(fake.searchCriteria, null);
  assert.deepEqual(snapshot, {
    accountFingerprint: "0123456789abcdef",
    uidValidity: "99",
    lastUid: 12,
    messages: [],
  });
});

test("message details reject a stale UIDVALIDITY reference", async () => {
  const fake = new FakeImapClient();
  const client = new Imap163Client({
    appConfig: {
      imap163Email: "owner@163.com",
      imap163AuthCode: "authorizationcode",
      imap163Host: "imap.163.com",
      imap163Port: 993,
      imap163ProxyUrl: "",
      imap163AccountFingerprint: "0123456789abcdef",
    },
    clientFactory: () => fake,
  });
  await assert.rejects(
    client.getMessageDetails({
      uid: 12,
      uidValidity: "98",
      accountFingerprint: "0123456789abcdef",
    }),
    (error) => error.code === "IMAP163_UIDVALIDITY_CHANGED",
  );
});

test("message details reject a reference from another 163 account", async () => {
  const fake = new FakeImapClient();
  const client = new Imap163Client({
    appConfig: {
      imap163Email: "owner@163.com",
      imap163AuthCode: "authorizationcode",
      imap163Host: "imap.163.com",
      imap163Port: 993,
      imap163ProxyUrl: "",
      imap163AccountFingerprint: "0123456789abcdef",
    },
    clientFactory: () => fake,
  });
  await assert.rejects(
    client.getMessageDetails({
      uid: 12,
      uidValidity: "99",
      accountFingerprint: "fedcba9876543210",
    }),
    (error) => error.code === "IMAP163_ACCOUNT_CHANGED",
  );
});

test("mailbox access fails closed if the server does not confirm read-only mode", async () => {
  const fake = new FakeImapClient();
  fake.mailbox.readOnly = false;
  const client = new Imap163Client({
    appConfig: {
      imap163Email: "owner@163.com",
      imap163AuthCode: "authorizationcode",
      imap163Host: "imap.163.com",
      imap163Port: 993,
      imap163ProxyUrl: "",
      imap163AccountFingerprint: "0123456789abcdef",
    },
    clientFactory: () => fake,
  });
  await assert.rejects(
    client.listLatest(1),
    (error) => error.code === "IMAP163_READONLY_REQUIRED",
  );
});

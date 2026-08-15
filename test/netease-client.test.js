import assert from "node:assert/strict";
import test from "node:test";

import {
  NETEASE_IMAP_HOST,
  NETEASE_IMAP_PORT,
  NeteaseClient,
  accountFingerprint,
  buildNeteaseMessageKey,
  maskEmail,
  neteaseServerFor,
  validateNeteaseCredentials,
} from "../server/netease-client.js";

test("supports official 163, 126 and yeah.net IMAP hosts", () => {
  for (const [email, host] of [
    ["owner@163.com", "imap.163.com"],
    ["owner@126.com", "imap.126.com"],
    ["owner@yeah.net", "imap.yeah.net"],
  ]) {
    assert.equal(validateNeteaseCredentials({
      email,
      authorizationCode: "AbCdEfGhIjKlMnOp",
    }).email, email);
    assert.equal(neteaseServerFor(email).host, host);
  }
});

function createVault() {
  return {
    saved: null,
    cleared: 0,
    async loadNeteaseCredentials() {
      return this.saved;
    },
    async saveNeteaseCredentials(value) {
      this.saved = structuredClone(value);
    },
    async clearNeteaseCredentials() {
      this.cleared += 1;
      this.saved = null;
    },
  };
}

function createFakeClient({ messages = [], searchResult = [42], failAt = "" } = {}) {
  return {
    calls: [],
    closed: false,
    loggedOut: false,
    errorHandlerAttached: false,
    on(event, listener) {
      if (event === "error" && typeof listener === "function") {
        this.errorHandlerAttached = true;
      }
    },
    async connect() {
      this.calls.push(["connect"]);
      if (failAt === "connect") throw new Error("network unavailable");
    },
    async mailboxOpen(path, options) {
      this.calls.push(["mailboxOpen", path, structuredClone(options)]);
      if (failAt === "mailboxOpen") throw new Error("mailbox failed");
      return { path, readOnly: true, uidValidity: 991n };
    },
    async search(query, options) {
      this.calls.push(["search", structuredClone(query), structuredClone(options)]);
      if (failAt === "search") throw new Error("search failed");
      return searchResult;
    },
    async *fetch(range, query, options) {
      this.calls.push([
        "fetch",
        structuredClone(range),
        structuredClone(query),
        structuredClone(options),
      ]);
      if (failAt === "fetch") throw new Error("fetch failed");
      for (const message of messages) yield structuredClone(message);
    },
    async logout() {
      this.loggedOut = true;
      this.calls.push(["logout"]);
    },
    close() {
      this.closed = true;
      this.calls.push(["close"]);
    },
    messageFlagsSet() {
      throw new Error("write method called");
    },
    messageFlagsAdd() {
      throw new Error("write method called");
    },
    messageFlagsRemove() {
      throw new Error("write method called");
    },
    messageMove() {
      throw new Error("write method called");
    },
    messageDelete() {
      throw new Error("write method called");
    },
    append() {
      throw new Error("write method called");
    },
  };
}

test("validates, normalises, and masks 163 credentials without accepting login passwords", () => {
  assert.deepEqual(
    validateNeteaseCredentials({
      email: " Owner@163.COM ",
      authorizationCode: " AbCdEfGhIjKlMnOp ",
    }),
    {
      email: "owner@163.com",
      authorizationCode: "AbCdEfGhIjKlMnOp",
    },
  );
  assert.deepEqual(
    validateNeteaseCredentials({
      email: "owner@163.com",
      authorizationCode: "AbCdEfGhIjKl12Op",
    }),
    {
      email: "owner@163.com",
      authorizationCode: "AbCdEfGhIjKl12Op",
    },
  );
  assert.equal(maskEmail("owner@163.com"), "o***r@163.com");
  for (const input of [
    { email: "owner@example.com", authorizationCode: "AbCdEfGhIjKlMnOp" },
    { email: "owner@163.com", authorizationCode: "too-short" },
    { email: "owner@163.com", authorizationCode: "AbCd EfGhIjKlMnO" },
    { email: ["owner@163.com"], authorizationCode: "AbCdEfGhIjKlMnOp" },
  ]) {
    assert.throws(
      () => validateNeteaseCredentials(input),
      (error) => error.code === "NETEASE_INPUT_INVALID",
    );
  }
});

test("uses only imap.163.com:993 TLS and verifies INBOX in read-only mode", async () => {
  const vault = createVault();
  const fake = createFakeClient();
  let options;
  const client = new NeteaseClient({
    vault,
    clientFactory(value) {
      options = value;
      return fake;
    },
  });

  await client.connect({
    email: "owner@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  });

  assert.equal(options.host, NETEASE_IMAP_HOST);
  assert.equal(options.port, NETEASE_IMAP_PORT);
  assert.equal(options.secure, true);
  assert.equal(options.doSTARTTLS, false);
  assert.equal(options.logger, false);
  assert.equal(options.logRaw, false);
  assert.equal(options.emitLogs, false);
  assert.equal(options.auth.user, "owner@163.com");
  assert.equal(options.auth.pass, "AbCdEfGhIjKlMnOp");
  assert.equal(fake.errorHandlerAttached, true);
  assert.deepEqual(fake.calls[1], ["mailboxOpen", "INBOX", { readOnly: true }]);
  assert.equal(fake.loggedOut, true);
  assert.deepEqual(vault.saved, [{
    email: "owner@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(client)), {
    configured: true,
    emailMasked: "o***r@163.com",
    accountCount: 1,
  });
});

test("searches one exact phrase in subject OR body and fetches metadata only", async () => {
  const vault = createVault();
  vault.saved = {
    email: "owner@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  };
  const fake = createFakeClient({
    searchResult: [42, 43],
    messages: [
      {
        uid: 42,
        internalDate: new Date("2026-08-09T03:00:00.000Z"),
        envelope: {
          from: [{ name: "OpenAI\r\n", address: "policy@example.com" }],
          subject: " Usage\tPolicy\nViolation ",
          messageId: "<one@example.com>",
        },
      },
      {
        uid: 43,
        internalDate: new Date("2026-08-09T04:00:00.000Z"),
        envelope: {
          from: [{ address: "sender@example.com" }],
          subject: "Body-only match",
        },
      },
    ],
  });
  const client = new NeteaseClient({
    vault,
    clientFactory: () => fake,
    now: () => new Date("2026-08-10T02:00:00.000Z"),
  });
  await client.restore();
  const result = await client.listMatchingMessages("Usage Policy Violation", 7);

  const searchCall = fake.calls.find(([name]) => name === "search");
  assert.deepEqual(searchCall[1], {
    since: new Date("2026-08-03T02:00:00.000Z"),
    or: [
      { subject: "Usage Policy Violation" },
      { body: "Usage Policy Violation" },
    ],
  });
  assert.deepEqual(searchCall[2], { uid: true });

  const fetchCall = fake.calls.find(([name]) => name === "fetch");
  assert.deepEqual(fetchCall[1], [42, 43]);
  assert.deepEqual(fetchCall[2], {
    uid: true,
    envelope: true,
    internalDate: true,
  });
  assert.deepEqual(fetchCall[3], { uid: true });
  assert.equal("source" in fetchCall[2], false);
  assert.equal("bodyParts" in fetchCall[2], false);

  const fingerprint = accountFingerprint("owner@163.com");
  assert.equal(
    result[0].id,
    buildNeteaseMessageKey(fingerprint, 991n, 42),
  );
  assert.equal(result[0].sender, "OpenAI <policy@example.com>");
  assert.equal(result[0].subject, "Usage Policy Violation");
  assert.equal("body" in result[0], false);
  assert.equal("authorizationCode" in result[0], false);
  assert.equal(fake.loggedOut, true);
});

test("always closes the IMAP session after search or fetch failure", async () => {
  for (const failAt of ["search", "fetch"]) {
    const vault = createVault();
    vault.saved = {
      email: "owner@163.com",
      authorizationCode: "AbCdEfGhIjKlMnOp",
    };
    const fake = createFakeClient({
      failAt,
      searchResult: [42],
      messages: [{ uid: 42 }],
    });
    const client = new NeteaseClient({ vault, clientFactory: () => fake });
    await client.restore();
    await assert.rejects(
      client.listMatchingMessages("Usage Policy Violation", 7),
    );
    assert.equal(fake.loggedOut, true);
  }
});

test("stores multiple 163 accounts and disconnects only the selected account", async () => {
  const vault = createVault();
  const client = new NeteaseClient({
    vault,
    clientFactory: () => createFakeClient(),
  });

  const first = await client.connect({
    email: "first@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  });
  const second = await client.connect({
    email: "second@163.com",
    authorizationCode: "QrStUvWxYzAbCdEf",
  });

  assert.equal(client.listAccounts().length, 2);
  assert.equal(client.hasCredentials(first.id), true);
  assert.equal(client.hasCredentials(second.id), true);
  assert.equal(vault.saved.length, 2);

  await client.disconnectLocal(first.id);

  assert.equal(client.hasCredentials(first.id), false);
  assert.equal(client.hasCredentials(second.id), true);
  assert.deepEqual(client.listAccounts().map((account) => account.id), [second.id]);
  assert.equal(vault.saved.length, 1);
  assert.equal(vault.cleared, 0);
});

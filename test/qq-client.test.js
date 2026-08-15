import assert from "node:assert/strict";
import test from "node:test";

import {
  QQ_IMAP_HOST,
  QQ_IMAP_PORT,
  QqClient,
  accountFingerprint,
  buildQqMessageKey,
  maskEmail,
  validateQqCredentials,
} from "../server/qq-client.js";

function vault() {
  return {
    saved: null,
    async loadQqCredentials() { return this.saved; },
    async saveQqCredentials(value) { this.saved = structuredClone(value); },
    async clearQqCredentials() { this.saved = null; },
  };
}

function fakeClient() {
  return {
    calls: [],
    on() {},
    async connect() { this.calls.push(["connect"]); },
    async mailboxOpen(name, options) {
      this.calls.push(["mailboxOpen", name, options]);
      return { readOnly: true, uidValidity: 77n };
    },
    async search() { return []; },
    async logout() { this.calls.push(["logout"]); },
    close() {},
  };
}

test("QQ credentials require a numeric qq.com account and a 16 character authorization code", () => {
  assert.deepEqual(validateQqCredentials({
    email: " 123456@qq.com ",
    authorizationCode: " AbCdEfGhIjKl12Op ",
  }), {
    email: "123456@qq.com",
    authorizationCode: "AbCdEfGhIjKl12Op",
  });
  assert.equal(maskEmail("123456@qq.com"), "1***6@qq.com");
  for (const input of [
    { email: "name@qq.com", authorizationCode: "AbCdEfGhIjKl12Op" },
    { email: "123456@example.com", authorizationCode: "AbCdEfGhIjKl12Op" },
    { email: "123456@qq.com", authorizationCode: "password" },
  ]) {
    assert.throws(() => validateQqCredentials(input), (error) => error.code === "QQ_INPUT_INVALID");
  }
});
test("QQ uses TLS port 993, opens INBOX read-only, and encryptable multi-account payloads", async () => {
  const storage = vault();
  const fake = fakeClient();
  let options;
  const client = new QqClient({
    vault: storage,
    clientFactory(value) { options = value; return fake; },
  });
  const account = await client.connect({
    email: "123456@qq.com",
    authorizationCode: "AbCdEfGhIjKl12Op",
  });
  assert.equal(options.host, QQ_IMAP_HOST);
  assert.equal(options.port, QQ_IMAP_PORT);
  assert.equal(options.secure, true);
  assert.equal(options.tls.rejectUnauthorized, true);
  assert.deepEqual(fake.calls[1], ["mailboxOpen", "INBOX", { readOnly: true }]);
  assert.equal(account.id, accountFingerprint("123456@qq.com"));
  assert.deepEqual(storage.saved, [{
    email: "123456@qq.com",
    authorizationCode: "AbCdEfGhIjKl12Op",
  }]);
  assert.equal(buildQqMessageKey(account.id, 77n, 9).startsWith("qq:"), true);
});

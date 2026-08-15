import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TokenVault } from "../server/token-vault.js";

test("163 credentials are encrypted with fresh IVs and recover after restart", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-vault-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const credentials = {
    email: "owner@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  };
  const vault = new TokenVault(directory);
  await vault.init();
  await vault.saveNeteaseCredentials(credentials);
  const firstCiphertext = await fs.readFile(
    path.join(directory, "netease-credentials.enc"),
    "utf8",
  );
  assert.equal(firstCiphertext.includes(credentials.email), false);
  assert.equal(firstCiphertext.includes(credentials.authorizationCode), false);

  await vault.saveNeteaseCredentials(credentials);
  const secondCiphertext = await fs.readFile(
    path.join(directory, "netease-credentials.enc"),
    "utf8",
  );
  assert.notEqual(secondCiphertext, firstCiphertext);

  const restored = new TokenVault(directory);
  await restored.init();
  assert.deepEqual(await restored.loadNeteaseCredentials(), [credentials]);
});

test("tampered 163 credential ciphertext produces a stable redacted error", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-vault-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const secret = "QrStUvWxYzAbCdEf";
  const vault = new TokenVault(directory);
  await vault.init();
  await vault.saveNeteaseCredentials({
    email: "owner@163.com",
    authorizationCode: secret,
  });
  const filePath = path.join(directory, "netease-credentials.enc");
  const envelope = JSON.parse(await fs.readFile(filePath, "utf8"));
  envelope.data = `${envelope.data.slice(0, -2)}AA`;
  await fs.writeFile(filePath, JSON.stringify(envelope));

  await assert.rejects(vault.loadNeteaseCredentials(), (error) => {
    assert.equal(error.code, "NETEASE_VAULT_INVALID");
    assert.equal(error.message.includes(secret), false);
    return true;
  });
});

test("clearing 163 credentials leaves Gmail tokens and the shared key intact", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-vault-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const vault = new TokenVault(directory);
  await vault.init();
  await vault.saveTokens({ access_token: "gmail-token" });
  await vault.saveNeteaseCredentials({
    email: "owner@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  });

  await vault.clearNeteaseCredentials();
  assert.equal(await vault.hasNeteaseCredentials(), false);
  assert.equal(await vault.hasTokens(), true);
  assert.deepEqual(await vault.loadTokens(), { access_token: "gmail-token" });
  await fs.access(path.join(directory, "vault.key"));
});

test("legacy single-account 163 ciphertext migrates to an account list", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-vault-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const vault = new TokenVault(directory);
  await vault.init();
  const credentials = {
    email: "legacy@163.com",
    authorizationCode: "AbCdEfGhIjKlMnOp",
  };
  const purpose = "policy-watch:netease-credentials:v1";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", vault.key, iv);
  cipher.setAAD(Buffer.from(purpose, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(credentials), "utf8")),
    cipher.final(),
  ]);
  await fs.writeFile(
    path.join(directory, "netease-credentials.enc"),
    `${JSON.stringify({
      version: 1,
      purpose,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
    })}\n`,
  );

  assert.deepEqual(await vault.loadNeteaseCredentials(), [credentials]);
  const migrated = JSON.parse(
    await fs.readFile(path.join(directory, "netease-credentials.enc"), "utf8"),
  );
  assert.equal(migrated.version, 2);
  assert.equal(JSON.stringify(migrated).includes(credentials.email), false);
  assert.equal(
    JSON.stringify(migrated).includes(credentials.authorizationCode),
    false,
  );
});

test("QQ credentials are encrypted and cleared independently", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-qq-vault-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const vault = new TokenVault(directory);
  await vault.init();
  const credentials = [{
    email: "123456@qq.com",
    authorizationCode: "AbCdEfGhIjKl12Op",
  }];
  await vault.saveQqCredentials(credentials);
  const ciphertext = await fs.readFile(path.join(directory, "qq-credentials.enc"), "utf8");
  assert.equal(ciphertext.includes(credentials[0].authorizationCode), false);
  assert.deepEqual(await vault.loadQqCredentials(), credentials);
  await vault.clearQqCredentials();
  assert.equal(await vault.loadQqCredentials(), null);
});

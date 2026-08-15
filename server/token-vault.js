import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hardenPrivateFile } from "./file-security.js";

export class TokenVault {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.keyPath = path.join(dataDir, "vault.key");
    this.tokenPath = path.join(dataDir, "oauth-token.enc");
    this.neteaseCredentialsPath = path.join(dataDir, "netease-credentials.enc");
    this.qqCredentialsPath = path.join(dataDir, "qq-credentials.enc");
    this.key = null;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const encoded = (await fs.readFile(this.keyPath, "utf8")).trim();
      const key = Buffer.from(encoded, "base64");
      if (key.length !== 32) throw new Error("Invalid vault key length.");
      this.key = key;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.key = crypto.randomBytes(32);
      await fs.writeFile(this.keyPath, `${this.key.toString("base64")}\n`, {
        mode: 0o600,
      });
      hardenPrivateFile(this.keyPath);
    }
  }

  async hasTokens() {
    try {
      await fs.access(this.tokenPath);
      return true;
    } catch {
      return false;
    }
  }

  async hasNeteaseCredentials() {
    try {
      await fs.access(this.neteaseCredentialsPath);
      return true;
    } catch {
      return false;
    }
  }

  async hasQqCredentials() {
    try {
      await fs.access(this.qqCredentialsPath);
      return true;
    } catch {
      return false;
    }
  }

  async loadTokens() {
    if (!(await this.hasTokens())) return null;
    if (!this.key) throw new Error("Token vault has not been initialised.");

    try {
      const envelope = JSON.parse(await fs.readFile(this.tokenPath, "utf8"));
      if (envelope.version !== 1) throw new Error("Unknown token format.");
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        this.key,
        Buffer.from(envelope.iv, "base64"),
      );
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, "base64")),
        decipher.final(),
      ]);
      return JSON.parse(plaintext.toString("utf8"));
    } catch (error) {
      const wrapped = new Error(
        "The saved Gmail token could not be decrypted. Reconnect the account.",
      );
      wrapped.code = "TOKEN_VAULT_INVALID";
      wrapped.cause = error;
      throw wrapped;
    }
  }

  async saveTokens(tokens) {
    if (!this.key) throw new Error("Token vault has not been initialised.");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const plaintext = Buffer.from(JSON.stringify(tokens), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope = {
      version: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
    };
    await fs.writeFile(this.tokenPath, `${JSON.stringify(envelope)}\n`, {
      mode: 0o600,
    });
    hardenPrivateFile(this.tokenPath);
  }

  async loadNeteaseCredentials() {
    if (!(await this.hasNeteaseCredentials())) return null;
    if (!this.key) throw new Error("Token vault has not been initialised.");

    const purpose = "policy-watch:netease-credentials:v1";
    try {
      const envelope = JSON.parse(
        await fs.readFile(this.neteaseCredentialsPath, "utf8"),
      );
      if (![1, 2].includes(envelope.version) || envelope.purpose !== purpose) {
        throw new Error("Unknown 163 credential format.");
      }
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        this.key,
        Buffer.from(envelope.iv, "base64"),
      );
      decipher.setAAD(Buffer.from(purpose, "utf8"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, "base64")),
        decipher.final(),
      ]);
      const value = JSON.parse(plaintext.toString("utf8"));
      plaintext.fill(0);
      const credentials = Array.isArray(value)
        ? value
        : value?.email && value?.authorizationCode
          ? [value]
          : [];
      if (!credentials.length || credentials.some((item) =>
        !item ||
        typeof item.email !== "string" ||
        typeof item.authorizationCode !== "string"
      )) {
        throw new Error("Invalid 163 credential payload.");
      }
      const normalised = credentials.map((item) => ({
        email: item.email,
        authorizationCode: item.authorizationCode,
      }));
      if (envelope.version === 1) {
        await this.saveNeteaseCredentials(normalised);
      }
      return normalised;
    } catch (error) {
      const wrapped = new Error(
        "保存的 163 邮箱凭据无法解密，请在网页中重新连接。",
      );
      wrapped.code = "NETEASE_VAULT_INVALID";
      wrapped.cause = error;
      throw wrapped;
    }
  }

  async saveNeteaseCredentials(credentials) {
    if (!this.key) throw new Error("Token vault has not been initialised.");
    const purpose = "policy-watch:netease-credentials:v1";
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(purpose, "utf8"));
    const list = Array.isArray(credentials) ? credentials : [credentials];
    const plaintext = Buffer.from(JSON.stringify(list.map((item) => ({
      email: item.email,
      authorizationCode: item.authorizationCode,
    }))), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    plaintext.fill(0);
    const envelope = {
      version: 2,
      purpose,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
    };
    const temporaryPath = `${this.neteaseCredentialsPath}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(envelope)}\n`, {
      mode: 0o600,
    });
    hardenPrivateFile(temporaryPath);
    try {
      await fs.rename(temporaryPath, this.neteaseCredentialsPath);
    } catch (error) {
      if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
      await fs.rm(this.neteaseCredentialsPath, { force: true });
      await fs.rename(temporaryPath, this.neteaseCredentialsPath);
    }
    hardenPrivateFile(this.neteaseCredentialsPath);
  }

  async loadQqCredentials() {
    if (!(await this.hasQqCredentials())) return null;
    if (!this.key) throw new Error("Token vault has not been initialised.");

    const purpose = "policy-watch:qq-credentials:v1";
    try {
      const envelope = JSON.parse(await fs.readFile(this.qqCredentialsPath, "utf8"));
      if (envelope.version !== 1 || envelope.purpose !== purpose) {
        throw new Error("Unknown QQ credential format.");
      }
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        this.key,
        Buffer.from(envelope.iv, "base64"),
      );
      decipher.setAAD(Buffer.from(purpose, "utf8"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, "base64")),
        decipher.final(),
      ]);
      const value = JSON.parse(plaintext.toString("utf8"));
      plaintext.fill(0);
      if (
        !Array.isArray(value) ||
        !value.length ||
        value.some((item) =>
          !item ||
          typeof item.email !== "string" ||
          typeof item.authorizationCode !== "string")
      ) {
        throw new Error("Invalid QQ credential payload.");
      }
      return value.map((item) => ({
        email: item.email,
        authorizationCode: item.authorizationCode,
      }));
    } catch (error) {
      const wrapped = new Error("保存的 QQ 邮箱凭据无法解密，请在网页中重新连接。");
      wrapped.code = "QQ_VAULT_INVALID";
      wrapped.cause = error;
      throw wrapped;
    }
  }

  async saveQqCredentials(credentials) {
    if (!this.key) throw new Error("Token vault has not been initialised.");
    const purpose = "policy-watch:qq-credentials:v1";
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(purpose, "utf8"));
    const list = Array.isArray(credentials) ? credentials : [credentials];
    const plaintext = Buffer.from(JSON.stringify(list.map((item) => ({
      email: item.email,
      authorizationCode: item.authorizationCode,
    }))), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    plaintext.fill(0);
    const envelope = {
      version: 1,
      purpose,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
    };
    const temporaryPath = `${this.qqCredentialsPath}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
    hardenPrivateFile(temporaryPath);
    try {
      await fs.rename(temporaryPath, this.qqCredentialsPath);
    } catch (error) {
      if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
      await fs.rm(this.qqCredentialsPath, { force: true });
      await fs.rename(temporaryPath, this.qqCredentialsPath);
    }
    hardenPrivateFile(this.qqCredentialsPath);
  }

  async mergeTokens(tokens) {
    const current = (await this.loadTokens().catch(() => null)) ?? {};
    const merged = {
      ...current,
      ...tokens,
      refresh_token: tokens.refresh_token || current.refresh_token,
    };
    await this.saveTokens(merged);
    return merged;
  }

  async clear() {
    await fs.rm(this.tokenPath, { force: true });
  }

  async clearNeteaseCredentials() {
    await fs.rm(this.neteaseCredentialsPath, { force: true });
  }

  async clearQqCredentials() {
    await fs.rm(this.qqCredentialsPath, { force: true });
  }
}

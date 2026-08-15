import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import request from "supertest";

import { createApp } from "../server/app.js";
import { createInitialState } from "../server/store.js";

function fixture({ connectError = null } = {}) {
  let state = createInitialState();
  let connected = false;
  const store = {
    snapshot: () => structuredClone(state),
    async update(mutator) {
      const draft = structuredClone(state);
      const result = await mutator(draft);
      state = draft;
      return result ?? structuredClone(state);
    },
  };
  const qq = {
    hasCredentials: (id) => connected && (!id || id === "0123456789abcdef"),
    async connect(input) {
      if (connectError) throw connectError;
      connected = true;
      return { id: "0123456789abcdef", email: input.email, emailMasked: "1***6@qq.com" };
    },
    async disconnectLocal() { connected = false; },
  };
  const monitor = {
    async checkNow() { return { newAlerts: [], providers: {} }; },
    async reschedule() {}, async resumeAfterAuth() {}, async stopProvider() {}, async stop() {},
  };
  const app = createApp({
    appConfig: {
      rootDir: path.resolve("."), publicDir: path.resolve("public"),
      allowedEmail: "", googleClientId: "", googleClientSecret: "",
    },
    store,
    gmail: { hasCredentials: () => false, async disconnectLocal() {} },
    netease: { hasCredentials: () => false },
    qq,
    monitor,
    notifier: { async notifyTestAlert() { return true; } },
    hub: { attach() {}, emit() {} },
  });
  return { app };
}

function post(app, route, body = {}) {
  return request(app).post(route)
    .set("Host", "localhost:4173")
    .set("Origin", "http://localhost:4173")
    .set("X-Policy-Watch", "1")
    .send(body);
}

test("QQ connect and per-account disconnect never expose the authorization code", async () => {
  const { app } = fixture();
  const secret = "AbCdEfGhIjKl12Op";
  const connected = await post(app, "/api/qq/connect", {
    email: "123456@qq.com", authorizationCode: secret,
  });
  assert.equal(connected.status, 200);
  assert.equal(connected.text.includes(secret), false);
  assert.equal(connected.body.providers.qq.accounts.length, 1);
  const disconnected = await post(app, "/api/qq/accounts/0123456789abcdef/disconnect");
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.body.providers.qq.accounts.length, 0);
});

test("QQ failures return official diagnostics without secrets", async () => {
  const { app } = fixture({
    connectError: Object.assign(new Error("authentication failed AbCdEfGhIjKl12Op"), {
      code: "AUTHENTICATIONFAILED",
    }),
  });
  const response = await post(app, "/api/qq/connect", {
    email: "123456@qq.com", authorizationCode: "AbCdEfGhIjKl12Op",
  });
  assert.equal(response.status, 401);
  assert.equal(response.body.diagnosis.code, "QQ_AUTH_FAILED");
  assert.match(response.body.diagnosis.helpUrl, /^https:\/\/service\.mail\.qq\.com\//);
  assert.equal(response.text.includes("AbCdEfGhIjKl12Op"), false);
});

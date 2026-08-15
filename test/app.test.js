import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import request from "supertest";

import { createApp } from "../server/app.js";
import { createInitialState } from "../server/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testDir, "..");

function createFixture({
  neteaseConnected = false,
  connectNetease,
  notifyTestAlert,
  requestShutdown,
} = {}) {
  let state = createInitialState();
  state.providers.gmail.account = {
    email: "user@gmail.com",
    connectedAt: "2026-08-10T00:00:00.000Z",
  };
  if (neteaseConnected) {
    const accountId = "0123456789abcdef";
    state.providers.netease.account = {
      emailMasked: "o***r@163.com",
      connectedAt: "2026-08-10T01:00:00.000Z",
    };
    state.providers.netease.accounts = [{
      id: accountId,
      emailMasked: "o***r@163.com",
      connectedAt: "2026-08-10T01:00:00.000Z",
      enabled: true,
      monitor: structuredClone(state.providers.netease.monitor),
    }];
  }
  const store = {
    snapshot: () => structuredClone(state),
    async update(mutator) {
      const draft = structuredClone(state);
      const result = await mutator(draft);
      state = draft;
      return result ?? structuredClone(state);
    },
  };
  const gmail = {
    hasCredentials: () => true,
    async disconnectLocal() {},
  };
  let neteaseHasCredentials = neteaseConnected;
  const netease = {
    connectCalls: [],
    disconnects: 0,
    hasCredentials: () => neteaseHasCredentials,
    async connect(input) {
      this.connectCalls.push(structuredClone(input));
      if (connectNetease) return connectNetease(input);
      neteaseHasCredentials = true;
      return {
        id: "0123456789abcdef",
        email: "owner@163.com",
        emailMasked: "o***r@163.com",
      };
    },
    async disconnectLocal() {
      this.disconnects += 1;
      neteaseHasCredentials = false;
    },
  };
  const monitor = {
    checks: 0,
    resumed: [],
    stopped: [],
    async checkNow() {
      this.checks += 1;
      return { skipped: false, newAlerts: [], providers: {}, partialFailure: false };
    },
    async reschedule() {},
    async resumeAfterAuth(provider) {
      this.resumed.push(provider);
    },
    async stopProvider(provider) {
      this.stopped.push(provider);
    },
    async stop() {},
  };
  const notifier = {
    testAlerts: 0,
    async notifyTestAlert() {
      this.testAlerts += 1;
      return notifyTestAlert ? notifyTestAlert() : true;
    },
  };
  const hub = { attach() {}, emit() {} };
  const appConfig = {
    rootDir,
    publicDir: path.join(rootDir, "public"),
    allowedEmail: "user@gmail.com",
    googleClientId: "test-client-id",
    googleClientSecret: "test-client-secret",
  };

  return {
    app: createApp({
      appConfig,
      store,
      gmail,
      netease,
      monitor,
      notifier,
      hub,
      requestShutdown,
    }),
    monitor,
    netease,
    notifier,
    store,
  };
}

function localPost(agent, path, body = {}) {
  return agent
    .post(path)
    .set("Host", "localhost:4173")
    .set("Origin", "http://localhost:4173")
    .set("X-Policy-Watch", "1")
    .send(body);
}

test("GET /api/status accepts a local Host and returns only public provider state", async () => {
  const { app } = createFixture({ neteaseConnected: true });
  const response = await request(app)
    .get("/api/status")
    .set("Host", "localhost:4173")
    .expect(200);

  assert.equal(response.body.configReady, true);
  assert.equal(response.body.connected, true);
  assert.equal(response.body.anyConnected, true);
  assert.equal(response.body.allowedEmail, "user@gmail.com");
  assert.equal(response.body.settings.keyword, "Usage Policy Violation");
  assert.equal(response.body.settings.strongNotifications, true);
  assert.equal(response.body.account.email, "user@gmail.com");
  assert.equal(response.body.providers.gmail.connected, true);
  assert.equal(response.body.providers.netease.connected, true);
  assert.equal(response.body.providers.netease.account.emailMasked, "o***r@163.com");
  assert.ok(response.body.providers.gmail.monitor);
  assert.ok(Array.isArray(response.body.alerts));
  assert.ok(Array.isArray(response.body.events));
  assert.equal(response.body.seenMessageIds, undefined);
  assert.equal(response.body.seenMessageKeys, undefined);
  assert.equal(response.text.includes("authorizationCode"), false);
  assert.match(response.headers["cache-control"], /no-store/);
});

test("all routes reject a non-local Host header", async () => {
  const { app } = createFixture();
  const response = await request(app)
    .get("/api/status")
    .set("Host", "attacker.example")
    .expect(403);

  assert.deepEqual(response.body, {
    error: "This service only accepts local requests.",
  });
});

test("state-changing routes require X-Policy-Watch and a local Origin", async () => {
  const { app, monitor } = createFixture();

  await request(app)
    .post("/api/check")
    .set("Host", "127.0.0.1:4173")
    .expect(403, { error: "Missing local request marker." });
  assert.equal(monitor.checks, 0);

  await request(app)
    .post("/api/check")
    .set("Host", "localhost:4173")
    .set("X-Policy-Watch", "1")
    .set("Origin", "https://attacker.example")
    .expect(403, { error: "Untrusted request origin." });
  assert.equal(monitor.checks, 0);

  const response = await localPost(request(app), "/api/check").expect(200);
  assert.equal(monitor.checks, 1);
  assert.equal(response.body.skipped, false);
  assert.deepEqual(response.body.newAlerts, []);
  assert.equal(response.body.state.connected, true);
});

test("local shutdown endpoint is protected and schedules a graceful stop", async () => {
  let resolveShutdown;
  const shutdownCalled = new Promise((resolve) => {
    resolveShutdown = resolve;
  });
  const { app } = createFixture({
    requestShutdown: () => resolveShutdown(true),
  });

  await request(app)
    .post("/api/system/shutdown")
    .set("Host", "127.0.0.1:4173")
    .expect(403, { error: "Missing local request marker." });

  await request(app)
    .post("/api/system/shutdown")
    .set("Host", "127.0.0.1:4173")
    .set("X-Policy-Watch", "1")
    .expect(202, { accepted: true });
  assert.equal(await shutdownCalled, true);
});

test("strong notification test is local-only and never changes monitor state", async () => {
  const { app, monitor, notifier, store } = createFixture({ neteaseConnected: true });
  const before = store.snapshot();

  await request(app)
    .post("/api/notifications/test")
    .set("Host", "localhost:4173")
    .expect(403, { error: "Missing local request marker." });
  await request(app)
    .post("/api/notifications/test")
    .set("Host", "localhost:4173")
    .set("Origin", "https://attacker.example")
    .set("X-Policy-Watch", "1")
    .send({ title: "attacker-controlled", url: "javascript:alert(1)" })
    .expect(403, { error: "Untrusted request origin." });

  const response = await localPost(request(app), "/api/notifications/test", {
    title: "ignored client title",
    message: "ignored client message",
    url: "https://attacker.example/",
  }).expect(200);

  assert.deepEqual(response.body, { ok: true });
  assert.equal(notifier.testAlerts, 1);
  assert.equal(monitor.checks, 0);
  assert.deepEqual(store.snapshot(), before);
});

test("strong notification test reports a fixed error without changing state", async () => {
  const secret = "should-not-leak";
  const { app, notifier, store } = createFixture({
    notifyTestAlert: async () => {
      throw new Error(secret);
    },
  });
  const before = store.snapshot();

  const response = await localPost(
    request(app),
    "/api/notifications/test",
  ).expect(503);

  assert.equal(notifier.testAlerts, 1);
  assert.match(response.body.error, /Windows 强提醒未能发起/);
  assert.equal(response.text.includes(secret), false);
  assert.deepEqual(store.snapshot(), before);
});

test("strong notification test treats a false result as unavailable", async () => {
  const { app, store } = createFixture({
    notifyTestAlert: async () => false,
  });
  const before = store.snapshot();

  const response = await localPost(
    request(app),
    "/api/notifications/test",
  ).expect(503);

  assert.match(response.body.error, /Windows 强提醒/);
  assert.deepEqual(store.snapshot(), before);
});

test("strong notification test rejects a concurrent second request", async () => {
  let release;
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const delivery = new Promise((resolve) => {
    release = resolve;
  });
  const { app, notifier } = createFixture({
    notifyTestAlert: async () => {
      started();
      return delivery;
    },
  });

  const first = localPost(request(app), "/api/notifications/test").then((response) => response);
  await startedPromise;
  await localPost(request(app), "/api/notifications/test").expect(409);
  release(true);
  const firstResponse = await first;

  assert.equal(firstResponse.status, 200);
  assert.equal(notifier.testAlerts, 1);
});

test("163 connect is locally protected and never echoes the authorization code", async () => {
  const secret = "AbCdEfGhIjKlMnOp";
  const { app, netease, monitor } = createFixture();

  await request(app)
    .post("/api/netease/connect")
    .set("Host", "localhost:4173")
    .send({ email: "owner@163.com", authorizationCode: secret })
    .expect(403);
  assert.equal(netease.connectCalls.length, 0);

  const response = await localPost(request(app), "/api/netease/connect", {
    email: "owner@163.com",
    authorizationCode: secret,
  }).expect(200);

  assert.equal(netease.connectCalls.length, 1);
  assert.deepEqual(monitor.resumed, ["netease"]);
  assert.equal(response.body.providers.netease.connected, true);
  assert.equal(response.body.providers.netease.account.emailMasked, "o***r@163.com");
  assert.equal(response.text.includes(secret), false);
  assert.equal(response.text.includes("owner@163.com"), false);
});

test("163 connect failures return fixed messages without leaking secrets", async () => {
  const secret = "QrStUvWxYzAbCdEf";
  const { app } = createFixture({
    connectNetease: async () => {
      const error = new Error(`authentication failed for ${secret}`);
      error.code = "AUTHENTICATIONFAILED";
      throw error;
    },
  });

  const response = await localPost(request(app), "/api/netease/connect", {
    email: "owner@163.com",
    authorizationCode: secret,
  }).expect(401);

  assert.match(response.body.error, /授权失败/);
  assert.equal(response.text.includes(secret), false);
});

test("disconnecting 163 preserves Gmail and its dedupe ledger", async () => {
  const { app, store, netease, monitor } = createFixture({ neteaseConnected: true });
  await store.update((draft) => {
    draft.seenMessageKeys = ["gmail:one", "netease:abcd:1:2"];
    draft.alerts = [
      {
        id: "gmail:one",
        provider: "gmail",
        sender: "OpenAI",
        subject: "Usage Policy Violation",
        receivedAt: "2026-08-10T00:00:00.000Z",
        mailUrl: "https://mail.google.com/mail/u/0/#all/one",
        createdAt: "2026-08-10T00:00:00.000Z",
        read: false,
      },
    ];
  });

  const response = await localPost(request(app), "/api/netease/disconnect").expect(200);
  assert.equal(response.body.providers.gmail.connected, true);
  assert.equal(response.body.providers.netease.connected, false);
  assert.deepEqual(store.snapshot().seenMessageKeys, ["gmail:one", "netease:abcd:1:2"]);
  assert.equal(store.snapshot().alerts.length, 1);
  assert.equal(netease.disconnects, 1);
  assert.deepEqual(monitor.stopped, ["netease"]);
});

test("updating monitoring settings preserves the cross-provider dedupe ledger", async () => {
  const { app, store } = createFixture({ neteaseConnected: true });
  const dedupeKeys = ["gmail:one", "netease:abcd:1:2"];
  await store.update((draft) => {
    draft.seenMessageKeys = [...dedupeKeys];
  });

  const response = await localPost(request(app), "/api/settings", {
    keyword: "Usage Policy Violation",
    intervalMinutes: 10,
    lookbackDays: 5,
    monitoringEnabled: true,
    desktopNotifications: true,
    strongNotifications: true,
  }).expect(200);

  assert.equal(response.body.settings.intervalMinutes, 10);
  assert.equal(response.body.settings.lookbackDays, 5);
  assert.deepEqual(store.snapshot().seenMessageKeys, dedupeKeys);
  assert.equal(response.body.seenMessageKeys, undefined);
});

test("disabling strong notifications acknowledges every pending alert", async () => {
  const { app, store } = createFixture();
  await store.update((draft) => {
    draft.alerts = [
      {
        id: "gmail:pending-one",
        provider: "gmail",
        sender: "OpenAI",
        subject: "Usage Policy Violation",
        receivedAt: "2026-08-10T00:00:00.000Z",
        mailUrl: "https://mail.google.com/mail/u/0/#all/pending-one",
        createdAt: "2026-08-10T00:00:00.000Z",
        read: false,
        attentionStatus: "pending",
      },
    ];
  });

  const response = await localPost(request(app), "/api/settings", {
    strongNotifications: false,
  }).expect(200);

  assert.equal(response.body.settings.strongNotifications, false);
  assert.equal(response.body.alerts[0].attentionStatus, "acknowledged");
  assert.equal(store.snapshot().alerts[0].read, false);
});

test("acknowledging a strong alert does not mark the mail record as read", async () => {
  const { app, store } = createFixture();
  await store.update((draft) => {
    draft.alerts = [
      {
        id: "gmail:pending-two",
        provider: "gmail",
        sender: "OpenAI",
        subject: "Usage Policy Violation",
        receivedAt: "2026-08-10T00:00:00.000Z",
        mailUrl: "https://mail.google.com/mail/u/0/#all/pending-two",
        createdAt: "2026-08-10T00:00:00.000Z",
        read: false,
        attentionStatus: "pending",
      },
    ];
  });

  await localPost(
    request(app),
    "/api/alerts/gmail%3Apending-two/acknowledge",
  ).expect(200, { ok: true });

  assert.equal(store.snapshot().alerts[0].attentionStatus, "acknowledged");
  assert.equal(store.snapshot().alerts[0].read, false);
  await localPost(
    request(app),
    "/api/alerts/gmail%3Amissing/acknowledge",
  ).expect(404);
});

test("disconnecting one 163 account preserves the other account and all dedupe keys", async () => {
  const { app, store, netease, monitor } = createFixture({ neteaseConnected: true });
  const secondId = "fedcba9876543210";
  await store.update((draft) => {
    draft.providers.netease.accounts.push({
      id: secondId,
      emailMasked: "s***d@163.com",
      connectedAt: "2026-08-10T02:00:00.000Z",
      enabled: true,
      monitor: createInitialState().providers.netease.monitor,
    });
    draft.seenMessageKeys = ["netease:0123456789abcdef:1:1", `netease:${secondId}:1:2`];
  });

  const response = await localPost(
    request(app),
    "/api/netease/accounts/0123456789abcdef/disconnect",
  ).expect(200);

  assert.equal(response.body.providers.netease.accounts.length, 1);
  assert.equal(response.body.providers.netease.accounts[0].id, secondId);
  assert.deepEqual(store.snapshot().seenMessageKeys, [
    "netease:0123456789abcdef:1:1",
    `netease:${secondId}:1:2`,
  ]);
  assert.deepEqual(monitor.stopped, ["netease"]);
  assert.equal(netease.disconnects, 1);
});

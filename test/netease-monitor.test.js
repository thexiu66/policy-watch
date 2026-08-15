import assert from "node:assert/strict";
import test from "node:test";

import { NeteaseMonitor } from "../server/netease-monitor.js";
import { createInitialState } from "../server/store.js";

function createMemoryStore(overrides = {}) {
  const initial = createInitialState();
  let state = {
    ...initial,
    ...overrides,
    settings: {
      ...initial.settings,
      monitoringEnabled: false,
      ...(overrides.settings ?? {}),
    },
    providers: {
      gmail: {
        account: {
          ...initial.providers.gmail.account,
          ...(overrides.providers?.gmail?.account ?? {}),
        },
        monitor: {
          ...initial.providers.gmail.monitor,
          ...(overrides.providers?.gmail?.monitor ?? {}),
        },
      },
      netease: {
        account: {
          emailMasked: "o***r@163.com",
          connectedAt: "2026-08-10T00:00:00.000Z",
          ...(overrides.providers?.netease?.account ?? {}),
        },
        monitor: {
          ...initial.providers.netease.monitor,
          ...(overrides.providers?.netease?.monitor ?? {}),
        },
      },
    },
  };

  return {
    snapshot: () => structuredClone(state),
    async update(mutator) {
      const draft = structuredClone(state);
      const result = await mutator(draft);
      state = draft;
      return result ?? structuredClone(state);
    },
  };
}

function createNotifierSpy() {
  return {
    alerts: [],
    alertOptions: [],
    failures: [],
    async notifyAlert(alert, options) {
      this.alerts.push(structuredClone(alert));
      this.alertOptions.push(structuredClone(options));
      return true;
    },
    async notifyFailure(message, provider) {
      this.failures.push({ message, provider });
      return true;
    },
  };
}

function createHubSpy() {
  return {
    events: [],
    emit(event, payload) {
      this.events.push({ event, payload: structuredClone(payload) });
    },
  };
}

test("NeteaseMonitor alerts once and dedupes by account fingerprint, UIDVALIDITY, and UID", async () => {
  const store = createMemoryStore();
  const notifier = createNotifierSpy();
  const hub = createHubSpy();
  const calls = [];
  const message = {
    id: "netease:0123456789abcdef:991:42",
    sourceId: "0123456789abcdef:991:42",
    messageId: "<message@example.com>",
    sender: "OpenAI <policy@example.com>",
    subject: "Usage Policy Violation",
    receivedAt: "2026-08-10T00:01:00.000Z",
    mailUrl: "https://mail.163.com/",
  };
  const netease = {
    hasCredentials: () => true,
    async listMatchingMessages(keyword, days) {
      calls.push({ keyword, days });
      return [structuredClone(message)];
    },
  };
  let tick = 0;
  const monitor = new NeteaseMonitor({
    store,
    netease,
    notifier,
    hub,
    now: () => new Date(Date.UTC(2026, 7, 10, 0, tick++)),
  });

  const first = await monitor.checkNow({ source: "manual" });
  const second = await monitor.checkNow({ source: "manual" });

  assert.equal(first.newAlerts.length, 1);
  assert.equal(second.newAlerts.length, 0);
  assert.deepEqual(calls, [
    { keyword: "Usage Policy Violation", days: 7 },
    { keyword: "Usage Policy Violation", days: 7 },
  ]);
  assert.equal(notifier.alerts.length, 1);
  assert.equal(notifier.alerts[0].provider, "netease");
  assert.equal(notifier.alerts[0].attentionStatus, "pending");
  assert.deepEqual(notifier.alertOptions[0], { strong: true });
  assert.deepEqual(store.snapshot().seenMessageKeys, [message.id]);
  assert.equal(store.snapshot().alerts.length, 1);
  assert.equal(store.snapshot().providers.netease.monitor.totalChecks, 2);
  assert.equal(
    hub.events.filter(({ event }) => event === "alert").length,
    1,
  );
});

test("NeteaseMonitor isolates a thrown desktop notifier from mailbox health", async () => {
  const store = createMemoryStore();
  const hub = createHubSpy();
  const netease = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      return [
        {
          id: "netease:0123456789abcdef:991:45",
          sourceId: "0123456789abcdef:991:45",
          messageId: null,
          sender: "OpenAI",
          subject: "Usage Policy Violation",
          receivedAt: "2026-08-10T03:01:00.000Z",
          mailUrl: "https://mail.163.com/",
        },
      ];
    },
  };
  const notifier = {
    async notifyAlert() {
      throw new Error("desktop channel failed");
    },
    async notifyFailure() {
      throw new Error("failure channel failed");
    },
  };
  const monitor = new NeteaseMonitor({ store, netease, notifier, hub });

  const result = await monitor.checkNow();
  const state = store.snapshot();

  assert.equal(result.newAlerts.length, 1);
  assert.equal(state.providers.netease.monitor.lastError, null);
  assert.match(state.providers.netease.monitor.notificationDeliveryError, /Windows/);
  assert.equal(
    hub.events.filter(({ event }) => event === "failure").length,
    0,
  );
});

test("NeteaseMonitor suppresses repeated provider failures and records recovery", async () => {
  const store = createMemoryStore();
  const notifier = createNotifierSpy();
  const hub = createHubSpy();
  let attempt = 0;
  const netease = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      attempt += 1;
      if (attempt <= 2) {
        const error = new Error("socket timeout");
        error.code = "ETIMEDOUT";
        throw error;
      }
      return [];
    },
  };
  let tick = 0;
  const monitor = new NeteaseMonitor({
    store,
    netease,
    notifier,
    hub,
    now: () => new Date(Date.UTC(2026, 7, 10, 1, tick++)),
  });

  await assert.rejects(monitor.checkNow(), (error) => error.code === "netease-network");
  await assert.rejects(monitor.checkNow(), (error) => error.code === "netease-network");
  assert.equal(notifier.failures.length, 1);
  assert.equal(notifier.failures[0].provider, "o***r@163.com");
  assert.equal(store.snapshot().providers.netease.monitor.failureCount, 2);
  assert.equal(store.snapshot().providers.gmail.monitor.failureCount, 0);

  await monitor.checkNow();
  const final = store.snapshot();
  assert.equal(final.providers.netease.monitor.failureCount, 0);
  assert.equal(final.providers.netease.monitor.errorKey, null);
  assert.equal(final.events.filter(({ provider, type }) => provider === "netease" && type === "error").length, 1);
  assert.equal(final.events.filter(({ provider, type }) => provider === "netease" && type === "recovered").length, 1);
});

test("NeteaseMonitor retries only its own pending notifications", async () => {
  const gmailPending = {
    id: "gmail:one",
    provider: "gmail",
    notificationStatus: "pending",
  };
  const store = createMemoryStore({ alerts: [gmailPending] });
  const hub = createHubSpy();
  let deliveryAttempt = 0;
  const notifier = {
    alerts: [],
    failures: [],
    async notifyAlert(alert) {
      this.alerts.push(structuredClone(alert));
      deliveryAttempt += 1;
      return deliveryAttempt > 1;
    },
    async notifyFailure() {
      return true;
    },
  };
  const netease = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      return [
        {
          id: "netease:0123456789abcdef:991:44",
          sourceId: "0123456789abcdef:991:44",
          messageId: null,
          sender: "Sender",
          subject: "Usage Policy Violation",
          receivedAt: "2026-08-10T02:01:00.000Z",
          mailUrl: "https://mail.163.com/",
        },
      ];
    },
  };
  const monitor = new NeteaseMonitor({ store, netease, notifier, hub });

  await monitor.checkNow();
  assert.equal(notifier.alerts.length, 1);
  assert.equal(notifier.alerts[0].provider, "netease");
  assert.match(
    store.snapshot().providers.netease.monitor.notificationDeliveryError,
    /Windows/,
  );

  await monitor.checkNow();
  const final = store.snapshot();
  assert.equal(notifier.alerts.length, 2);
  assert.equal(final.alerts.find((alert) => alert.provider === "netease").notificationStatus, "notified");
  assert.equal(final.alerts.find((alert) => alert.provider === "gmail").notificationStatus, "pending");
  assert.equal(final.providers.netease.monitor.notificationDeliveryError, null);
});

import assert from "node:assert/strict";
import test from "node:test";

import { GmailMonitor } from "../server/monitor.js";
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
          email: "user@gmail.com",
          connectedAt: "2026-08-10T00:00:00.000Z",
          ...(overrides.account ?? {}),
          ...(overrides.providers?.gmail?.account ?? {}),
        },
        monitor: {
          ...initial.providers.gmail.monitor,
          ...(overrides.monitor ?? {}),
          ...(overrides.providers?.gmail?.monitor ?? {}),
        },
      },
      netease: {
        account: {
          ...initial.providers.netease.account,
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
    snapshot() {
      return structuredClone(state);
    },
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
    async notifyFailure(message) {
      this.failures.push(message);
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

test("GmailMonitor alerts once for a new message and suppresses it on repeated runs", async () => {
  const store = createMemoryStore();
  const notifier = createNotifierSpy();
  const hub = createHubSpy();
  const queries = [];
  const message = {
    id: "message-1",
    threadId: "thread-1",
    sender: "Policy Team <policy@example.com>",
    subject: "Usage Policy Violation",
    receivedAt: "2026-08-10T00:01:00.000Z",
    gmailUrl: "https://mail.google.com/mail/u/0/#all/thread-1",
  };
  const gmail = {
    hasCredentials: () => true,
    async listMatchingMessages(query) {
      queries.push(query);
      return [structuredClone(message)];
    },
  };
  let tick = 0;
  const monitor = new GmailMonitor({
    store,
    gmail,
    notifier,
    hub,
    now: () => new Date(Date.UTC(2026, 7, 10, 0, tick++)),
  });

  const first = await monitor.checkNow({ source: "manual" });
  const second = await monitor.checkNow({ source: "manual" });

  assert.equal(first.newAlerts.length, 1);
  assert.equal(second.newAlerts.length, 0);
  assert.deepEqual(queries, [
    'in:anywhere newer_than:7d "Usage Policy Violation"',
    'in:anywhere newer_than:7d "Usage Policy Violation"',
  ]);
  assert.equal(notifier.alerts.length, 1);
  assert.equal(notifier.alerts[0].id, "gmail:message-1");
  assert.equal(notifier.alerts[0].attentionStatus, "pending");
  assert.deepEqual(notifier.alertOptions[0], { strong: true });
  assert.equal(
    hub.events.filter(({ event }) => event === "alert").length,
    1,
  );

  const state = store.snapshot();
  assert.deepEqual(state.seenMessageKeys, ["gmail:message-1"]);
  assert.equal(state.alerts.length, 1);
  assert.equal(state.alerts[0].provider, "gmail");
  assert.equal(state.providers.gmail.monitor.totalChecks, 2);
  assert.equal(state.providers.gmail.monitor.failureCount, 0);
});

test("GmailMonitor keeps ordinary notifications when strong mode is disabled", async () => {
  const store = createMemoryStore({
    settings: { strongNotifications: false },
  });
  const notifier = createNotifierSpy();
  const hub = createHubSpy();
  const gmail = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      return [
        {
          id: "message-ordinary",
          threadId: "thread-ordinary",
          sender: "OpenAI",
          subject: "Usage Policy Violation",
          receivedAt: "2026-08-10T00:01:00.000Z",
          gmailUrl: "https://mail.google.com/mail/u/0/#all/thread-ordinary",
        },
      ];
    },
  };
  const monitor = new GmailMonitor({ store, gmail, notifier, hub });

  const result = await monitor.checkNow();

  assert.equal(result.newAlerts[0].attentionStatus, "acknowledged");
  assert.deepEqual(notifier.alertOptions[0], { strong: false });
});

test("GmailMonitor does not report a mailbox failure when the notifier throws", async () => {
  const store = createMemoryStore();
  const hub = createHubSpy();
  const gmail = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      return [
        {
          id: "message-notifier-error",
          threadId: "thread-notifier-error",
          sender: "OpenAI",
          subject: "Usage Policy Violation",
          receivedAt: "2026-08-10T00:01:00.000Z",
          gmailUrl: "https://mail.google.com/mail/u/0/#all/thread-notifier-error",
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
  const monitor = new GmailMonitor({ store, gmail, notifier, hub });

  const result = await monitor.checkNow();
  const state = store.snapshot();

  assert.equal(result.newAlerts.length, 1);
  assert.equal(state.providers.gmail.monitor.lastError, null);
  assert.match(state.providers.gmail.monitor.notificationDeliveryError, /Windows/);
  assert.equal(
    hub.events.filter(({ event }) => event === "failure").length,
    0,
  );
});

test("GmailMonitor suppresses repeated failure notices and records recovery", async () => {
  const store = createMemoryStore();
  const notifier = createNotifierSpy();
  const hub = createHubSpy();
  let attempt = 0;
  const gmail = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      attempt += 1;
      if (attempt <= 2) throw new Error("network unavailable");
      return [];
    },
  };
  let tick = 0;
  const monitor = new GmailMonitor({
    store,
    gmail,
    notifier,
    hub,
    now: () => new Date(Date.UTC(2026, 7, 10, 1, tick++)),
  });

  await assert.rejects(
    monitor.checkNow(),
    (error) => error.code === "gmail-network",
  );
  await assert.rejects(
    monitor.checkNow(),
    (error) => error.code === "gmail-network",
  );

  assert.equal(notifier.failures.length, 1);
  assert.equal(
    hub.events.filter(({ event }) => event === "failure").length,
    1,
  );
  assert.equal(store.snapshot().providers.gmail.monitor.failureCount, 2);

  await monitor.checkNow();

  const recoveredState = store.snapshot();
  assert.equal(recoveredState.providers.gmail.monitor.failureCount, 0);
  assert.equal(recoveredState.providers.gmail.monitor.errorKey, null);
  assert.equal(recoveredState.providers.gmail.monitor.lastError, null);
  assert.equal(
    recoveredState.events.filter(({ type }) => type === "error").length,
    1,
  );
  assert.equal(
    recoveredState.events.filter(({ type }) => type === "recovered").length,
    1,
  );
});

test("GmailMonitor retries a pending Windows notification without duplicating the alert", async () => {
  const store = createMemoryStore();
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
    async notifyFailure(message) {
      this.failures.push(message);
      return true;
    },
  };
  const gmail = {
    hasCredentials: () => true,
    async listMatchingMessages() {
      return [
        {
          id: "message-pending",
          threadId: "thread-pending",
          sender: "Policy Team <policy@example.com>",
          subject: "Usage Policy Violation",
          receivedAt: "2026-08-10T02:01:00.000Z",
          gmailUrl: "https://mail.google.com/mail/u/0/#all/thread-pending",
        },
      ];
    },
  };
  let tick = 0;
  const monitor = new GmailMonitor({
    store,
    gmail,
    notifier,
    hub,
    now: () => new Date(Date.UTC(2026, 7, 10, 2, tick++)),
  });

  const first = await monitor.checkNow();
  assert.equal(first.newAlerts.length, 1);
  assert.equal(store.snapshot().alerts[0].notificationStatus, "pending");
  assert.match(
    store.snapshot().providers.gmail.monitor.notificationDeliveryError,
    /Windows/,
  );

  const second = await monitor.checkNow();
  const finalState = store.snapshot();
  assert.equal(second.newAlerts.length, 0);
  assert.equal(notifier.alerts.length, 2);
  assert.equal(finalState.alerts.length, 1);
  assert.equal(finalState.alerts[0].notificationStatus, "notified");
  assert.ok(finalState.alerts[0].notifiedAt);
  assert.equal(finalState.providers.gmail.monitor.notificationDeliveryError, null);
  assert.equal(
    hub.events.filter(({ event }) => event === "alert").length,
    1,
  );
});

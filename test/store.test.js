import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  JsonStateStore,
  createInitialState,
  mergeStateHistory,
  normaliseState,
} from "../server/store.js";

test("v1 state migrates Gmail ids, alerts, events, and account data to provider state", () => {
  const migrated = normaliseState({
    version: 1,
    settings: createInitialState().settings,
    account: {
      email: "user@gmail.com",
      connectedAt: "2026-08-10T00:00:00.000Z",
    },
    monitor: {
      ...createInitialState().providers.gmail.monitor,
      totalChecks: 9,
    },
    seenMessageIds: ["abc123", "gmail:def456", "abc123"],
    alerts: [
      {
        id: "abc123",
        sender: "OpenAI",
        subject: "Usage Policy Violation",
        receivedAt: "2026-08-10T00:01:00.000Z",
        gmailUrl: "https://mail.google.com/mail/u/0/#all/abc123",
        keyword: "Usage Policy Violation",
        createdAt: "2026-08-10T00:02:00.000Z",
        notificationStatus: "notified",
        notifiedAt: "2026-08-10T00:02:01.000Z",
      },
    ],
    events: [
      {
        id: "event-one",
        type: "match",
        at: "2026-08-10T00:02:00.000Z",
        message: "发现一封邮件。",
      },
    ],
  });

  assert.equal(migrated.version, 2);
  assert.equal(
    migrated.providers.gmail.account.email,
    "user@gmail.com",
  );
  assert.equal(migrated.providers.gmail.monitor.totalChecks, 9);
  assert.deepEqual(migrated.seenMessageKeys, ["gmail:abc123", "gmail:def456"]);
  assert.equal(migrated.alerts[0].id, "gmail:abc123");
  assert.equal(migrated.alerts[0].sourceId, "abc123");
  assert.equal(migrated.alerts[0].provider, "gmail");
  assert.equal(migrated.alerts[0].mailUrl.includes("mail.google.com"), true);
  assert.equal(migrated.alerts[0].attentionStatus, "acknowledged");
  assert.equal(migrated.settings.strongNotifications, true);
  assert.equal(migrated.events[0].provider, "gmail");
});

test("state normalisation namespaces providers and strips unapproved sensitive fields", () => {
  const value = createInitialState();
  value.seenMessageKeys = [
    "gmail:42",
    "netease:0123456789abcdef:991:42",
    "gmail:42",
  ];
  value.alerts = [
    {
      id: "netease:0123456789abcdef:991:42",
      sourceId: "0123456789abcdef:991:42",
      provider: "netease",
      sender: "Sender",
      subject: "<img src=x onerror=alert(1)>",
      receivedAt: "2026-08-10T01:00:00.000Z",
      mailUrl: "javascript:alert(1)",
      keyword: "Usage Policy Violation",
      createdAt: "2026-08-10T01:01:00.000Z",
      read: false,
      attentionStatus: "pending",
      notificationStatus: "pending",
      authorizationCode: "AbCdEfGhIjKlMnOp",
      body: "must not persist",
    },
  ];
  value.providers.netease.authorizationCode = "AbCdEfGhIjKlMnOp";

  const state = normaliseState(value);
  assert.deepEqual(state.seenMessageKeys, [
    "gmail:42",
    "netease:0123456789abcdef:991:42",
  ]);
  assert.equal(state.alerts[0].mailUrl, "https://mail.163.com/");
  assert.equal(state.alerts[0].subject, "<img src=x onerror=alert(1)>");
  assert.equal(state.alerts[0].attentionStatus, "pending");
  assert.equal("authorizationCode" in state.alerts[0], false);
  assert.equal("body" in state.alerts[0], false);
  assert.equal("authorizationCode" in state.providers.netease, false);
  assert.equal(JSON.stringify(state).includes("AbCdEfGhIjKlMnOp"), false);
});

test("legacy alerts default to acknowledged while strong notifications default on", () => {
  const state = normaliseState({
    version: 2,
    settings: {
      keyword: "Usage Policy Violation",
      intervalMinutes: 5,
      lookbackDays: 7,
      monitoringEnabled: true,
      desktopNotifications: true,
    },
    alerts: [
      {
        id: "gmail:legacy-alert",
        provider: "gmail",
        sender: "OpenAI",
        subject: "Usage Policy Violation",
        receivedAt: "2026-08-10T00:00:00.000Z",
        mailUrl: "https://mail.google.com/mail/u/0/#all/legacy-alert",
        createdAt: "2026-08-10T00:00:00.000Z",
      },
    ],
  });

  assert.equal(state.settings.strongNotifications, true);
  assert.equal(state.alerts[0].attentionStatus, "acknowledged");
});

test("JsonStateStore persists v2 dedupe keys across restart and writes a v1 backup", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-store-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  await fs.writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      settings: createInitialState().settings,
      account: { email: "user@gmail.com", connectedAt: null },
      monitor: {},
      seenMessageIds: ["legacy-id"],
      alerts: [],
      events: [],
    }),
  );

  const first = new JsonStateStore(filePath);
  await first.init();
  await first.update((draft) => {
    draft.seenMessageKeys.push("netease:0123456789abcdef:77:8");
  });

  const second = new JsonStateStore(filePath);
  await second.init();
  assert.deepEqual(second.snapshot().seenMessageKeys, [
    "gmail:legacy-id",
    "netease:0123456789abcdef:77:8",
  ]);
  assert.equal(
    JSON.parse(await fs.readFile(filePath, "utf8")).version,
    2,
  );
  assert.equal(
    JSON.parse(await fs.readFile(path.join(directory, "state.v1-backup.json"), "utf8"))
      .version,
    1,
  );
});

test("JsonStateStore restores the previous generation when the primary file is missing", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-store-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const store = new JsonStateStore(filePath);
  await store.init();
  await store.update((draft) => {
    draft.seenMessageKeys = ["gmail:durable-record"];
  });
  await store.update((draft) => {
    draft.events.unshift({
      id: "newer-event",
      provider: "gmail",
      type: "check",
      at: "2026-08-14T00:00:00.000Z",
      message: "newer generation",
    });
  });

  await fs.rm(filePath);
  const recovered = new JsonStateStore(filePath);
  await recovered.init();

  assert.deepEqual(recovered.snapshot().seenMessageKeys, ["gmail:durable-record"]);
  assert.equal(
    recovered.snapshot().events.some((event) => event.type === "recovered"),
    true,
  );
  assert.equal(JSON.parse(await fs.readFile(filePath, "utf8")).version, 2);
});

test("JsonStateStore restores the previous generation when the primary file is invalid", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-store-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const state = createInitialState();
  state.seenMessageKeys = ["gmail:from-previous"];
  await fs.writeFile(`${filePath}.previous`, JSON.stringify(state));
  await fs.writeFile(filePath, "{broken");

  const recovered = new JsonStateStore(filePath);
  await recovered.init();

  assert.deepEqual(recovered.snapshot().seenMessageKeys, ["gmail:from-previous"]);
  assert.equal(
    (await fs.readdir(directory)).some((name) => name.startsWith("state.json.invalid-")),
    true,
  );
});

test("mergeStateHistory keeps current state while restoring unique archived alerts", () => {
  const archive = createInitialState();
  archive.seenMessageKeys = ["gmail:old", "gmail:shared"];
  archive.alerts = [
    {
      id: "gmail:old",
      provider: "gmail",
      sender: "OpenAI",
      subject: "old alert",
      receivedAt: "2026-08-10T00:00:00.000Z",
      mailUrl: "https://mail.google.com/mail/u/0/#all/old",
      createdAt: "2026-08-10T00:00:00.000Z",
      attentionStatus: "acknowledged",
      notificationStatus: "notified",
    },
    {
      id: "gmail:shared",
      provider: "gmail",
      sender: "OpenAI",
      subject: "archived shared alert",
      receivedAt: "2026-08-11T00:00:00.000Z",
      mailUrl: "https://mail.google.com/mail/u/0/#all/shared",
      createdAt: "2026-08-11T00:00:00.000Z",
    },
  ];
  const current = createInitialState();
  current.settings.intervalMinutes = 15;
  current.providers.gmail.account.email = "user@gmail.com";
  current.seenMessageKeys = ["gmail:shared", "gmail:new"];
  current.alerts = [
    {
      id: "gmail:shared",
      provider: "gmail",
      sender: "OpenAI",
      subject: "current shared alert",
      receivedAt: "2026-08-11T00:00:00.000Z",
      mailUrl: "https://mail.google.com/mail/u/0/#all/shared",
      createdAt: "2026-08-11T00:00:00.000Z",
      attentionStatus: "pending",
      notificationStatus: "pending",
    },
    {
      id: "gmail:new",
      provider: "gmail",
      sender: "OpenAI",
      subject: "new alert",
      receivedAt: "2026-08-14T00:00:00.000Z",
      mailUrl: "https://mail.google.com/mail/u/0/#all/new",
      createdAt: "2026-08-14T00:00:00.000Z",
    },
  ];

  const merged = mergeStateHistory(current, archive);
  assert.equal(merged.settings.intervalMinutes, 15);
  assert.equal(merged.providers.gmail.account.email, "user@gmail.com");
  assert.deepEqual(merged.seenMessageKeys.sort(), [
    "gmail:new",
    "gmail:old",
    "gmail:shared",
  ]);
  assert.equal(merged.alerts.length, 3);
  assert.equal(
    merged.alerts.find((alert) => alert.id === "gmail:shared").subject,
    "current shared alert",
  );
});

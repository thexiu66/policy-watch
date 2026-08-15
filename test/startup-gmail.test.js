import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../server/store.js";
import { restoreGmailAtStartup } from "../server/startup-gmail.js";

function fixture(getProfile) {
  let state = createInitialState();
  const store = {
    snapshot: () => structuredClone(state),
    async update(mutator) {
      const draft = structuredClone(state);
      await mutator(draft);
      state = draft;
      return structuredClone(state);
    },
  };
  const gmail = {
    disconnected: false,
    async restore() { return true; },
    async getProfile() { return getProfile(); },
    async disconnectLocal() { this.disconnected = true; },
  };
  return { store, gmail };
}

test("transient Gmail startup failures keep the saved account and retry state", async () => {
  const { store, gmail } = fixture(() => {
    throw new Error("request failed, reason: connect ECONNREFUSED 127.0.0.1:8080");
  });
  const result = await restoreGmailAtStartup({
    appConfig: { allowedEmail: "user@gmail.com" },
    gmail,
    store,
    now: () => new Date("2026-08-14T00:00:00.000Z"),
    randomUUID: () => "startup-network-event",
  });

  assert.equal(result.transientFailure, true);
  assert.equal(store.snapshot().providers.gmail.account.email, "user@gmail.com");
  assert.equal(store.snapshot().providers.gmail.monitor.errorKey, "startup-gmail-network");
  assert.match(store.snapshot().providers.gmail.monitor.lastError, /自动重试/);
  assert.equal(gmail.disconnected, false);
});

test("invalid Gmail startup authorization clears the connected account", async () => {
  const { store, gmail } = fixture(() => {
    const error = new Error("invalid_grant");
    error.response = { status: 401 };
    throw error;
  });
  const result = await restoreGmailAtStartup({
    appConfig: { allowedEmail: "user@gmail.com" },
    gmail,
    store,
  });

  assert.equal(result.transientFailure, false);
  assert.equal(store.snapshot().providers.gmail.account.email, null);
  assert.equal(store.snapshot().providers.gmail.monitor.errorKey, "startup-auth");
});

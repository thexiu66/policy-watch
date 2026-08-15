import assert from "node:assert/strict";
import test from "node:test";

import { MonitorCoordinator } from "../server/monitor-coordinator.js";

function createMonitor(provider, { connected = true, result, error } = {}) {
  return {
    provider,
    calls: [],
    isConnected: () => connected,
    async start(options) {
      this.calls.push(["start", options]);
    },
    async stop() {
      this.calls.push(["stop"]);
    },
    async reschedule(options) {
      this.calls.push(["reschedule", options]);
    },
    async resumeAfterAuth() {
      this.calls.push(["resumeAfterAuth"]);
    },
    async checkNow(options) {
      this.calls.push(["checkNow", options]);
      if (error) throw error;
      return result ?? { skipped: false, newAlerts: [] };
    },
  };
}

test("coordinator preserves Gmail success when 163 fails", async () => {
  const gmailAlert = { id: "gmail:one", provider: "gmail" };
  const gmail = createMonitor("gmail", {
    result: { skipped: false, newAlerts: [gmailAlert] },
  });
  const neteaseError = new Error("163 unavailable");
  neteaseError.code = "netease-network";
  const netease = createMonitor("netease", { error: neteaseError });
  const coordinator = new MonitorCoordinator([gmail, netease]);

  const result = await coordinator.checkNow({ source: "manual" });
  assert.equal(result.partialFailure, true);
  assert.deepEqual(result.newAlerts, [gmailAlert]);
  assert.equal(result.providers.gmail.ok, true);
  assert.equal(result.providers.netease.ok, false);
  assert.equal(gmail.calls.filter(([name]) => name === "checkNow").length, 1);
  assert.equal(netease.calls.filter(([name]) => name === "checkNow").length, 1);
});

test("coordinator skips disconnected providers and routes auth resume independently", async () => {
  const gmail = createMonitor("gmail", { connected: false });
  const neteaseAlert = { id: "netease:one", provider: "netease" };
  const netease = createMonitor("netease", {
    result: { skipped: false, newAlerts: [neteaseAlert] },
  });
  const coordinator = new MonitorCoordinator([gmail, netease]);

  const result = await coordinator.checkNow();
  assert.deepEqual(result.newAlerts, [neteaseAlert]);
  assert.equal(gmail.calls.some(([name]) => name === "checkNow"), false);
  await coordinator.resumeAfterAuth("netease");
  assert.equal(netease.calls.some(([name]) => name === "resumeAfterAuth"), true);
  assert.equal(gmail.calls.some(([name]) => name === "resumeAfterAuth"), false);
});

test("coordinator reports failure only when every connected provider fails", async () => {
  const gmailError = new Error("Gmail unavailable");
  gmailError.code = "gmail-network";
  const neteaseError = new Error("163 unavailable");
  neteaseError.code = "netease-network";
  const coordinator = new MonitorCoordinator([
    createMonitor("gmail", { error: gmailError }),
    createMonitor("netease", { error: neteaseError }),
  ]);

  await assert.rejects(coordinator.checkNow(), (error) => {
    assert.equal(error.code, "gmail-network");
    assert.match(error.message, /所有已连接邮箱/);
    return true;
  });
});

test("coordinator refuses manual checks when no provider is connected", async () => {
  const coordinator = new MonitorCoordinator([
    createMonitor("gmail", { connected: false }),
    createMonitor("netease", { connected: false }),
  ]);
  await assert.rejects(
    coordinator.checkNow(),
    (error) => error.code === "NO_MAILBOX_CONNECTED",
  );
});

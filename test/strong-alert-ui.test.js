import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { JSDOM } from "jsdom";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function monitorState() {
  return {
    baselineReady: true,
    isChecking: false,
    lastCheckAt: null,
    lastSuccessAt: null,
    nextCheckAt: null,
    lastError: null,
    errorKey: null,
    notificationDeliveryError: null,
    failureCount: 0,
    totalChecks: 0,
  };
}

test("strong alert UI ignores legacy history, dedupes SSE, and acknowledges safely", async (t) => {
  const html = await import("node:fs/promises").then((fs) =>
    fs.readFile(path.join(rootDir, "public", "index.html"), "utf8"),
  );
  const dom = new JSDOM(html, {
    url: "http://localhost:4173/",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
  const legacyAlert = {
    id: "gmail:legacy",
    provider: "gmail",
    sender: "OpenAI",
    subject: "Usage Policy Violation",
    receivedAt: "2026-08-09T00:00:00.000Z",
    mailUrl: "https://mail.google.com/mail/u/0/#all/legacy",
    attentionStatus: "acknowledged",
    read: false,
  };
  const state = {
    configReady: true,
    connected: true,
    anyConnected: true,
    allowedEmail: "user@gmail.com",
    settings: {
      keyword: "Usage Policy Violation",
      intervalMinutes: 5,
      lookbackDays: 7,
      monitoringEnabled: true,
      desktopNotifications: true,
      strongNotifications: true,
    },
    account: {
      email: "user@gmail.com",
      connectedAt: "2026-08-10T00:00:00.000Z",
    },
    monitor: monitorState(),
    providers: {
      gmail: {
        connected: true,
        account: {
          email: "user@gmail.com",
          connectedAt: "2026-08-10T00:00:00.000Z",
        },
        monitor: monitorState(),
      },
      netease: {
        connected: false,
        account: { emailMasked: null, connectedAt: null },
        monitor: monitorState(),
      },
    },
    alerts: [legacyAlert],
    events: [],
  };
  const fetchCalls = [];
  const sources = [];

  class FakeEventSource {
    constructor() {
      this.listeners = new Map();
      sources.push(this);
    }

    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }

    emit(type, payload) {
      this.listeners.get(type)?.({ data: JSON.stringify(payload) });
    }
  }

  const originalGlobals = new Map();
  for (const [key, value] of Object.entries({
    window,
    document: window.document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    EventSource: FakeEventSource,
    requestAnimationFrame: (callback) => callback(0),
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url: String(url), options });
      if (String(url).includes("/acknowledge")) {
        const id = decodeURIComponent(String(url).split("/api/alerts/")[1].split("/")[0]);
        const alert = state.alerts.find((item) => item.id === id);
        if (alert) alert.attentionStatus = "acknowledged";
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => structuredClone(state),
      };
    },
  })) {
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    });
  }
  t.after(() => {
    dom.window.close();
    for (const [key, descriptor] of originalGlobals) {
      if (!descriptor) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  });

  const appUrl = `${pathToFileURL(path.join(rootDir, "public", "app.js")).href}?ui-test=${Date.now()}`;
  await import(appUrl);

  const urgent = window.document.querySelector("#urgentAlert");
  assert.equal(urgent.hidden, true, "legacy alerts must not reopen the strong alert");
  assert.equal(sources.length, 1);

  const incoming = {
    id: "gmail:new-alert",
    provider: "gmail",
    sender: '<img src=x onerror="globalThis.compromised=true">',
    subject: "<script>globalThis.compromised=true</script>",
    receivedAt: "2026-08-10T01:00:00.000Z",
    mailUrl: "https://mail.google.com/mail/u/0/#all/new-alert",
    attentionStatus: "pending",
    read: false,
  };
  state.alerts.unshift(incoming);
  sources[0].emit("alert", incoming);
  sources[0].emit("alert", incoming);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(urgent.hidden, false);
  assert.equal(window.document.querySelector("#urgentAlertSender").textContent, incoming.sender);
  assert.equal(window.document.querySelector("#urgentAlertSubject").textContent, incoming.subject);
  assert.equal(urgent.querySelector("img, script"), null);
  assert.equal(window.document.querySelector("#urgentAlertQueue").hidden, true);
  assert.equal(globalThis.compromised, undefined);

  window.document.querySelector("#urgentAlertConfirm").click();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(urgent.hidden, true);
  assert.equal(incoming.read, false);
  assert.equal(
    fetchCalls.filter(({ url }) => url.includes("/acknowledge")).length,
    1,
  );
});

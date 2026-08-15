import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { JSDOM } from "jsdom";

import { createAlertElement, safeMailUrl } from "../public/mail-ui.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testDir, "..");

test("mail links use strict provider host allowlists", () => {
  assert.equal(
    safeMailUrl("gmail", "https://mail.google.com/mail/u/0/#all/abc"),
    "https://mail.google.com/mail/u/0/#all/abc",
  );
  assert.equal(safeMailUrl("gmail", "javascript:alert(1)"), null);
  assert.equal(safeMailUrl("gmail", "https://mail.google.com.evil.example/"), null);
  assert.equal(safeMailUrl("gmail", "http://mail.google.com/"), null);
  assert.equal(
    safeMailUrl("netease", "javascript:alert(1)"),
    "https://mail.163.com/",
  );
});

test("hostile sender and subject values stay inert text in alert markup", () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  const alert = {
    id: "netease:0123456789abcdef:1:2",
    provider: "netease",
    sender: '<svg onload="globalThis.pwned=true"></svg>',
    subject: '<img src=x onerror="globalThis.pwned=true"><script>pwned()</script>',
    receivedAt: "2026-08-10T00:00:00.000Z",
    mailUrl: "javascript:alert(1)",
    read: false,
  };
  const element = createAlertElement({
    document: dom.window.document,
    alert,
    formatDate: () => "08/10 08:00",
  });
  dom.window.document.body.append(element);

  assert.equal(element.querySelector("img, svg, script"), null);
  assert.equal(element.querySelector(".alert-subject").textContent, alert.subject);
  assert.equal(element.querySelector(".alert-meta span:nth-child(2)").textContent, alert.sender);
  assert.equal(element.querySelector("a").href, "https://mail.163.com/");
  assert.equal(element.querySelector("a").rel, "noopener noreferrer");
  assert.equal(dom.window.pwned, undefined);
});

test("163 credential form never asks the browser to autofill or reveal the authorization code", async () => {
  const html = await fs.readFile(path.join(rootDir, "public", "index.html"), "utf8");
  const dom = new JSDOM(html);
  const input = dom.window.document.querySelector("#neteaseCodeInput");
  assert.equal(input.type, "password");
  assert.equal(input.autocomplete, "new-password");
  assert.equal(input.maxLength, 16);
  assert.equal(input.value, "");
  assert.equal(html.includes("innerHTML"), false);
});

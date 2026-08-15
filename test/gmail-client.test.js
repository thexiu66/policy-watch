import assert from "node:assert/strict";
import test from "node:test";

import {
  cleanMailText,
  collectMessageRefs,
  decodeBodyData,
  extractMessageBody,
  htmlToText,
  normaliseDetailedMessage,
  normaliseMessage,
} from "../server/gmail-client.js";
import { buildGmailQuery } from "../server/monitor.js";

test("buildGmailQuery builds the exact configured Gmail phrase query", () => {
  assert.equal(
    buildGmailQuery("  Usage Policy Violation  ", 7),
    'in:anywhere newer_than:7d "Usage Policy Violation"',
  );
});

test("buildGmailQuery escapes quotes and backslashes and bounds lookback days", () => {
  assert.equal(
    buildGmailQuery('a "quoted" \\ phrase', 999),
    'in:anywhere newer_than:30d "a \\"quoted\\" \\\\ phrase"',
  );
  assert.equal(
    buildGmailQuery("keyword", -10),
    'in:anywhere newer_than:1d "keyword"',
  );
  assert.equal(
    buildGmailQuery("keyword", "not-a-number"),
    'in:anywhere newer_than:7d "keyword"',
  );
});

test("cleanMailText strips controls, collapses whitespace, truncates, and falls back", () => {
  assert.equal(
    cleanMailText("  Sender\r\n\tName\u0000 <sender@example.com>  ", "unknown"),
    "Sender Name <sender@example.com>",
  );
  assert.equal(cleanMailText("\r\n\u0000", "unknown"), "unknown");
  assert.equal(cleanMailText("abcdef", "unknown", 4), "abcd");
});

test("normaliseMessage exposes only cleaned metadata and a safe Gmail URL", () => {
  const result = normaliseMessage({
    id: "message/id?unsafe",
    threadId: "../../bad#thread",
    internalDate: "not-a-timestamp",
    payload: {
      headers: [
        { name: "From", value: "Attacker\r\nBcc: victim@example.com" },
        { name: "Subject", value: "  Usage\tPolicy\nViolation\u0000  " },
      ],
    },
  });

  assert.deepEqual(result, {
    id: "message/id?unsafe",
    threadId: "../../bad#thread",
    sender: "Attacker Bcc: victim@example.com",
    subject: "Usage Policy Violation",
    receivedAt: "1970-01-01T00:00:00.000Z",
    gmailUrl:
      "https://mail.google.com/mail/u/0/#all/message%2Fid%3Funsafe",
  });
});

test("normaliseMessage accepts case-insensitive headers and valid Gmail thread ids", () => {
  const result = normaliseMessage({
    id: "msg_1",
    threadId: "thread-ABC_123",
    internalDate: "1767225600000",
    payload: {
      headers: [
        { name: "fRoM", value: "sender@example.com" },
        { name: "SUBJECT", value: "Subject" },
      ],
    },
  });

  assert.equal(result.receivedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(
    result.gmailUrl,
    "https://mail.google.com/mail/u/0/#all/thread-ABC_123",
  );
});

test("collectMessageRefs follows every Gmail result page and removes duplicate ids", async () => {
  const requestedTokens = [];
  const pages = new Map([
    [undefined, { messages: [{ id: "one" }, { id: "two" }], nextPageToken: "p2" }],
    ["p2", { messages: [{ id: "two" }, { id: "three" }], nextPageToken: "p3" }],
    ["p3", { messages: [{ id: "four" }] }],
  ]);

  const result = await collectMessageRefs(async (pageToken) => {
    requestedTokens.push(pageToken);
    return pages.get(pageToken);
  });

  assert.deepEqual(requestedTokens, [undefined, "p2", "p3"]);
  assert.deepEqual(
    result.map((message) => message.id),
    ["one", "two", "three", "four"],
  );
});

test("mail body helpers decode base64url and prefer plain text over HTML", () => {
  const encoded = (value) => Buffer.from(value, "utf8").toString("base64url");
  const payload = {
    mimeType: "multipart/alternative",
    parts: [
      { mimeType: "text/html", body: { data: encoded("<p>HTML &amp; copy</p>") } },
      { mimeType: "text/plain", body: { data: encoded("Plain\r\nbody") } },
    ],
  };

  assert.equal(decodeBodyData(encoded("你好")), "你好");
  assert.equal(htmlToText("<style>x</style><p>A&amp;B<br>C</p>"), " A&B\nC\n");
  assert.equal(extractMessageBody(payload), "Plain\nbody");
});

test("normaliseDetailedMessage exposes a bounded readable body and safe metadata", () => {
  const result = normaliseDetailedMessage({
    id: "abc123",
    threadId: "thread123",
    internalDate: "1767225600000",
    snippet: "  A short\n preview  ",
    payload: {
      mimeType: "text/plain",
      body: { data: Buffer.from("Full body", "utf8").toString("base64url") },
      headers: [
        { name: "From", value: "sender@example.com" },
        { name: "Subject", value: "Subject" },
      ],
    },
  });

  assert.equal(result.snippet, "A short preview");
  assert.equal(result.body, "Full body");
  assert.equal(result.gmailUrl, "https://mail.google.com/mail/u/0/#all/thread123");
});

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createInitialTelegramState,
  TelegramStateStore,
} from "../server/telegram-state.js";

test("telegram state starts unpaired unless an owner is configured", () => {
  assert.equal(createInitialTelegramState().ownerUserId, null);
  assert.equal(createInitialTelegramState("123456").ownerUserId, "123456");
  assert.equal(createInitialTelegramState("not-an-id").ownerUserId, null);
});

test("telegram state persists one owner and bounded safe message ids", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-state-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  const store = new TelegramStateStore(filePath);
  await store.init();
  await store.update((draft) => {
    draft.ownerUserId = "987654";
    draft.ownerChatId = "987654";
    draft.pairedAt = "2026-08-10T00:00:00.000Z";
    draft.seenMessageIds = ["one", "../unsafe", "one", "two"];
  });

  const restored = new TelegramStateStore(filePath);
  await restored.init();
  assert.deepEqual(restored.snapshot(), {
    version: 1,
    ownerUserId: "987654",
    ownerChatId: "987654",
    pairedAt: "2026-08-10T00:00:00.000Z",
    baselineReady: false,
    seenMessageIds: ["one", "two"],
    imap163BaselineReady: false,
    imap163AccountFingerprint: null,
    imap163UidValidity: null,
    imap163LastProcessedUid: 0,
  });
});

test("configured owner overrides a stale paired owner", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-state-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state.json");
  await fs.writeFile(
    filePath,
    JSON.stringify({
      ownerUserId: "111",
      ownerChatId: "111",
      pairedAt: "2026-08-10T00:00:00.000Z",
      baselineReady: true,
      seenMessageIds: ["old-message"],
      imap163BaselineReady: true,
      imap163UidValidity: "991",
      imap163LastProcessedUid: 42,
    }),
  );
  const store = new TelegramStateStore(filePath, "222");
  await store.init();
  assert.deepEqual(store.snapshot(), {
    version: 1,
    ownerUserId: "222",
    ownerChatId: "222",
    pairedAt: "1970-01-01T00:00:00.000Z",
    baselineReady: false,
    seenMessageIds: [],
    imap163BaselineReady: false,
    imap163AccountFingerprint: null,
    imap163UidValidity: null,
    imap163LastProcessedUid: 0,
  });
});

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { acquireProcessLock } from "../server/process-lock.js";

test("process lock rejects a live duplicate and releases only its own record", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-lock-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "policy-watch.lock");
  const first = await acquireProcessLock(lockPath, {
    pid: 111,
    isProcessAlive: (pid) => pid === 111,
  });

  await assert.rejects(
    acquireProcessLock(lockPath, {
      pid: 222,
      isProcessAlive: (pid) => pid === 111,
    }),
    (error) => error.code === "APP_ALREADY_RUNNING",
  );
  await first.release();
  await assert.rejects(fs.access(lockPath), (error) => error.code === "ENOENT");
});

test("process lock replaces a stale record", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "policy-watch-lock-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "policy-watch.lock");
  await fs.writeFile(lockPath, JSON.stringify({ pid: 111, nonce: "stale" }));

  const lock = await acquireProcessLock(lockPath, {
    pid: 222,
    isProcessAlive: () => false,
  });
  const record = JSON.parse(await fs.readFile(lockPath, "utf8"));
  assert.equal(record.pid, 222);
  await lock.release();
});

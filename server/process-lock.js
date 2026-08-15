import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { hardenPrivateFile } from "./file-security.js";

function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export async function acquireProcessLock(
  lockPath,
  {
    pid = process.pid,
    isProcessAlive = defaultIsProcessAlive,
    now = () => new Date(),
  } = {},
) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const nonce = crypto.randomUUID();
  const record = {
    pid,
    nonce,
    startedAt: now().toISOString(),
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let handle;
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      hardenPrivateFile(lockPath);

      let released = false;
      return {
        path: lockPath,
        async release() {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(await fs.readFile(lockPath, "utf8"));
            if (current.pid === pid && current.nonce === nonce) {
              await fs.rm(lockPath, { force: true });
            }
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        },
      };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if (error.code !== "EEXIST") throw error;

      let existingPid = 0;
      try {
        const existing = JSON.parse(await fs.readFile(lockPath, "utf8"));
        existingPid = Number(existing.pid);
      } catch {
        existingPid = 0;
      }
      if (isProcessAlive(existingPid)) {
        const locked = new Error("Policy Watch is already running.");
        locked.code = "APP_ALREADY_RUNNING";
        locked.pid = existingPid;
        throw locked;
      }
      await fs.rm(lockPath, { force: true });
    }
  }

  const error = new Error("Unable to acquire the Policy Watch process lock.");
  error.code = "APP_LOCK_FAILED";
  throw error;
}

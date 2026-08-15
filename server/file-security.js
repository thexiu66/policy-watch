import os from "node:os";
import { spawnSync } from "node:child_process";

export function hardenPrivateFile(filePath) {
  if (process.platform !== "win32") return;

  const username = os.userInfo().username;
  if (!username) return;

  spawnSync(
    "icacls",
    [filePath, "/inheritance:r", "/grant:r", `${username}:(F)`],
    { windowsHide: true, stdio: "ignore" },
  );
}

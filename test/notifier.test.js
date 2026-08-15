import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import test from "node:test";

import { DesktopNotifier } from "../server/notifier.js";

function createSpawnSpy({ code = 0, throwSynchronously = false } = {}) {
  const calls = [];
  const spawnProcess = (command, args, options) => {
    calls.push({ command, args, options });
    if (throwSynchronously) throw new Error("spawn failed");
    const child = new EventEmitter();
    child.kill = () => true;
    queueMicrotask(() => child.emit("exit", code));
    return child;
  };
  return { calls, spawnProcess };
}

test("urgent Windows notifications use a long alarm toast without script injection", async () => {
  const { calls, spawnProcess } = createSpawnSpy();
  const notifier = new DesktopNotifier({
    platform: "win32",
    spawnProcess,
    systemRoot: "C:\\Windows",
  });
  const hostileTitle = 'Usage <Policy> $(Get-ChildItem) "Violation"';
  const hostileMessage = "sender@example.com\n& exit 99";

  const delivered = await notifier.send({
    title: hostileTitle,
    message: hostileMessage,
    tag: "gmail:message-1",
    url: "https://mail.google.com/mail/u/0/#all/message-1",
    urgent: true,
  });

  assert.equal(delivered, true);
  assert.equal(calls.length, 1);
  const [{ command, args, options }] = calls;
  assert.equal(
    command,
    path.join(
      "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
  );
  assert.deepEqual(args.slice(0, 4), [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
  ]);
  assert.equal(options.windowsHide, true);
  assert.equal(options.stdio, "ignore");
  assert.equal(options.env.POLICY_WATCH_TITLE, hostileTitle);
  assert.equal(options.env.POLICY_WATCH_MESSAGE, hostileMessage);
  assert.equal(options.env.POLICY_WATCH_URGENT, "1");
  assert.equal(options.env.POLICY_WATCH_ACTION, "打开监控台");
  assert.equal(
    options.env.POLICY_WATCH_TAG,
    crypto.createHash("sha256").update("gmail:message-1").digest("hex").slice(0, 16),
  );

  const encodedCommand = args.at(-1);
  const script = Buffer.from(encodedCommand, "base64").toString("utf16le");
  assert.match(script, /SetAttribute\("duration", "long"\)/);
  assert.match(script, /SetAttribute\("scenario", "alarm"\)/);
  assert.match(script, /Notification\.Looping\.Alarm2/);
  assert.match(script, /CreateElement\("actions"\)/);
  assert.match(script, /SetAttribute\("activationType", "protocol"\)/);
  assert.equal(script.includes(hostileTitle), false);
  assert.equal(script.includes(hostileMessage), false);
});

test("real match notifications are urgent and keep only allowlisted mail links", async () => {
  const { calls, spawnProcess } = createSpawnSpy();
  const notifier = new DesktopNotifier({
    platform: "win32",
    spawnProcess,
    dashboardUrl: "http://localhost:4173/#alerts",
  });

  await notifier.notifyAlert({
    id: "gmail:message-2",
    provider: "gmail",
    receivedAt: "2026-08-10T02:00:00.000Z",
    sender: "OpenAI",
    subject: "Usage Policy Violation",
    mailUrl: "https://mail.google.com/mail/u/0/#all/message-2",
  });
  await notifier.notifyAlert({
    id: "gmail:message-3",
    provider: "gmail",
    receivedAt: "2026-08-10T02:00:00.000Z",
    sender: "OpenAI",
    subject: "Usage Policy Violation",
    mailUrl: "https://mail.google.com.attacker.example/message-3",
  });

  assert.equal(calls[0].options.env.POLICY_WATCH_URGENT, "1");
  assert.equal(
    calls[0].options.env.POLICY_WATCH_URL,
    "https://mail.google.com/mail/u/0/#all/message-2",
  );
  assert.equal(calls[0].options.env.POLICY_WATCH_ACTION, "打开邮件");
  assert.equal(
    calls[1].options.env.POLICY_WATCH_URL,
    "http://localhost:4173/#alerts",
  );
  assert.equal(calls[1].options.env.POLICY_WATCH_ACTION, "打开监控台");

  await notifier.notifyAlert(
    {
      id: "gmail:message-4",
      provider: "gmail",
      receivedAt: "2026-08-10T02:00:00.000Z",
      sender: "OpenAI",
      subject: "Usage Policy Violation",
      mailUrl: "https://mail.google.com/mail/u/0/#all/message-4",
    },
    { strong: false },
  );
  assert.equal(calls[2].options.env.POLICY_WATCH_URGENT, "0");
  assert.equal(calls[2].options.env.POLICY_WATCH_ACTION, "");
});

test("test alerts are urgent, fixed-content notifications and failures stay normal", async () => {
  const { calls, spawnProcess } = createSpawnSpy();
  const notifier = new DesktopNotifier({
    platform: "win32",
    spawnProcess,
    dashboardUrl: "http://localhost:4173/#alerts",
  });

  assert.equal(await notifier.notifyTestAlert(), true);
  assert.equal(await notifier.notifyFailure("网络暂时不可用", "Gmail"), true);

  assert.equal(calls[0].options.env.POLICY_WATCH_TITLE, "强提醒测试");
  assert.match(calls[0].options.env.POLICY_WATCH_MESSAGE, /不是真实邮件/);
  assert.equal(calls[0].options.env.POLICY_WATCH_URL, "http://localhost:4173/#alerts");
  assert.equal(calls[0].options.env.POLICY_WATCH_ACTION, "打开监控台");
  assert.equal(calls[0].options.env.POLICY_WATCH_URGENT, "1");
  assert.equal(calls[1].options.env.POLICY_WATCH_URGENT, "0");
});

test("notifier fails closed off Windows or when PowerShell cannot start", async () => {
  const offWindows = createSpawnSpy();
  const disabled = new DesktopNotifier({
    platform: "linux",
    spawnProcess: offWindows.spawnProcess,
  });
  assert.equal(
    await disabled.send({ title: "title", message: "message", urgent: true }),
    false,
  );
  assert.equal(offWindows.calls.length, 0);

  const broken = createSpawnSpy({ throwSynchronously: true });
  const notifier = new DesktopNotifier({
    platform: "win32",
    spawnProcess: broken.spawnProcess,
  });
  assert.equal(
    await notifier.send({ title: "title", message: "message", urgent: true }),
    false,
  );

  const explicitlyDisabled = createSpawnSpy();
  const disabledNotifier = new DesktopNotifier({
    enabled: false,
    platform: "win32",
    spawnProcess: explicitlyDisabled.spawnProcess,
  });
  assert.equal(
    await disabledNotifier.send({ title: "title", message: "message" }),
    false,
  );
  assert.equal(explicitlyDisabled.calls.length, 0);
});

test("notifier handles nonzero exit, asynchronous error, and timeout", async () => {
  const nonzero = createSpawnSpy({ code: 1 });
  const nonzeroNotifier = new DesktopNotifier({
    platform: "win32",
    spawnProcess: nonzero.spawnProcess,
  });
  assert.equal(
    await nonzeroNotifier.send({ title: "title", message: "message" }),
    false,
  );

  const errorNotifier = new DesktopNotifier({
    platform: "win32",
    spawnProcess() {
      const child = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => child.emit("error", new Error("spawn error")));
      return child;
    },
  });
  assert.equal(
    await errorNotifier.send({ title: "title", message: "message" }),
    false,
  );

  let killed = false;
  const timeoutNotifier = new DesktopNotifier({
    platform: "win32",
    timeoutMs: 5,
    spawnProcess() {
      const child = new EventEmitter();
      child.kill = () => {
        killed = true;
        return true;
      };
      return child;
    },
  });
  assert.equal(
    await timeoutNotifier.send({ title: "title", message: "message" }),
    false,
  );
  assert.equal(killed, true);
});

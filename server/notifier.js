import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const toastScript = `
$ErrorActionPreference = "Stop"
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$nodes = $template.GetElementsByTagName("text")
$nodes.Item(0).AppendChild($template.CreateTextNode($env:POLICY_WATCH_TITLE)) > $null
$nodes.Item(1).AppendChild($template.CreateTextNode($env:POLICY_WATCH_MESSAGE)) > $null
if ($env:POLICY_WATCH_URGENT -eq "1") {
  $template.DocumentElement.SetAttribute("duration", "long")
  $template.DocumentElement.SetAttribute("scenario", "alarm")
  $audio = $template.CreateElement("audio")
  $audio.SetAttribute("src", "ms-winsoundevent:Notification.Looping.Alarm2")
  $audio.SetAttribute("loop", "true")
  $template.DocumentElement.AppendChild($audio) > $null
  if ($env:POLICY_WATCH_URL -and $env:POLICY_WATCH_ACTION) {
    $actions = $template.CreateElement("actions")
    $action = $template.CreateElement("action")
    $action.SetAttribute("content", $env:POLICY_WATCH_ACTION)
    $action.SetAttribute("arguments", $env:POLICY_WATCH_URL)
    $action.SetAttribute("activationType", "protocol")
    $actions.AppendChild($action) > $null
    $template.DocumentElement.AppendChild($actions) > $null
  }
}
if ($env:POLICY_WATCH_URL) {
  $template.DocumentElement.SetAttribute("launch", $env:POLICY_WATCH_URL)
  $template.DocumentElement.SetAttribute("activationType", "protocol")
}
$toast = [Windows.UI.Notifications.ToastNotification]::new($template)
if ($env:POLICY_WATCH_TAG) {
  $toast.Tag = $env:POLICY_WATCH_TAG
  $toast.Group = "PolicyWatch"
}
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Policy Watch").Show($toast)
`;

const encodedToastScript = Buffer.from(toastScript, "utf16le").toString("base64");
const defaultDashboardUrl = "http://localhost:4173/#alerts";

function normaliseDashboardUrl(value) {
  try {
    const url = new URL(value);
    const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return url.protocol === "http:" && localHost ? url.href : "";
  } catch {
    return "";
  }
}

export class DesktopNotifier {
  constructor({
    enabled = true,
    platform = process.platform,
    spawnProcess = spawn,
    systemRoot = process.env.SystemRoot || "C:\\Windows",
    timeoutMs = 10_000,
    dashboardUrl = defaultDashboardUrl,
  } = {}) {
    this.enabled = enabled;
    this.platform = platform;
    this.spawnProcess = spawnProcess;
    this.systemRoot = systemRoot;
    this.timeoutMs = timeoutMs;
    this.dashboardUrl = normaliseDashboardUrl(dashboardUrl) || defaultDashboardUrl;
  }

  async send({
    title,
    message,
    tag = "",
    url = "",
    urgent = false,
    actionLabel = "",
  }) {
    if (!this.enabled || this.platform !== "win32") return false;

    return new Promise((resolve) => {
      const powershell = path.join(
        this.systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      let child;
      let settled = false;
      let timer;
      const finish = (delivered) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(delivered);
      };

      try {
        child = this.spawnProcess(
          powershell,
          [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            encodedToastScript,
          ],
          {
            windowsHide: true,
            stdio: "ignore",
            env: {
              ...process.env,
              POLICY_WATCH_TITLE: String(title ?? "").slice(0, 120),
              POLICY_WATCH_MESSAGE: String(message ?? "").slice(0, 480),
              POLICY_WATCH_TAG: tag
                ? crypto.createHash("sha256").update(String(tag)).digest("hex").slice(0, 16)
                : "",
              POLICY_WATCH_URL: String(url || "").slice(0, 1000),
              POLICY_WATCH_URGENT: urgent ? "1" : "0",
              POLICY_WATCH_ACTION: urgent
                ? String(actionLabel || "打开监控台").slice(0, 40)
                : "",
            },
          },
        );
      } catch {
        finish(false);
        return;
      }

      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0));
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // The process may already have exited between the timer and kill call.
        }
        finish(false);
      }, this.timeoutMs);
      timer.unref?.();
    });
  }

  notifyAlert(alert, { strong = true } = {}) {
    const provider = alert.provider === "netease"
      ? alert.accountLabel
        ? `163 · ${alert.accountLabel}`
        : "163 邮箱"
      : "Gmail";
    const receivedAt = new Date(alert.receivedAt);
    const formattedTime = Number.isNaN(receivedAt.getTime())
      ? "接收时间未知"
      : new Intl.DateTimeFormat("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(receivedAt);
    let url = "";
    try {
      const parsed = new URL(alert.mailUrl || alert.gmailUrl || "");
      if (
        parsed.protocol === "https:" &&
        ((alert.provider === "netease" && parsed.hostname === "mail.163.com") ||
          (alert.provider !== "netease" && parsed.hostname === "mail.google.com"))
      ) {
        url = parsed.href;
      }
    } catch {
      // A notification remains useful without a clickable link.
    }
    return this.send({
      title: "发现 Usage Policy Violation",
      message: `${provider} · ${formattedTime}\n${alert.sender}\n${alert.subject}`.slice(0, 480),
      tag: alert.id,
      url: url || this.dashboardUrl,
      urgent: Boolean(strong),
      actionLabel: url ? "打开邮件" : "打开监控台",
    });
  }

  notifyTestAlert() {
    return this.send({
      title: "强提醒测试",
      message: "Gmail · 测试提醒，不是真实邮件。\n警报音与长通知工作正常。",
      tag: "policy-watch-strong-test",
      url: this.dashboardUrl,
      urgent: true,
      actionLabel: "打开监控台",
    });
  }

  notifyFailure(message, provider = "邮箱") {
    return this.send({
      title: `${provider}监控需要处理`,
      message: String(message).slice(0, 480),
    });
  }
}

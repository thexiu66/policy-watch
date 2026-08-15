import crypto from "node:crypto";
import { classifyGmailError } from "./monitor.js";
import { appendEvent } from "./store.js";

function wrongAccountFailure() {
  return {
    key: "gmail-auth",
    fatal: true,
    message: "Gmail 授权账号不匹配，请重新连接指定账号。",
  };
}

export async function restoreGmailAtStartup({
  appConfig,
  gmail,
  store,
  now = () => new Date(),
  randomUUID = () => crypto.randomUUID(),
}) {
  try {
    const restored = await gmail.restore();
    if (!restored) {
      await store.update((draft) => {
        const provider = draft.providers.gmail;
        if (provider.monitor.errorKey === "oauth-callback") {
          provider.monitor.lastError = null;
          provider.monitor.errorKey = null;
          provider.monitor.failureCount = 0;
        }
      });
      return { restored: false, transientFailure: false };
    }

    const profile = await gmail.getProfile();
    const email = String(profile.emailAddress || "").toLowerCase();
    if (appConfig.allowedEmail && email !== appConfig.allowedEmail) {
      await gmail.disconnectLocal();
      const error = new Error("Stored Gmail account does not match the allowed account.");
      error.code = "WRONG_GMAIL_ACCOUNT";
      throw error;
    }

    await store.update((draft) => {
      const provider = draft.providers.gmail;
      provider.account.email = email;
      provider.account.connectedAt ||= now().toISOString();
      provider.monitor.lastError = null;
      provider.monitor.errorKey = null;
      provider.monitor.failureCount = 0;
    });
    return { restored: true, transientFailure: false };
  } catch (error) {
    const failure = error.code === "WRONG_GMAIL_ACCOUNT"
      ? wrongAccountFailure()
      : classifyGmailError(error);
    const at = now().toISOString();
    await store.update((draft) => {
      const provider = draft.providers.gmail;
      const errorKey = failure.fatal ? "startup-auth" : `startup-${failure.key}`;
      const isNewFailure = provider.monitor.errorKey !== errorKey;
      if (failure.fatal) {
        provider.account = { email: null, connectedAt: null };
      } else {
        provider.account.email ||= appConfig.allowedEmail || null;
        provider.account.connectedAt ||= at;
      }
      provider.monitor.lastError = failure.message;
      provider.monitor.errorKey = errorKey;
      provider.monitor.failureCount += 1;
      if (isNewFailure) {
        appendEvent(draft, {
          id: randomUUID(),
          provider: "gmail",
          type: "error",
          at,
          message: failure.message,
          source: "startup",
        });
      }
    });
    return {
      restored: false,
      transientFailure: !failure.fatal,
      failure,
    };
  }
}

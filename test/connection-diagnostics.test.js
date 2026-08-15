import assert from "node:assert/strict";
import test from "node:test";

import {
  OFFICIAL_HELP_URLS,
  diagnoseGoogleOAuth,
  diagnoseImapConnection,
} from "../server/connection-diagnostics.js";

test("IMAP diagnostics distinguish auth, network, DNS and TLS without exposing secrets", () => {
  const secret = "AbCdEfGhIjKl12Op";
  const cases = [
    [{ code: "AUTHENTICATIONFAILED", message: `bad ${secret}` }, "QQ_AUTH_FAILED"],
    [{ code: "ETIMEDOUT", message: `timeout ${secret}` }, "QQ_NETWORK_FAILED"],
    [{ code: "ENOTFOUND", message: `dns ${secret}` }, "QQ_DNS_FAILED"],
    [{ code: "CERT_HAS_EXPIRED", message: `tls ${secret}` }, "QQ_TLS_FAILED"],
  ];
  for (const [error, code] of cases) {
    const output = diagnoseImapConnection(error, "qq");
    assert.equal(output.diagnosis.code, code);
    assert.equal(JSON.stringify(output).includes(secret), false);
    assert.equal(OFFICIAL_HELP_URLS.includes(output.diagnosis.helpUrl), true);
  }
});
test("Google access_denied explains test-user configuration and uses an official link", () => {
  const diagnosis = diagnoseGoogleOAuth(new Error("403 access_denied"));
  assert.equal(diagnosis.code, "GOOGLE_ACCESS_DENIED");
  assert.match(diagnosis.steps.join(" "), /测试用户/);
  assert.equal(OFFICIAL_HELP_URLS.includes(diagnosis.helpUrl), true);
});

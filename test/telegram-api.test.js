import assert from "node:assert/strict";
import test from "node:test";

import {
  TelegramApiClient,
  TelegramApiError,
  chunkTelegramText,
  escapeTelegramHtml,
  parseTelegramCommand,
  validateTelegramBotToken,
} from "../server/telegram-api.js";

const token = `123456789:${"A".repeat(35)}`;

function telegramResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("validates the basic bot token shape without exposing rejected input", () => {
  assert.equal(validateTelegramBotToken(token), token);

  const rejected = `bad-token-${"secret".repeat(5)}`;
  assert.throws(validateTelegramBotToken.bind(null, rejected), (error) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal(error.message.includes(rejected), false);
    return true;
  });
});

test("call uses injected fetch, JSON payloads, and the supplied AbortSignal", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return telegramResponse({ ok: true, result: { id: 42 } });
  };
  const client = new TelegramApiClient({ token, fetchImpl });
  const controller = new AbortController();

  const result = await client.call(
    "customMethod",
    { answer: 42 },
    { signal: controller.signal },
  );

  assert.deepEqual(result, { id: 42 });
  assert.equal(
    requests[0].url,
    `https://api.telegram.org/bot${token}/customMethod`,
  );
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["content-type"], "application/json");
  assert.equal(requests[0].options.body, '{"answer":42}');
  assert.equal(requests[0].options.signal, controller.signal);
});

test("call forwards an optional Undici dispatcher without exposing the token", async () => {
  const dispatcher = { dispatch() {} };
  let requestOptions;
  const client = new TelegramApiClient({
    token,
    dispatcher,
    fetchImpl: async (url, options) => {
      requestOptions = options;
      return telegramResponse({ ok: true, result: true });
    },
  });

  await client.getMe();
  assert.equal(requestOptions.dispatcher, dispatcher);
  assert.equal(JSON.stringify(client).includes(token), false);
});

test("the fetch option is also injectable and client inspection omits the token", async () => {
  const client = new TelegramApiClient({
    token,
    fetch: async () => telegramResponse({ ok: true, result: { ok: true } }),
  });

  assert.deepEqual(await client.getMe(), { ok: true });
  assert.equal(JSON.stringify(client).includes(token), false);
});

test("convenience methods create the expected Bot API calls", async () => {
  const calls = [];
  const client = new TelegramApiClient({
    token,
    fetchImpl: async (url, options) => {
      calls.push({
        method: url.slice(url.lastIndexOf("/") + 1),
        payload: JSON.parse(options.body),
        signal: options.signal,
      });
      return telegramResponse({ ok: true, result: true });
    },
  });
  const signal = new AbortController().signal;

  await client.getMe();
  await client.deleteWebhook();
  await client.deleteWebhook(true);
  await client.setMyCommands([
    { command: "status", description: "Show status" },
  ]);
  await client.getUpdates(12, 25, signal);
  await client.sendMessage(99, "hello", {
    parse_mode: "HTML",
    disable_web_page_preview: true,
    chat_id: "cannot-override",
    text: "cannot override",
  });

  assert.deepEqual(calls, [
    { method: "getMe", payload: {}, signal: undefined },
    { method: "deleteWebhook", payload: {}, signal: undefined },
    {
      method: "deleteWebhook",
      payload: { drop_pending_updates: true },
      signal: undefined,
    },
    {
      method: "setMyCommands",
      payload: {
        commands: [{ command: "status", description: "Show status" }],
      },
      signal: undefined,
    },
    {
      method: "getUpdates",
      payload: { timeout: 25, offset: 12 },
      signal,
    },
    {
      method: "sendMessage",
      payload: {
        parse_mode: "HTML",
        disable_web_page_preview: true,
        chat_id: 99,
        text: "hello",
      },
      signal: undefined,
    },
  ]);
});

test("Telegram API failures are descriptive and redact the token", async () => {
  const client = new TelegramApiClient({
    token,
    fetchImpl: async () =>
      telegramResponse(
        {
          ok: false,
          error_code: 401,
          description: `Unauthorized request for ${token}`,
          parameters: { retry_after: 3 },
        },
        401,
      ),
  });

  await assert.rejects(client.getMe(), (error) => {
    assert.equal(error instanceof TelegramApiError, true);
    assert.equal(error.method, "getMe");
    assert.equal(error.status, 401);
    assert.equal(error.errorCode, 401);
    assert.deepEqual(error.parameters, { retry_after: 3 });
    assert.match(error.message, /HTTP 401/);
    assert.match(error.message, /Unauthorized request/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
});

test("network and invalid-response errors do not echo fetch secrets", async () => {
  const networkClient = new TelegramApiClient({
    token,
    fetchImpl: async () => {
      throw new Error(`fetch failed for bot${token}`);
    },
  });

  await assert.rejects(networkClient.getMe(), (error) => {
    assert.equal(error.code, "TELEGRAM_NETWORK_ERROR");
    assert.equal(error.message.includes(token), false);
    return true;
  });

  const invalidClient = new TelegramApiClient({
    token,
    fetchImpl: async () => new Response("not json", { status: 502 }),
  });
  await assert.rejects(invalidClient.getMe(), (error) => {
    assert.equal(error instanceof TelegramApiError, true);
    assert.match(error.message, /invalid JSON response \(HTTP 502\)/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
});

test("an aborted request is recognizable and never reaches fetch", async () => {
  let fetchCalled = false;
  const client = new TelegramApiClient({
    token,
    fetchImpl: async () => {
      fetchCalled = true;
      return telegramResponse({ ok: true, result: [] });
    },
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    client.getUpdates(undefined, 30, controller.signal),
    (error) => error.name === "AbortError" && error.code === "ABORT_ERR",
  );
  assert.equal(fetchCalled, false);
});

test("escapeTelegramHtml escapes text and attribute-sensitive characters", () => {
  assert.equal(
    escapeTelegramHtml(`<b title="Tom & Jerry's">hello</b>`),
    "&lt;b title=&quot;Tom &amp; Jerry&#39;s&quot;&gt;hello&lt;/b&gt;",
  );
});

test("parseTelegramCommand supports addressed commands and arguments", () => {
  assert.deepEqual(parseTelegramCommand("/STATUS@MyPolicyBot  one two\nthree"), {
    command: "status",
    botUsername: "MyPolicyBot",
    args: "one two\nthree",
  });
  assert.deepEqual(parseTelegramCommand("/help"), {
    command: "help",
    botUsername: null,
    args: "",
  });
  assert.equal(
    parseTelegramCommand("/status@OtherBot", "MyPolicyBot"),
    null,
  );
  assert.equal(parseTelegramCommand("please /status"), null);
  assert.equal(parseTelegramCommand("/status-not-a-command"), null);
});

test("chunkTelegramText preserves content, favors boundaries, and keeps Unicode valid", () => {
  const text = `${"a".repeat(3998)}\u{1f600}${"b".repeat(20)}\nlast line`;
  const chunks = chunkTelegramText(text);

  assert.equal(chunks.join(""), text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 4000));
  assert.ok(
    chunks.every(
      (chunk) =>
        !/[\uD800-\uDBFF]$/u.test(chunk) &&
        !/^[\uDC00-\uDFFF]/u.test(chunk),
    ),
  );
  assert.deepEqual(chunkTelegramText("one two three", 8), ["one two ", "three"]);
  assert.deepEqual(chunkTelegramText(""), []);
  assert.throws(() => chunkTelegramText("too large", 4001), RangeError);
});

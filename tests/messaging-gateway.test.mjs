import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installTestStubs } from "./helpers/test-hooks.mjs";

installTestStubs();

const realSetImmediate = globalThis.setImmediate;
const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const readSource = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

const ENV_KEYS = [
  "NEXT_PUBLIC_MESSAGING_GATEWAY_URL",
  "NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const gateway = await import("../lib/messaging-gateway.ts");
const {
  MessagingGatewaySocket,
  __resetMessagingGatewaySocketForTests,
  activeTypingUsers,
  applyTypingEvent,
  clearGatewayTyping,
  fetchGatewayMessages,
  fetchGatewayPresence,
  gatewayChatId,
  markGatewayRead,
  messagingGatewayBaseUrl,
  messagingGatewayEnabled,
  messagingGatewayWebSocketUrl,
  nextReconnectDelay,
  parseGatewayFrame,
  sendGatewayPresence,
  sendGatewayTyping,
} = gateway;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  send(data) {
    assert.equal(this.readyState, FakeWebSocket.OPEN, "send on non-open socket");
    this.sent.push(JSON.parse(String(data)));
  }

  receive(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  serverClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
}

let originalFetch;
const requests = [];
let fetchHandler = null;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 10_000 });
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  };
  __resetMessagingGatewaySocketForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_URL = "https://messaging.test";
  delete process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED;
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const record = {
      url: String(url),
      method: init.method ?? "GET",
      body: init.body ? JSON.parse(String(init.body)) : null,
      headers: init.headers,
    };
    requests.push(record);
    if (!fetchHandler) throw new Error(`unexpected fetch ${record.url}`);
    return fetchHandler(record);
  };
  requests.length = 0;
  fetchHandler = null;
});

afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = originalFetch;
  delete globalThis.WebSocket;
  delete globalThis.window;
  delete globalThis.document;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ── URL / flags / frame parsing ────────────────────────────────────────

test("gateway URL helpers normalize base and build ws/wss /v1/ws endpoint", () => {
  assert.equal(messagingGatewayBaseUrl(), "https://messaging.test");
  assert.equal(messagingGatewayWebSocketUrl(), "wss://messaging.test/v1/ws");

  process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_URL = "http://127.0.0.1:8082/";
  assert.equal(messagingGatewayBaseUrl(), "http://127.0.0.1:8082");
  assert.equal(messagingGatewayWebSocketUrl(), "ws://127.0.0.1:8082/v1/ws");

  delete process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_URL;
  assert.equal(messagingGatewayBaseUrl(), null);
  assert.equal(messagingGatewayWebSocketUrl(), null);
});

test("gateway enable flag defaults to URL presence and honors explicit off/on", () => {
  assert.equal(messagingGatewayEnabled(), true);
  process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED = "false";
  assert.equal(messagingGatewayEnabled(), false);
  process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED = "0";
  assert.equal(messagingGatewayEnabled(), false);
  delete process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_URL;
  process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED = "true";
  assert.equal(messagingGatewayEnabled(), true);
  delete process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED;
  assert.equal(messagingGatewayEnabled(), false, "no URL and no flag = disabled");
});

test("gatewayChatId maps DM rows via chat_id and groups via id fallback", () => {
  assert.equal(
    gatewayChatId({ id: "peer-1", type: "direct", chat_id: "conv-1" }),
    "conv-1",
  );
  assert.equal(gatewayChatId({ id: "group-1", type: "group", chat_id: null }), "group-1");
  assert.equal(gatewayChatId({ id: "group-1", type: "group" }), "group-1");
  assert.equal(gatewayChatId({ id: "peer-1", type: "direct", chat_id: null }), null);
});

test("parseGatewayFrame accepts hint/typing/presence/read/delivery/lagged and rejects garbage", () => {
  const hint = parseGatewayFrame(
    JSON.stringify({
      type: "hint",
      chat_id: "chat-1",
      seq_id: 42,
      message_id: "msg-1",
      event: "insert",
      sender_id: "user-1",
    }),
  );
  assert.deepEqual(hint, {
    type: "hint",
    chat_id: "chat-1",
    seq_id: 42,
    message_id: "msg-1",
    event: "insert",
    sender_id: "user-1",
  });
  assert.deepEqual(
    parseGatewayFrame({ type: "hint", chat_id: "chat-1", seq_id: "oops" }),
    null,
  );
  assert.deepEqual(
    parseGatewayFrame({ type: "typing", chat_id: "chat-1", user_id: "u-1", ttl_ms: 5000 }),
    { type: "typing", chat_id: "chat-1", user_id: "u-1", ttl_ms: 5000 },
  );
  assert.deepEqual(
    parseGatewayFrame({
      type: "presence",
      chat_id: "chat-1",
      user_id: "u-1",
      online: true,
      last_seen: "2026-01-01T00:00:00Z",
    }),
    {
      type: "presence",
      chat_id: "chat-1",
      user_id: "u-1",
      online: true,
      last_seen: "2026-01-01T00:00:00Z",
    },
  );
  assert.deepEqual(
    parseGatewayFrame({ type: "read", chat_id: "chat-1", user_id: "u-1", seq_id: 7 }),
    { type: "read", chat_id: "chat-1", user_id: "u-1", seq_id: 7 },
  );
  assert.deepEqual(
    parseGatewayFrame({
      type: "delivery",
      chat_id: "chat-1",
      message_id: "m-1",
      user_id: "u-1",
      state: "delivered",
    }),
    {
      type: "delivery",
      chat_id: "chat-1",
      message_id: "m-1",
      user_id: "u-1",
      state: "delivered",
    },
  );
  assert.deepEqual(parseGatewayFrame({ type: "lagged", skipped: 13 }), {
    type: "lagged",
    skipped: 13,
  });
  assert.deepEqual(parseGatewayFrame({ type: "subscribed", chat_id: "chat-1" }), {
    type: "subscribed",
    chat_id: "chat-1",
  });
  assert.deepEqual(parseGatewayFrame({ type: "pong" }), null);
  assert.equal(parseGatewayFrame("not json"), null);
  assert.equal(parseGatewayFrame({ type: "unknown" }), null);
});

test("typing helper tracks TTL per chat and prunes expired users", () => {
  let state = {};
  state = applyTypingEvent(state, "chat-1", "u-1", 5000, 1000);
  state = applyTypingEvent(state, "chat-1", "u-2", 3000, 1000);
  state = applyTypingEvent(state, "chat-2", "u-3", 5000, 1000);
  assert.deepEqual(activeTypingUsers(state["chat-1"], 2000), ["u-1", "u-2"]);
  assert.deepEqual(activeTypingUsers(state["chat-1"], 3999), ["u-1", "u-2"]);
  assert.deepEqual(activeTypingUsers(state["chat-1"], 4000), ["u-1"]);
  assert.deepEqual(activeTypingUsers(state["chat-1"], 5999), ["u-1"]);
  assert.deepEqual(activeTypingUsers(state["chat-1"], 6000), []);
  assert.deepEqual(activeTypingUsers(state["chat-2"], 1), ["u-3"]);
  state = applyTypingEvent(state, "chat-1", "u-1", 0, 2000);
  assert.deepEqual(activeTypingUsers(state["chat-1"], 2000), ["u-2"]);
  state = applyTypingEvent(state, "chat-2", "u-3", 0, 2000);
  assert.equal(state["chat-2"], undefined, "empty chat entry is removed");
});

test("reconnect backoff is exponential, capped and jittered", () => {
  assert.ok(nextReconnectDelay(0) >= 500 && nextReconnectDelay(0) < 750);
  assert.ok(nextReconnectDelay(1) >= 1000 && nextReconnectDelay(1) < 1250);
  assert.ok(nextReconnectDelay(3) >= 4000 && nextReconnectDelay(3) < 4250);
  assert.ok(nextReconnectDelay(20) >= 30000 && nextReconnectDelay(20) < 30250);
});

// ── WebSocket multiplexer ──────────────────────────────────────────────

test("WS: auth frame, ref-counted sub/unsub and event fan-out", async () => {
  const socket = new MessagingGatewaySocket(async () => "jwt-token");
  const events = [];
  socket.addListener((event) => events.push(event));

  const releaseA = socket.subscribe("chat-a");
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.url, "wss://messaging.test/v1/ws");
  assert.equal(socket.getStatus(), "connecting");

  ws.open();
  await settle();
  assert.equal(socket.getStatus(), "open");
  assert.deepEqual(ws.sent, [{ op: "auth", token: "jwt-token" }]);

  ws.receive({ type: "authenticated", user_id: "self" });
  assert.equal(socket.getStatus(), "authenticated");
  assert.deepEqual(ws.sent.at(-1), { op: "sub", chat_id: "chat-a" });

  // Second local ref does not resend sub; first release keeps subscription.
  const releaseA2 = socket.subscribe("chat-a");
  assert.equal(ws.sent.filter((f) => f.op === "sub").length, 1);
  releaseA();
  assert.equal(ws.sent.filter((f) => f.op === "unsub").length, 0);
  releaseA2();
  assert.deepEqual(ws.sent.at(-1), { op: "unsub", chat_id: "chat-a" });

  // Events reach listeners.
  ws.receive({ type: "hint", chat_id: "chat-a", seq_id: 5, message_id: "m-5", event: "insert" });
  ws.receive({ type: "typing", chat_id: "chat-a", user_id: "peer", ttl_ms: 4000 });
  ws.receive({ type: "presence", chat_id: "chat-a", user_id: "peer", online: true });
  ws.receive({ type: "lagged", skipped: 3 });
  const types = events.map((event) => event.type);
  assert.ok(types.includes("status"));
  assert.ok(types.includes("authenticated"));
  assert.ok(types.includes("hint"));
  assert.ok(types.includes("typing"));
  assert.ok(types.includes("presence"));
  assert.ok(types.includes("lagged"));
});

test("WS: reconnect re-authenticates and resubscribes desired chats", async () => {
  const socket = new MessagingGatewaySocket(async () => "jwt-token");
  const releaseA = socket.subscribe("chat-a");
  const releaseB = socket.subscribe("chat-b");
  const first = FakeWebSocket.instances[0];
  first.open();
  await settle();
  first.receive({ type: "authenticated" });
  assert.deepEqual(
    first.sent.filter((f) => f.op === "sub").map((f) => f.chat_id).sort(),
    ["chat-a", "chat-b"],
  );

  // Drop while both chats remain desired; releases stay valid across reconnect.
  first.serverClose();
  assert.equal(socket.getStatus(), "reconnecting");
  mock.timers.tick(1000);
  assert.equal(FakeWebSocket.instances.length, 2, "scheduled reconnect dialed a new socket");
  const second = FakeWebSocket.instances[1];
  second.open();
  await settle();
  assert.deepEqual(second.sent[0], { op: "auth", token: "jwt-token" });
  second.receive({ type: "authenticated" });
  assert.deepEqual(
    second.sent.filter((f) => f.op === "sub").map((f) => f.chat_id).sort(),
    ["chat-a", "chat-b"],
  );

  // Release after reconnect still unsubscribes on the new socket.
  releaseA();
  assert.deepEqual(second.sent.at(-1), { op: "unsub", chat_id: "chat-a" });
  releaseB();
  assert.deepEqual(second.sent.at(-1), { op: "unsub", chat_id: "chat-b" });
});

test("WS: heartbeat pings and closes when pongs stop arriving", async () => {
  const socket = new MessagingGatewaySocket(async () => "jwt-token");
  socket.subscribe("chat-a");
  const ws = FakeWebSocket.instances[0];
  let wsClosed = false;
  const originalClose = ws.close.bind(ws);
  ws.close = () => {
    wsClosed = true;
    originalClose();
  };
  ws.open();
  await settle();
  ws.receive({ type: "authenticated" });

  mock.timers.tick(25_000);
  assert.equal(ws.sent.filter((f) => f.op === "ping").length, 1);

  // Pong refreshes liveness.
  ws.receive({ type: "pong" });
  mock.timers.tick(25_000);
  assert.equal(ws.sent.filter((f) => f.op === "ping").length, 2);
  assert.equal(wsClosed, false);

  // No pong for >75s: socket is closed to trigger reconnect.
  mock.timers.tick(25_000);
  assert.equal(wsClosed, false, "50s since last pong");
  mock.timers.tick(25_000);
  assert.equal(wsClosed, false, "75s since last pong is not stale yet");
  mock.timers.tick(25_000);
  assert.equal(wsClosed, true, "100s without pong closes the socket");
  assert.equal(socket.getStatus(), "reconnecting");
});

test("shared gateway socket is a lazy singleton resettable in tests", () => {
  const first = gateway.getMessagingGatewaySocket();
  assert.equal(gateway.getMessagingGatewaySocket(), first);
  __resetMessagingGatewaySocketForTests();
  assert.notEqual(gateway.getMessagingGatewaySocket(), first);
});

// ── Gateway HTTP helpers ───────────────────────────────────────────────

test("HTTP helpers call keyset/gap-fill, typing, presence and read endpoints", async () => {
  fetchHandler = (req) => {
    if (req.url.includes("/messages")) {
      return jsonResponse({
        messages: [{ id: "m-1", seq_id: 5, content: "cipher", sender_id: "u" }],
        has_more: false,
        next_before_seq: 5,
        next_after_seq: 5,
      });
    }
    if (req.url.endsWith("/typing")) return jsonResponse({ ok: true });
    if (req.url.endsWith("/presence") && req.method === "GET") {
      return jsonResponse({
        chat_id: "chat-1",
        members: [{ user_id: "u-1", online: true, last_seen: "2026-01-01T00:00:00Z" }],
      });
    }
    if (req.url.endsWith("/presence")) return jsonResponse({ ok: true });
    if (req.url.endsWith("/read")) {
      return jsonResponse({ chat_id: "chat-1", last_read_seq: 9, unread_count: 0 });
    }
    return jsonResponse({});
  };

  const page = await fetchGatewayMessages("chat-1", { afterSeq: 4, limit: 50 });
  assert.equal(page.messages.length, 1);
  assert.match(requests[0].url, /\/v1\/chats\/chat-1\/messages\?after_seq=4&limit=50$/);
  assert.equal(requests[0].method, "GET");

  await fetchGatewayMessages("chat/1", { beforeSeq: 100 });
  assert.match(requests[1].url, /\/v1\/chats\/chat%2F1\/messages\?before_seq=100$/);

  await sendGatewayTyping("chat-1", 4000);
  assert.equal(requests[2].method, "POST");
  assert.deepEqual(requests[2].body, { ttl_ms: 4000 });

  await clearGatewayTyping("chat-1");
  assert.equal(requests[3].method, "DELETE");

  await sendGatewayPresence("chat-1", true);
  assert.equal(requests[4].method, "POST");
  assert.deepEqual(requests[4].body, { online: true });

  await sendGatewayPresence("chat-1", false);
  assert.equal(requests[5].method, "DELETE");

  const members = await fetchGatewayPresence("chat-1");
  assert.equal(members.length, 1);
  assert.equal(members[0].online, true);

  const read = await markGatewayRead("chat-1", 9);
  assert.equal(read.last_read_seq, 9);
  assert.equal(requests[7].method, "POST");
  assert.deepEqual(requests[7].body, { seq_id: 9 });
});

test("HTTP helpers fail clearly when gateway URL is not configured", async () => {
  delete process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_URL;
  await assert.rejects(() => fetchGatewayPresence("chat-1"), /messaging_gateway_not_configured/);
});

// ── Stage 2 client source invariants ───────────────────────────────────

test("use-realtime: messages postgres_changes and 20s polling removed; gateway + 45-60s fallback present", () => {
  const source = readSource("hooks/echo/use-realtime.ts");

  assert.doesNotMatch(
    source,
    /postgres_changes[\s\S]{0,120}table:\s*"messages"/,
    "messages must not be subscribed through Supabase postgres_changes",
  );
  assert.doesNotMatch(source, /supabase\.channel\(["']online-users["']\)/);
  assert.doesNotMatch(source, /last_seen:\s*new Date\(/);
  assert.doesNotMatch(source, /setInterval\([\s\S]{0,4000}\},\s*20_?000\)/);

  // Legacy metadata channels retained until their own stages.
  for (const table of ["groups", "group_members", "group_key_mailbox", "profiles"]) {
    assert.match(source, new RegExp(`table:\\s*"${table}"`), `${table} legacy channel kept`);
  }
  assert.match(source, /channel\("media:avatars"\)/);

  // Gateway integration: WS socket, keyset gap-fill, lagged resync.
  assert.match(source, /getMessagingGatewaySocket/);
  assert.match(source, /fetchGatewayMessages/);
  assert.match(source, /event\.type === "hint"/);
  assert.match(source, /event\.type === "lagged"/);
  assert.match(source, /afterSeq:\s*cursor/);

  // Offline fallback polling window must be 45-60s, not 20s.
  const pollMatch = source.match(/OFFLINE_FALLBACK_POLL_MS\s*=\s*([0-9_]+)/);
  assert.ok(pollMatch, "OFFLINE_FALLBACK_POLL_MS constant present");
  const pollMs = Number(pollMatch[1].replace(/_/g, ""));
  assert.ok(pollMs >= 45_000 && pollMs <= 60_000, `fallback poll ${pollMs}ms in 45-60s`);
  assert.match(source, /visibilityState === "hidden"/);

  // E2EE and legacy decrypt/reply/notification paths are preserved.
  assert.match(source, /decryptRef\.current/);
  assert.match(source, /splitForwardedContent/);
  assert.match(source, /parseVoiceMeta/);
  assert.match(source, /parseCallLogJson/);
  assert.match(source, /attachReplyTarget/);
  assert.match(source, /onNotifyMessageRef\.current/);
  assert.match(source, /seenIdsRef/);
  assert.match(source, /background-messages/);
});

test("use-chat-list: global online-users presence removed; gateway presence/typing wired", () => {
  const source = readSource("hooks/echo/use-chat-list.ts");

  assert.doesNotMatch(source, /channel\(\s*["'`]online-users["'`]/);
  assert.doesNotMatch(source, /\.channel\([^)]*online-users/);
  assert.doesNotMatch(source, /\.update\(\s*\{\s*last_seen/);
  assert.doesNotMatch(source, /presence:\s*\{/);

  assert.match(source, /fetchGatewayPresence/);
  assert.match(source, /getMessagingGatewaySocket/);
  assert.match(source, /gatewayChatId/);
  assert.match(source, /event\.type === "presence"/);
  assert.match(source, /event\.type === "typing"/);
  assert.match(source, /typingByChat/);
  // Public return shape used by chat-sidebar/chat-area/page.
  assert.match(source, /onlineUsers:\s*stableOnlineUsers/);
  assert.match(source, /lastSeenMap:\s*stableLastSeenMap/);
});

test("env example documents messaging gateway URL and enable flag", () => {
  const envExample = readSource(".env.example");
  assert.match(envExample, /NEXT_PUBLIC_MESSAGING_GATEWAY_URL=/);
  assert.match(envExample, /NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED=/);
});

import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import {
  chatCacheOps,
  chatCacheStore,
  resetChatCacheStub,
} from "./stubs/chat-cache.mjs";

process.env.NEXT_PUBLIC_CHANNEL_SERVICE_URL = "https://channels.test";
process.env.NEXT_PUBLIC_CHANNELS_V2 = "true";

const realSetImmediate = globalThis.setImmediate;

function createEmitter() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn({ type });
    },
  };
}

const fakeWindow = createEmitter();
const fakeDocument = createEmitter();
fakeDocument.visibilityState = "visible";
globalThis.window = fakeWindow;
globalThis.document = fakeDocument;

installTestStubs({ stubChatCache: true });

const tracker = await import("../lib/channel-view-tracker.ts");
const { getChannelClient } = await import("../lib/channel-api.ts");

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

const requests = [];
let fetchHandler = null;
let requestCounter = 0;

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function batchOk(payload = {}) {
  return ({ body }) => {
    const events = body?.events ?? [];
    return jsonResponse(202, {
      results: events.map((event) => ({
        post_id: event.post_id,
        accepted: true,
        counted: true,
        ...payload,
      })),
    });
  };
}

globalThis.fetch = async (url, init = {}) => {
  requestCounter += 1;
  const body = init.body ? JSON.parse(String(init.body)) : null;
  const record = {
    id: requestCounter,
    url: String(url),
    method: init.method ?? "GET",
    body,
    keepalive: Boolean(init.keepalive),
  };
  requests.push(record);
  if (!fetchHandler) throw new Error(`unexpected fetch: ${record.url}`);
  return fetchHandler(record);
};

async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
}

function storageKey(accountKey) {
  return `${tracker.VIEW_PERSIST_PREFIX}${accountKey}`;
}

function seedViews(accountKey, ids) {
  chatCacheStore.set(storageKey(accountKey), {
    value: JSON.stringify({ v: 1, ids }),
    size: 0,
    updated_at: Date.now(),
  });
}

function storedIds(accountKey) {
  const raw = chatCacheStore.get(storageKey(accountKey))?.value;
  if (!raw) return null;
  return JSON.parse(raw).ids;
}

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  tracker.clearAll();
  resetChatCacheStub();
  requests.length = 0;
  requestCounter = 0;
  fetchHandler = null;
  fakeDocument.visibilityState = "visible";
});

afterEach(() => {
  tracker.clearAll();
  mock.timers.reset();
  resetChatCacheStub();
});

test("view claim is deduplicated per account and queues a single item", async () => {
  fetchHandler = batchOk();

  assert.equal(
    tracker.enqueueView("post-1", { accountKey: USER_A, userId: USER_A }),
    true,
  );
  assert.equal(
    tracker.enqueueView("post-1", { accountKey: USER_A, userId: USER_A }),
    false,
  );
  assert.equal(tracker.hasClaimed(USER_A, "post-1"), true);

  mock.timers.tick(tracker.VIEW_QUEUE_DEBOUNCE_MS);
  await settle();

  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.endsWith("/v1/events/batch"));
  assert.equal(requests[0].keepalive, true);
  assert.deepEqual(requests[0].body, {
    events: [{ post_id: "post-1", type: "view" }],
  });
});

test("claim and release roll back so a failed post can be claimed again", () => {
  assert.equal(tracker.claim(USER_A, "post-2"), true);
  assert.equal(tracker.claim(USER_A, "post-2"), false);
  tracker.release(USER_A, "post-2");
  assert.equal(tracker.hasClaimed(USER_A, "post-2"), false);
  assert.equal(tracker.claim(USER_A, "post-2"), true);
});

test("accounts are isolated and anonymous views are never persisted", async () => {
  seedViews("anon", ["anon-persisted-early"]);
  await tracker.ensureHydrated("anon");
  assert.equal(tracker.hasClaimed("anon", "anon-persisted-early"), false);
  chatCacheStore.delete(storageKey("anon"));

  fetchHandler = batchOk();
  tracker.enqueueView("shared-post", { accountKey: USER_A, userId: USER_A });
  assert.equal(tracker.hasClaimed(USER_B, "shared-post"), false);
  tracker.enqueueView("shared-post", { accountKey: USER_B, userId: USER_B });
  tracker.enqueueView("shared-post", { accountKey: "anon" });

  assert.equal(tracker.hasClaimed(USER_A, "shared-post"), true);
  assert.equal(tracker.hasClaimed(USER_B, "shared-post"), true);
  assert.equal(tracker.hasClaimed("anon", "shared-post"), true);

  mock.timers.tick(tracker.VIEW_QUEUE_DEBOUNCE_MS);
  await settle();
  assert.equal(requests.length, 3, "one batch per account queue");

  mock.timers.tick(tracker.VIEW_PERSIST_DEBOUNCE_MS);
  await settle();

  assert.deepEqual(storedIds(USER_A), ["shared-post"]);
  assert.deepEqual(storedIds(USER_B), ["shared-post"]);
  assert.equal(chatCacheStore.has(storageKey("anon")), false);
  assert.equal(
    chatCacheOps.sets.filter((key) => key === storageKey("anon")).length,
    0,
  );
});

test("hydration merges persisted ids with live claims and keeps LRU 2000", async () => {
  const seeded = Array.from({ length: 1999 }, (_, index) => `old-${index}`);
  seedViews(USER_A, seeded);

  const hydration = tracker.ensureHydrated(USER_A);
  // Claim during hydration: merge must keep both persisted and live ids.
  tracker.claim(USER_B, "before-hydrate");
  seedViews(USER_B, ["persisted-1", "persisted-2"]);
  const hydrationB = tracker.ensureHydrated(USER_B);
  await Promise.all([hydration, hydrationB]);

  assert.equal(tracker.hasClaimed(USER_A, "old-0"), true);
  assert.equal(tracker.hasClaimed(USER_B, "persisted-1"), true);
  assert.equal(tracker.hasClaimed(USER_B, "before-hydrate"), true);

  for (let i = 0; i < 5; i++) {
    const id = `new-${i}`;
    assert.equal(tracker.claim(USER_A, id), true);
    tracker.markPersisted(USER_A, id);
  }
  assert.equal(tracker.hasClaimed(USER_A, "old-0"), false);
  assert.equal(tracker.hasClaimed(USER_A, "old-3"), false);
  assert.equal(tracker.hasClaimed(USER_A, "old-4"), true);

  tracker.flushViews();
  await settle();
  const ids = storedIds(USER_A);
  assert.equal(ids.length, tracker.MAX_PERSISTED_VIEWS);
  assert.equal(ids[0], "old-4");
  assert.equal(ids[ids.length - 1], "new-4");
});

test("successful flush persists ids; failed flush releases claims", async () => {
  fetchHandler = batchOk();
  tracker.enqueueView("post-ok", { accountKey: USER_A, userId: USER_A });
  mock.timers.tick(tracker.VIEW_QUEUE_DEBOUNCE_MS);
  await settle();

  assert.equal(chatCacheStore.has(storageKey(USER_A)), false);
  mock.timers.tick(tracker.VIEW_PERSIST_DEBOUNCE_MS);
  await settle();
  assert.deepEqual(storedIds(USER_A), ["post-ok"]);
  assert.equal(tracker.hasClaimed(USER_A, "post-ok"), true);

  fetchHandler = () =>
    jsonResponse(500, { error: { code: "internal", message: "boom" } });
  tracker.enqueueView("post-fail", { accountKey: USER_A, userId: USER_A });
  mock.timers.tick(tracker.VIEW_QUEUE_MIN_INTERVAL_MS);
  await settle();

  assert.equal(tracker.hasClaimed(USER_A, "post-fail"), false);
  assert.deepEqual(storedIds(USER_A), ["post-ok"]);

  fetchHandler = batchOk();
  assert.equal(
    tracker.enqueueView("post-fail", { accountKey: USER_A, userId: USER_A }),
    true,
  );
});

test("queue debounces 400ms and respects the 5s minimum flush interval", async () => {
  fetchHandler = batchOk();
  tracker.enqueueView("p1", { accountKey: USER_A, userId: USER_A });

  mock.timers.tick(tracker.VIEW_QUEUE_DEBOUNCE_MS - 1);
  await settle();
  assert.equal(requests.length, 0);

  mock.timers.tick(1);
  await settle();
  assert.equal(requests.length, 1);

  tracker.enqueueView("p2", { accountKey: USER_A, userId: USER_A });
  mock.timers.tick(tracker.VIEW_QUEUE_MIN_INTERVAL_MS - 1);
  await settle();
  assert.equal(requests.length, 1);

  mock.timers.tick(1);
  await settle();
  assert.equal(requests.length, 2);
});

test("20 queued views flush immediately without waiting for debounce", async () => {
  fetchHandler = batchOk();
  for (let i = 0; i < tracker.VIEW_QUEUE_MAX; i++) {
    tracker.enqueueView(`bulk-${i}`, { accountKey: USER_A, userId: USER_A });
  }
  await settle();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.events.length, tracker.VIEW_QUEUE_MAX);

  mock.timers.tick(tracker.VIEW_QUEUE_MIN_INTERVAL_MS);
  await settle();
  assert.equal(requests.length, 1, "no duplicate flush after immediate send");
});

test("pagehide flushes queued views with keepalive and pending persistence", async () => {
  fetchHandler = batchOk();
  tracker.enqueueView("pagehide-view", { accountKey: USER_A, userId: USER_A });
  await settle();
  assert.equal(requests.length, 0);

  fakeWindow.dispatch("pagehide");
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].keepalive, true);

  tracker.markPersisted(USER_A, "pagehide-persist");
  assert.equal(chatCacheStore.has(storageKey(USER_A)), false);
  fakeWindow.dispatch("pagehide");
  await settle();
  assert.equal(storedIds(USER_A).includes("pagehide-persist"), true);
});

test("hidden visibilitychange flushes queued views too", async () => {
  fetchHandler = batchOk();
  tracker.enqueueView("hidden-view", { accountKey: USER_A, userId: USER_A });
  await settle();
  assert.equal(requests.length, 0);

  fakeDocument.visibilityState = "hidden";
  fakeDocument.dispatch("visibilitychange");
  await settle();
  assert.equal(requests.length, 1);
});

test("postEventsBatch falls back to per-event requests on 404 and reports ok/failed", async () => {
  fetchHandler = ({ url }) => {
    if (url.endsWith("/v1/events/batch")) {
      return jsonResponse(404, { error: { code: "not_found", message: "no route" } });
    }
    if (url.endsWith("/v1/posts/post-ok/events")) {
      return jsonResponse(202, { accepted: true, counted: true });
    }
    if (url.endsWith("/v1/posts/post-fail/events")) {
      return jsonResponse(500, { error: { code: "internal", message: "boom" } });
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const client = getChannelClient();
  assert.ok(client);

  const items = [
    { postId: "post-ok", event: { type: "view" } },
    { postId: "post-fail", event: { type: "view" } },
  ];
  const result = await client.postEventsBatch(items, { keepalive: true, auth: true });

  assert.deepEqual(result.ok.map((item) => item.postId), ["post-ok"]);
  assert.deepEqual(result.failed.map((item) => item.postId), ["post-fail"]);
  assert.equal(
    requests.filter((request) => request.url.endsWith("/v1/events/batch")).length,
    1,
  );
  assert.equal(
    requests.filter((request) => request.url.includes("/v1/posts/")).length,
    2,
  );

  // The client remembers the 404 and skips the batch endpoint next time.
  requests.length = 0;
  const second = await client.postEventsBatch(
    [{ postId: "post-ok", event: { type: "view" } }],
    { auth: true },
  );
  assert.equal(second.ok.length, 1);
  assert.equal(second.failed.length, 0);
  assert.equal(
    requests.some((request) => request.url.endsWith("/v1/events/batch")),
    false,
  );
  assert.equal(
    requests.filter((request) => request.url.includes("/v1/posts/")).length,
    1,
  );
});

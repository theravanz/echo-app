import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installTestStubs } from "./helpers/test-hooks.mjs";
import {
  chatCacheFailKeys,
  chatCacheOps,
  chatCacheStore,
  resetChatCacheStub,
} from "./stubs/chat-cache.mjs";
import {
  outboxBlobStore,
  outboxOps,
  resetOutboxStub,
} from "./stubs/outbox-media.mjs";
import { resetVoiceStub, voiceStub } from "./stubs/voice.mjs";
import { filesStub, resetFilesStub } from "./stubs/files.mjs";
import { resetSupabaseStub, supabaseState } from "./stubs/supabase.mjs";
import { resetToasts, toasts } from "./stubs/sonner.mjs";
import { tauriState, resetTauriStub } from "./stubs/tauri-core.mjs";
import { __render, __result, __unmount, __wait } from "./stubs/react.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const readSource = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

installTestStubs({
  fakeReact: true,
  stubChatCache: true,
  stubs: {
    "@/lib/outbox-media": "outbox-media.mjs",
    "@/lib/voice": "voice.mjs",
    "@/lib/files": "files.mjs",
    sonner: "sonner.mjs",
  },
});

const {
  QUEUE_BACKOFF_BASE_MS,
  QUEUE_BACKOFF_MAX_EXP,
  findExistingRowId,
  isTempId,
  parseLegacyQueue,
  parseQueueItem,
  queueBackoffDelayMs,
  queueCacheKey,
  queueItemKey,
  queueItemPrefix,
  sendQueuedMessage,
  useNetworkQueue,
} = await import("../hooks/echo/use-network-queue.ts");
const { groupFileRemotePath, groupVoiceRemotePath } = await import("../lib/group-upload.ts");
const { makeGroupMediaMeta } = await import("../lib/group-media.ts");

function resetAll() {
  __unmount();
  resetChatCacheStub();
  resetOutboxStub();
  resetVoiceStub();
  resetFilesStub();
  resetSupabaseStub();
  resetToasts();
  resetTauriStub();
}

function seedCache(key, value) {
  chatCacheStore.set(key, {
    value,
    size: typeof value === "string" ? value.length : 0,
    updated_at: Date.now(),
  });
}

function makeItem(overrides = {}) {
  const id = overrides.id ?? "local_a";
  const created = overrides.created_at ?? "2026-01-01T00:00:01.000Z";
  return {
    id,
    sender_id: "user-1",
    receiver_id: "peer-1",
    chat_id: "chat-1",
    type: "text",
    content: `cipher-${id}`,
    status: "pending",
    created_at: created,
    _pending: true,
    _pendingContent: `plain-${id}`,
    attempts: 1,
    next_attempt_at: Date.now() + 60_000,
    ...overrides,
  };
}

async function withEnv(key, value, fn) {
  const prev = process.env[key];
  process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

// ── Чистые функции очереди ────────────────────────────────────────────

test("queue keys: per-item запись отдельным ключом, legacy-ключ только для миграции", () => {
  assert.equal(queueCacheKey("u1"), "echo_queue_u1");
  assert.equal(queueItemPrefix("u1"), "echo_queue_u1:item:");
  assert.equal(queueItemKey("u1", "local_1"), "echo_queue_u1:item:local_1");
  assert.equal(queueItemKey("u1", "a/b c"), "echo_queue_u1:item:a%2Fb%20c");
  assert.ok(queueItemKey("u1", "x").startsWith(queueItemPrefix("u1")));
  assert.equal(isTempId("local_123"), true);
  assert.equal(isTempId("srv-1"), false);
});

test("parseLegacyQueue/parseQueueItem отбрасывают битые записи", () => {
  assert.deepEqual(parseLegacyQueue(null), []);
  assert.deepEqual(parseLegacyQueue("{not json"), []);
  const a = makeItem({ id: "local_a" });
  const b = makeItem({ id: "local_b" });
  assert.deepEqual(
    parseLegacyQueue(JSON.stringify({ v: 1, items: [a, { id: 123 }, b, null] })),
    [a, b],
  );
  assert.deepEqual(parseQueueItem(JSON.stringify(a)), a);
  assert.equal(parseQueueItem(null), null);
  assert.equal(parseQueueItem("nope"), null);
  assert.equal(parseQueueItem(JSON.stringify({ id: "local_a" })), null);
});

test("parseQueueItem сохраняет asDocument в media и content офлайн-очереди", () => {
  const content = JSON.stringify({
    path: "sender/file-1.enc",
    nonce: "nonce-1",
    mime: "image/jpeg",
    name: "photo.jpg",
    size: 1234,
    to: "peer-1",
    kind: "file",
    mediaKind: "image",
    asDocument: true,
  });
  const item = makeItem({
    type: "file",
    content,
    media: {
      kind: "file",
      outboxPath: "outbox/local_a.enc",
      remotePath: "sender/file-1.enc",
      nonce: "nonce-1",
      mime: "image/jpeg",
      name: "photo.jpg",
      size: 1234,
      mediaKind: "image",
      asDocument: true,
    },
  });
  const parsed = parseQueueItem(JSON.stringify(item));
  assert.ok(parsed);
  assert.equal(parsed.media.asDocument, true);
  assert.equal(parsed.content, content);
});

test("queueBackoffDelayMs: экспонента, предельная степень и equal jitter в границах", () => {
  assert.equal(QUEUE_BACKOFF_BASE_MS, 1_000);
  assert.equal(QUEUE_BACKOFF_MAX_EXP, 8);

  assert.equal(queueBackoffDelayMs(1, () => 0), 500);
  assert.equal(queueBackoffDelayMs(1, () => 1), 1_000);
  assert.equal(queueBackoffDelayMs(1, () => 0.5), 750);
  assert.equal(queueBackoffDelayMs(2, () => 0), 1_000);
  assert.equal(queueBackoffDelayMs(2, () => 1), 2_000);
  assert.equal(queueBackoffDelayMs(3, () => 0), 2_000);
  assert.equal(queueBackoffDelayMs(3, () => 1), 4_000);
  // 1000 * 2^8 = 256s ceiling; степень выше не растёт.
  assert.equal(queueBackoffDelayMs(9, () => 0), 128_000);
  assert.equal(queueBackoffDelayMs(9, () => 1), 256_000);
  assert.equal(queueBackoffDelayMs(50, () => 1), 256_000);
  assert.equal(queueBackoffDelayMs(0, () => 1), 1_000);
  assert.equal(queueBackoffDelayMs(Number.NaN, () => 0), 500);
  // random вне [0,1] и нечисловой — зажимается.
  assert.equal(queueBackoffDelayMs(2, () => 2), 2_000);
  assert.equal(queueBackoffDelayMs(2, () => -1), 1_000);
  assert.equal(queueBackoffDelayMs(2, () => NaN), 1_000);

  for (let i = 0; i < 50; i++) {
    const d = queueBackoffDelayMs(4);
    assert.ok(d >= 4_000 && d <= 8_000, `attempts=4 delay ${d}`);
    assert.ok(Number.isInteger(d));
  }
});

test("групповые пути медиа и мета v3/enc=group", () => {
  const voicePath = groupVoiceRemotePath("user-1", "group-1");
  assert.match(voicePath, /^user-1\/g_group-1\/v_\d+-[a-z0-9]+\.enc$/);
  const filePath = groupFileRemotePath("user-1", "group-1");
  assert.match(filePath, /^user-1\/g_group-1\/f_\d+-[a-z0-9]+\.enc$/);

  const meta = makeGroupMediaMeta(
    { remotePath: voicePath, nonce: "bm9uY2U=", mime: "audio/webm", duration: 12 },
    "group-1",
  );
  assert.equal(meta.v, 3);
  assert.equal(meta.enc, "group");
  assert.equal(meta.to, "group-1");
  assert.equal(meta.path, voicePath);
  assert.equal(meta.nonce, "bm9uY2U=");
  assert.equal(meta.duration, 12);
});

// ── Гидратация и миграция legacy-блоба ───────────────────────────────

test("гидратация: per-item записи + миграция legacy-блоба с удалением только после успешной записи", async () => {
  resetAll();
  const uid = "user-1";
  const legacyOnly = makeItem({
    id: "local_legacy",
    content: "legacy-only",
    created_at: "2026-01-01T00:00:01.000Z",
  });
  const legacyDupOld = makeItem({
    id: "local_dup",
    content: "legacy-old",
    created_at: "2026-01-01T00:00:02.000Z",
  });
  const perItemNew = makeItem({
    id: "local_dup",
    content: "per-item-new",
    created_at: "2026-01-01T00:00:02.000Z",
  });
  const perItemOnly = makeItem({
    id: "local_stored",
    content: "per-item-only",
    created_at: "2026-01-01T00:00:03.000Z",
  });

  seedCache(queueCacheKey(uid), JSON.stringify({ v: 1, items: [legacyOnly, legacyDupOld] }));
  seedCache(queueItemKey(uid, perItemNew.id), JSON.stringify(perItemNew));
  seedCache(queueItemKey(uid, perItemOnly.id), JSON.stringify(perItemOnly));
  seedCache(queueItemKey(uid, "bad"), "{broken");
  seedCache(queueItemKey("user-2", "other"), JSON.stringify(makeItem({ id: "other" })));

  __render(() => useNetworkQueue(uid), { fresh: true });
  const state = await __wait((r) => r?.ready === true);

  assert.deepEqual(
    state.pendingQueue.map((m) => m.id),
    ["local_legacy", "local_dup", "local_stored"],
  );
  assert.equal(state.pendingQueue[0].content, "legacy-only");
  // Per-item запись свежее legacy-блоба.
  assert.equal(state.pendingQueue[1].content, "per-item-new");
  assert.equal(state.pendingQueue[2].content, "per-item-only");

  // Каждый элемент очереди теперь лежит отдельной записью.
  for (const item of state.pendingQueue) {
    const raw = chatCacheStore.get(queueItemKey(uid, item.id))?.value;
    assert.equal(JSON.parse(raw).id, item.id);
  }
  // Legacy-блоб удалён после успешной записи всех элементов.
  assert.equal(chatCacheStore.has(queueCacheKey(uid)), false);
  assert.ok(chatCacheOps.deletedKeys.includes(queueCacheKey(uid)));
  // Legacy-ключ никогда не перезаписывался новым блобом.
  assert.equal(chatCacheOps.sets.includes(queueCacheKey(uid)), false);
  // Чужие ключи не тронуты.
  assert.equal(chatCacheStore.has(queueItemKey("user-2", "other")), true);

  __unmount();
});

test("гидратация: при сбое per-item записи legacy-блоб сохраняется до следующего запуска", async () => {
  resetAll();
  const uid = "user-1";
  const legacyOnly = makeItem({ id: "local_legacy", content: "legacy-only" });
  seedCache(queueCacheKey(uid), JSON.stringify({ v: 1, items: [legacyOnly] }));
  chatCacheFailKeys.add(queueItemKey(uid, legacyOnly.id));

  __render(() => useNetworkQueue(uid), { fresh: true });
  const state = await __wait((r) => r?.ready === true);

  assert.equal(state.pendingQueue.length, 1);
  assert.equal(state.pendingQueue[0].content, "legacy-only");
  assert.equal(chatCacheStore.has(queueItemKey(uid, legacyOnly.id)), false);
  assert.equal(chatCacheStore.has(queueCacheKey(uid)), true);
  assert.equal(chatCacheOps.deletedKeys.includes(queueCacheKey(uid)), false);

  __unmount();
});

// ── Персист/дедуп/удаление через хук ─────────────────────────────────

test("useNetworkQueue: addToQueue пишет только запись элемента, дедуп по id сохраняет cid, remove чистит ключ и outbox", async () => {
  resetAll();
  const uid = "user-1";
  __render(() => useNetworkQueue(uid), { fresh: true });
  await __wait((r) => r?.ready === true);

  const item = makeItem({
    id: "local_new",
    attempts: 0,
    client_message_id: undefined,
    media: {
      kind: "voice",
      outboxPath: "outbox/local_new.enc",
      remotePath: "user-1/g_group-1/v_1-abc.enc",
      nonce: "nonce",
      mime: "audio/webm",
      duration: 3,
    },
  });
  let state = __result();
  state.addToQueue(item);
  state = await __wait((r) => r?.pendingQueue.length === 1);

  // client_message_id сгенерирован один раз до отправки и сохранён.
  const cid = state.pendingQueue[0].client_message_id;
  assert.ok(typeof cid === "string" && cid.length > 0);
  const storedKey = queueItemKey(uid, item.id);
  const stored = JSON.parse(chatCacheStore.get(storedKey)?.value);
  assert.equal(stored.client_message_id, cid);
  assert.equal(stored.attempts, 0);
  assert.equal(stored.media.outboxPath, item.media.outboxPath);
  assert.equal(chatCacheStore.has(queueCacheKey(uid)), false);
  assert.deepEqual(chatCacheOps.sets, [storedKey]);

  // Повторный add с тем же id не создаёт дубль и не меняет cid.
  state.addToQueue({ ...item, content: "updated-content" });
  state = await __wait(
    (r) => r?.pendingQueue.length === 1 && r.pendingQueue[0].content === "updated-content",
  );
  assert.equal(state.pendingQueue[0].client_message_id, cid);
  assert.equal(JSON.parse(chatCacheStore.get(storedKey)?.value).client_message_id, cid);

  outboxBlobStore.set(item.media.outboxPath, Uint8Array.from([1, 2, 3]));
  await __result().removeFromQueue(item.id);
  state = await __wait((r) => r?.pendingQueue.length === 0);
  assert.equal(chatCacheStore.has(storedKey), false);
  assert.ok(chatCacheOps.deletedKeys.includes(storedKey));
  assert.equal(outboxBlobStore.has(item.media.outboxPath), false);
  assert.ok(outboxOps.deletes.includes(item.media.outboxPath));
  assert.equal(state.pendingQueue.length, 0);

  __unmount();
});

test("useNetworkQueue: retryable ошибка сохраняет attempts/next_attempt_at, permanent — дропает с тостом", async () => {
  resetAll();
  const uid = "user-1";
  let rpcMode = "retry";
  supabaseState.fromHandler = async () => ({ data: [], error: null });
  supabaseState.rpcHandler = async (name) => {
    if (name !== "send_message") throw new Error(`unexpected rpc ${name}`);
    if (rpcMode === "retry") {
      return { data: null, error: { status: 503, message: "temporarily unavailable" } };
    }
    return { data: null, error: { status: 400, message: "bad request" } };
  };

  __render(() => useNetworkQueue(uid), { fresh: true });
  await __wait((r) => r?.ready === true);

  const item = makeItem({
    id: "local_retry",
    client_message_id: "cid-retry",
    next_attempt_at: 0,
    attempts: 0,
    _pendingContent: "hello",
  });
  const before = Date.now();
  const state = __result();
  state.addToQueue(item);
  const results = await state.processPendingQueue();
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].dropped, undefined);

  let current = await __wait((r) => r?.pendingQueue[0]?.attempts === 1);
  const pending = current.pendingQueue[0];
  assert.equal(pending.attempts, 1);
  assert.ok(pending.next_attempt_at >= before + 500);
  assert.ok(pending.next_attempt_at <= Date.now() + 1_000);
  const stored = JSON.parse(chatCacheStore.get(queueItemKey(uid, item.id))?.value);
  assert.equal(stored.attempts, 1);
  assert.equal(stored.next_attempt_at, pending.next_attempt_at);
  assert.equal(supabaseState.functionCalls.length, 0);

  // Следующая попытка: сервер явно отклонил (400) → permanent drop.
  rpcMode = "drop";
  current.updateLocalMessageStatus(item.id, { next_attempt_at: 0 });
  const dropped = await current.processPendingQueue();
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].ok, false);
  assert.equal(dropped[0].dropped, true);
  assert.match(dropped[0].reason, /bad request/);
  await __wait((r) => r?.pendingQueue.length === 0);
  assert.equal(chatCacheStore.has(queueItemKey(uid, item.id)), false);
  assert.ok(toasts.errors.some((t) => /отклонено/.test(t.message)));
  assert.equal(supabaseState.functionCalls.length, 0);

  __unmount();
});

// ── Отправка одного элемента очереди ─────────────────────────────────

test("findExistingRowId: дедуп строго по sender_id + client_message_id, без content-fallback", async () => {
  resetAll();
  supabaseState.fromHandler = async () => ({ data: [{ id: "server-existing" }], error: null });
  const msg = makeItem({ client_message_id: "cid-1" });
  assert.equal(await findExistingRowId(msg), "server-existing");

  const ops = supabaseState.fromCalls.at(-1);
  assert.equal(ops.table, "messages");
  assert.deepEqual(ops.eq, [
    ["sender_id", "user-1"],
    ["client_message_id", "cid-1"],
  ]);
  assert.equal(ops.limit, 1);
  assert.ok(ops.select.some((s) => s.includes("id")));
  assert.ok(!ops.eq.some(([col]) => col === "content"));

  // Без client_message_id запрос не выполняется.
  const before = supabaseState.fromCalls.length;
  assert.equal(await findExistingRowId(makeItem({ client_message_id: undefined })), null);
  assert.equal(supabaseState.fromCalls.length, before);

  // Старый сервер без колонки/индекса → считаем, что строки нет.
  supabaseState.fromHandler = async () => ({
    data: null,
    error: { code: "42703", message: "column client_message_id does not exist" },
  });
  assert.equal(await findExistingRowId(makeItem({ client_message_id: "cid-1" })), null);

  // Прочие ошибки не проглатываются.
  supabaseState.fromHandler = async () => ({
    data: null,
    error: { code: "57014", message: "statement timeout" },
  });
  await assert.rejects(
    () => findExistingRowId(makeItem({ client_message_id: "cid-1" })),
    (err) => err?.code === "57014" && /statement timeout/.test(err?.message),
  );
});

test("sendQueuedMessage: текст уходит через send_message с client_message_id, без push-вызова", async () => {
  resetAll();
  supabaseState.fromHandler = async () => ({ data: [], error: null });
  supabaseState.rpcHandler = async (name, args) => {
    assert.equal(name, "send_message");
    assert.equal(args.p_chat_id, "chat-1");
    assert.equal(args.p_client_message_id, "cid-text");
    assert.equal(args.p_type, "text");
    assert.equal(args.p_content, "cipher-text");
    return { data: { id: "srv-text" }, error: null };
  };

  const msg = makeItem({
    id: "local_text",
    content: "cipher-text",
    client_message_id: "cid-text",
  });
  const id = await sendQueuedMessage(msg, () => false, "cid-text");
  assert.equal(id, "srv-text");
  assert.equal(voiceStub.uploads.length, 0);
  assert.equal(filesStub.uploads.length, 0);
  assert.equal(outboxOps.reads.length, 0);
  assert.equal(supabaseState.functionCalls.length, 0);
});

test("sendQueuedMessage: legacy INSERT содержит client_message_id и не использует content-дедуп", async () => {
  resetAll();
  await withEnv("NEXT_PUBLIC_MESSAGING_V2_SEND", "false", async () => {
    const inserts = [];
    supabaseState.fromHandler = async (_table, ops) => {
      if (ops.insert) {
        inserts.push(ops.insert);
        return { data: { id: "legacy-srv" }, error: null };
      }
      return { data: [], error: null };
    };
    const prevError = console.error;
    console.error = () => {};
    try {
      const msg = makeItem({
        id: "local_legacy_send",
        content: "cipher-legacy",
        nonce: "nonce-1",
        client_message_id: "cid-legacy",
      });
      const id = await sendQueuedMessage(msg, () => false, "cid-legacy");
      assert.equal(id, "legacy-srv");
    } finally {
      console.error = prevError;
    }
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].client_message_id, "cid-legacy");
    assert.equal(inserts[0].nonce, "nonce-1");
    assert.equal(inserts[0].content, "cipher-legacy");
    // Первым был именно дедуп-запрос по client_message_id.
    const dedupOps = supabaseState.fromCalls.find((o) => !o.insert);
    assert.deepEqual(dedupOps.eq, [
      ["sender_id", "user-1"],
      ["client_message_id", "cid-legacy"],
    ]);
  });
});

test("sendQueuedMessage: найденный по cid дубль возвращается ДО загрузки медиа в Storage", async () => {
  resetAll();
  supabaseState.fromHandler = async () => ({ data: [{ id: "server-existing" }], error: null });
  supabaseState.rpcHandler = async () => {
    throw new Error("rpc must not be called for duplicate");
  };
  const outboxPath = "outbox/local_dup_media.enc";
  outboxBlobStore.set(outboxPath, Uint8Array.from([1, 2, 3]));
  const msg = makeItem({
    id: "local_dup_media",
    type: "voice",
    client_message_id: "cid-dup",
    media: {
      kind: "voice",
      outboxPath,
      remotePath: "user-1/g_group-1/v_1-abc.enc",
      nonce: "nonce",
      mime: "audio/webm",
      duration: 5,
    },
  });
  const id = await sendQueuedMessage(msg, () => false, "cid-dup");
  assert.equal(id, "server-existing");
  assert.equal(voiceStub.uploads.length, 0);
  assert.equal(filesStub.uploads.length, 0);
  assert.equal(outboxOps.reads.length, 0);
  assert.equal(supabaseState.rpcCalls.length, 0);
});

test("sendQueuedMessage: групповой ГС/файл загружаются из outbox в нужный бакет по remotePath", async () => {
  resetAll();
  supabaseState.fromHandler = async () => ({ data: [], error: null });
  supabaseState.rpcHandler = async (name, args) => {
    assert.equal(name, "send_message");
    return { data: { id: args.p_type === "voice" ? "srv-gvoice" : "srv-gfile" }, error: null };
  };

  const voiceBytes = Uint8Array.from([9, 8, 7]);
  const voiceOutbox = "outbox/local_gv.enc";
  outboxBlobStore.set(voiceOutbox, voiceBytes);
  const groupMeta = makeGroupMediaMeta(
    {
      remotePath: "user-1/g_group-1/v_123-abc.enc",
      nonce: "bm9uY2U=",
      mime: "audio/webm",
      duration: 7,
    },
    "group-1",
  );
  const voiceMsg = makeItem({
    id: "local_gv",
    receiver_id: "group-1",
    chat_id: "group-1",
    type: "voice",
    content: JSON.stringify(groupMeta),
    client_message_id: "cid-gv",
    media: {
      kind: "voice",
      outboxPath: voiceOutbox,
      remotePath: groupMeta.path,
      nonce: groupMeta.nonce,
      mime: groupMeta.mime,
      duration: groupMeta.duration,
    },
  });
  assert.equal(
    await sendQueuedMessage(voiceMsg, () => false, "cid-gv"),
    "srv-gvoice",
  );
  assert.equal(voiceStub.uploads.length, 1);
  assert.equal(voiceStub.uploads[0].remotePath, "user-1/g_group-1/v_123-abc.enc");
  assert.deepEqual([...voiceStub.uploads[0].cipher], [...voiceBytes]);
  assert.equal(filesStub.uploads.length, 0);
  const voiceRpc = supabaseState.rpcCalls.at(-1);
  assert.equal(voiceRpc.args.p_type, "voice");
  assert.equal(voiceRpc.args.p_chat_id, "group-1");
  assert.equal(voiceRpc.args.p_content, JSON.stringify(groupMeta));

  const fileBytes = Uint8Array.from([4, 5, 6]);
  const fileOutbox = "outbox/local_gf.enc";
  outboxBlobStore.set(fileOutbox, fileBytes);
  const groupFileMeta = makeGroupMediaMeta(
    {
      remotePath: "user-1/g_group-1/f_456-def.enc",
      nonce: "bm9uY2Uy",
      mime: "application/pdf",
      name: "doc.pdf",
      size: 3,
    },
    "group-1",
  );
  const fileMsg = makeItem({
    id: "local_gf",
    receiver_id: "group-1",
    chat_id: "group-1",
    type: "file",
    content: JSON.stringify(groupFileMeta),
    client_message_id: "cid-gf",
    media: {
      kind: "file",
      outboxPath: fileOutbox,
      remotePath: groupFileMeta.path,
      nonce: groupFileMeta.nonce,
      mime: groupFileMeta.mime,
      name: "doc.pdf",
      size: 3,
    },
  });
  assert.equal(
    await sendQueuedMessage(fileMsg, () => false, "cid-gf"),
    "srv-gfile",
  );
  assert.equal(filesStub.uploads.length, 1);
  assert.equal(filesStub.uploads[0].remotePath, "user-1/g_group-1/f_456-def.enc");
  assert.deepEqual([...filesStub.uploads[0].cipher], [...fileBytes]);
  assert.equal(voiceStub.uploads.length, 1);
  const fileRpc = supabaseState.rpcCalls.at(-1);
  assert.equal(fileRpc.args.p_type, "file");
});

test("sendQueuedMessage: отсутствующий outbox-шифротекст — permanent ошибка без отправки", async () => {
  resetAll();
  supabaseState.fromHandler = async () => ({ data: [], error: null });
  supabaseState.rpcHandler = async () => {
    throw new Error("rpc must not be called without media");
  };
  const msg = makeItem({
    id: "local_missing",
    type: "voice",
    client_message_id: "cid-missing",
    media: {
      kind: "voice",
      outboxPath: "outbox/missing.enc",
      remotePath: "user-1/g_group-1/v_x.enc",
      nonce: "n",
      mime: "audio/webm",
      duration: 1,
    },
  });
  await assert.rejects(
    () => sendQueuedMessage(msg, () => false, "cid-missing"),
    /шифротекст outbox не найден/,
  );
  assert.equal(voiceStub.uploads.length, 0);
  assert.equal(supabaseState.rpcCalls.length, 0);
});

// ── chat-cache: подтверждённая запись/удаление ────────────────────────

test("chat-cache: cacheSetBounded/cacheDeleteBounded возвращают true только при подтверждённом IPC", async () => {
  resetAll();
  const store = new Map();
  const calls = [];
  const prevWindow = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: {} };
  tauriState.invokeHandler = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "save_auth_progress") {
      store.set(args.key, args.value);
      return null;
    }
    if (cmd === "delete_auth_progress") {
      store.delete(args.key);
      return null;
    }
    if (cmd === "get_auth_progress") return store.get(args.key) ?? null;
    throw new Error(`unexpected tauri cmd ${cmd}`);
  };
  try {
    const cache = await import("../hooks/echo/chat-cache.ts");
    assert.equal(await cache.cacheSetBounded("k1", "v1"), true);
    assert.equal(store.get("k1"), "v1");
    assert.equal(await cache.cacheDeleteBounded("k1"), true);
    assert.equal(store.has("k1"), false);
    assert.equal(
      calls.filter((c) => c.cmd === "delete_auth_progress").length,
      1,
    );

    // Ошибка IPC записи → false (очередь не удалит legacy-блоб).
    tauriState.invokeHandler = async (cmd) => {
      if (cmd === "save_auth_progress") throw new Error("disk full");
      if (cmd === "delete_auth_progress") throw new Error("disk full");
      return null;
    };
    const prevWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(await cache.cacheSetBounded("k2", "v2"), false);
      assert.equal(await cache.cacheDeleteBounded("k1"), false);
    } finally {
      console.warn = prevWarn;
    }
  } finally {
    globalThis.window = prevWindow;
  }
});

// ── Статические инварианты клиента ────────────────────────────────────

test("клиент больше не вызывает Edge Function send-message-push / notifyReceiver", () => {
  const messagesSource = readSource("hooks/echo/use-messages.ts");
  const queueSource = readSource("hooks/echo/use-network-queue.ts");

  assert.doesNotMatch(messagesSource, /functions\s*\.\s*invoke\s*\(/);
  assert.doesNotMatch(messagesSource, /invoke\s*\(\s*["'`]send-message-push/);
  assert.doesNotMatch(queueSource, /notifyReceiver/);
  assert.doesNotMatch(queueSource, /functions\s*\.\s*invoke\s*\(/);
  assert.doesNotMatch(queueSource, /invoke\s*\(\s*["'`]send-message-push/);
  // Дедуп очереди — только по client_message_id, не по content.
  assert.doesNotMatch(queueSource, /\.eq\(\s*["']content["']/);
  // Никакой записи legacy JSON-блоба очереди новым кодом (только чтение для миграции).
  assert.doesNotMatch(queueSource, /cacheSetBounded\(\s*queueCacheKey\(/);
  assert.match(queueSource, /cacheSetBounded\(\s*queueItemKey\(/);
  assert.match(queueSource, /cacheDeleteBounded\(\s*queueItemKey\(/);
});

test("групповой ГС в handleSendVoice шифруется локально и ставится в единую очередь с media", () => {
  const messagesSource = readSource("hooks/echo/use-messages.ts");
  const start = messagesSource.indexOf("if (selectedChat.type === 'group' && selectedChat.msg_key_0)");
  const end = messagesSource.indexOf("let payload: VoicePayload;", start);
  assert.ok(start > 0 && end > start, "group voice branch found");
  const branch = messagesSource.slice(start, end);

  assert.match(branch, /encryptGroupBytes/);
  assert.match(branch, /putOutboxBlob/);
  assert.match(branch, /groupVoiceRemotePath/);
  assert.match(branch, /makeGroupMediaMeta/);
  assert.match(branch, /media:\s*\{/);
  assert.match(branch, /kind:\s*"voice"/);
  assert.match(branch, /outboxPath/);
  assert.match(branch, /remotePath/);
  assert.match(branch, /onAddToQueue\(pending\)/);
  // Немедленной загрузки/вставки в групповой ветке больше нет — это делает очередь.
  assert.doesNotMatch(branch, /encryptAndUploadGroupVoice/);
  assert.doesNotMatch(branch, /\.from\(\s*["']messages["']\s*\)/);
  assert.doesNotMatch(branch, /sendMessageRpc/);
});

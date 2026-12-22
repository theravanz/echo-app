import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MESSAGES_PAGE_SIZE,
  advanceReadCursor,
  applySendMessageResult,
  chatListHasMore,
  compareChatLists,
  computeUnreadCount,
  dedupeMessages,
  ensureClientMessageId,
  generateClientMessageId,
  isMessagingV2DualReadEnabled,
  isMessagingV2ReadEnabled,
  isMessagingV2SendEnabled,
  mergeMessagePages,
  nextChatListCursor,
  normalizeAfterPage,
  normalizeBeforePage,
  normalizeUnreadCount,
  parseMessagingFlag,
  parseOptInFlag,
  readCursorForRows,
} from "../hooks/echo/messaging-keyset.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationPath = path.resolve(here, "../supabase/migrations/0033_messaging_keyset_rpc.sql");
const migrationSql = fs.readFileSync(migrationPath, "utf8");
const chatListSource = fs.readFileSync(path.resolve(here, "../hooks/echo/use-chat-list.ts"), "utf8");

/** Симулятор keyset-выборки на сервере: WHERE seq_id < cursor ORDER BY DESC LIMIT n. */
function serverFetchBefore(dataset, beforeSeq, limit) {
  const cursor = beforeSeq ?? Number.POSITIVE_INFINITY;
  return dataset
    .filter((m) => m.seq_id < cursor)
    .sort((a, b) => b.seq_id - a.seq_id)
    .slice(0, limit);
}

/** Симулятор gap-fill: WHERE seq_id > cursor ORDER BY ASC LIMIT n. */
function serverFetchAfter(dataset, afterSeq, limit) {
  return dataset
    .filter((m) => m.seq_id > afterSeq)
    .sort((a, b) => a.seq_id - b.seq_id)
    .slice(0, limit);
}

function makeDataset(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m-${i + 1}`,
    seq_id: i + 1,
    chat_id: "chat-1",
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i + 1)).toISOString(),
    status: "sent",
  }));
}

test("keyset before_seq: все страницы без дублей и пропусков, порядок хронологический", () => {
  const dataset = makeDataset(137);
  const collected = [];
  let cursor = null;
  let pages = 0;
  let hasMore = true;
  while (hasMore) {
    const raw = serverFetchBefore(dataset, cursor, MESSAGES_PAGE_SIZE);
    const page = normalizeBeforePage(raw, MESSAGES_PAGE_SIZE);
    // В приложении старая страница домешивается к уже загруженной (merge).
    collected.splice(0, collected.length, ...mergeMessagePages(collected, page.messages));
    cursor = page.nextBeforeSeq;
    hasMore = page.hasMore;
    pages++;
    assert.ok(pages <= 10, "пагинация не должна зацикливаться");
  }
  assert.equal(pages, 3);
  assert.equal(collected.length, 137);
  const ids = collected.map((m) => m.id);
  assert.equal(new Set(ids).size, 137, "дублей нет");
  assert.deepEqual(
    ids,
    dataset.map((m) => m.id),
    "после склейки страниц порядок строго по seq_id",
  );
});

test("keyset before_seq: пустой чат и короткая страница дают hasMore=false", () => {
  const empty = normalizeBeforePage([], MESSAGES_PAGE_SIZE);
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextBeforeSeq, null);

  const short = normalizeBeforePage(serverFetchBefore(makeDataset(7), null, 50), 50);
  assert.equal(short.messages.length, 7);
  assert.equal(short.hasMore, false);
  assert.equal(short.nextBeforeSeq, 1);
});

test("dedupe: повторная строка/id и client_message_id схлопываются, серверная важнее pending", () => {
  const rows = [
    {
      id: "local_1",
      client_message_id: "cid-1",
      content: "optimistic",
      created_at: "2026-01-01T00:00:10.000Z",
      _pending: true,
    },
    {
      id: "srv-1",
      seq_id: 41,
      client_message_id: "cid-1",
      content: "cipher",
      created_at: "2026-01-01T00:00:10.000Z",
      status: "sent",
    },
    {
      id: "srv-1",
      seq_id: 41,
      client_message_id: "cid-1",
      content: "cipher",
      created_at: "2026-01-01T00:00:10.000Z",
    },
  ];
  const deduped = dedupeMessages(rows);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].id, "srv-1");
  assert.equal(deduped[0]._pending, undefined);
});

test("дедупликация client_message_id: один id на логическое сообщение (ретраи стабильны)", () => {
  const existing = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(ensureClientMessageId(existing), {
    clientMessageId: existing,
    generated: false,
  });

  let calls = 0;
  const generated = ensureClientMessageId(undefined, () => {
    calls++;
    return "22222222-2222-4222-8222-222222222222";
  });
  assert.equal(generated.generated, true);
  assert.equal(calls, 1);

  // Повторный вызов с сохранённым id не генерирует новый.
  const retry = ensureClientMessageId(generated.clientMessageId, () => {
    calls++;
    return "33333333-3333-4333-8333-333333333333";
  });
  assert.equal(retry.generated, false);
  assert.equal(retry.clientMessageId, generated.clientMessageId);
  assert.equal(calls, 1);

  const uuid = generateClientMessageId();
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("send_message idempotent response: temp-id заменяется, дубль не появляется", () => {
  const list = [
    { id: "srv-0", seq_id: 10, content: "old", created_at: "2026-01-01T00:00:01.000Z" },
    {
      id: "local_1",
      content: "new",
      status: "pending",
      _pending: true,
      client_message_id: "cid-x",
      created_at: "2026-01-01T00:00:05.000Z",
    },
  ];
  const result = {
    id: "srv-1",
    chat_id: "chat-1",
    seq_id: 11,
    created_at: "2026-01-01T00:00:05.000Z",
    sender_id: "me",
    receiver_id: "peer",
    type: "text",
    client_message_id: "cid-x",
    deduplicated: false,
  };
  const first = applySendMessageResult(list, "local_1", result);
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((m) => m.id),
    ["srv-0", "srv-1"],
  );
  assert.equal(first[1]._pending, false);
  assert.equal(first[1].status, "sent");

  // Повторный идемпотентный ответ с тем же server id (retry после обрыва).
  const second = applySendMessageResult(
    first,
    "local_1",
    { ...result, deduplicated: true },
  );
  assert.equal(second.length, 2);
  assert.equal(second.filter((m) => m.id === "srv-1").length, 1);
  assert.equal(second.filter((m) => m.client_message_id === "cid-x").length, 1);
});

test("mergeMessagePages: склейка старой страницы с кэшем не плодит дубли", () => {
  const dataset = makeDataset(60);
  const latest = normalizeBeforePage(serverFetchBefore(dataset, null, 30), 30).messages;
  const olderRaw = serverFetchBefore(dataset, latest[0].seq_id, 30);
  const older = normalizeBeforePage(olderRaw, 30).messages;
  const merged = mergeMessagePages(latest, older);
  assert.equal(merged.length, 60);
  assert.deepEqual(
    merged.map((m) => m.seq_id),
    dataset.map((m) => m.seq_id),
  );
});

test("fetch_messages_after (gap-fill): только пропущенные seq, ASC, без дублей", () => {
  const dataset = makeDataset(25);
  const have = new Set([1, 2, 3, 10, 11, 24, 25]);
  let cursor = 3;
  const missing = [];
  let pages = 0;
  while (true) {
    const page = normalizeAfterPage(serverFetchAfter(dataset, cursor, 10), 10, cursor);
    if (page.messages.length === 0) break;
    missing.push(...page.messages.filter((m) => !have.has(m.seq_id)).map((m) => m.seq_id));
    cursor = page.nextAfterSeq;
    pages++;
    if (!page.hasMore) break;
  }
  const expected = dataset.map((m) => m.seq_id).filter((s) => !have.has(s));
  assert.deepEqual(missing, expected);
  assert.deepEqual(missing, [4, 5, 6, 7, 8, 9, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
  assert.equal(pages, 3);
  assert.equal(cursor, 25);
});

test("курсор прочтения монотонен и ограничен last_seq (GREATEST/LEAST)", () => {
  assert.equal(advanceReadCursor(0, 42), 42);
  // Старый/запоздавший вызов не откатывает курсор назад.
  assert.equal(advanceReadCursor(42, 10), 42);
  // Нельзя прочитать будущее за пределами head чата.
  assert.equal(advanceReadCursor(0, 999, 150), 150);
  assert.equal(advanceReadCursor(140, 999, 150), 150);
  assert.equal(advanceReadCursor(150, 120, 150), 150);
  // Битые значения не ломают курсор.
  assert.equal(advanceReadCursor(5, "oops", 100), 5);
  assert.equal(advanceReadCursor(-10, -3), 0);
  // maxSeq передан явным null — у чата нет сообщений (head=0), но курсор
  // всё равно не откатывается назад (монотонность GREATEST).
  assert.equal(advanceReadCursor(0, 9, null), 0);
  assert.equal(advanceReadCursor(7, 9, null), 7);
  // maxSeq не передан вовсе — без ограничения сверху (обратная совместимость).
  assert.equal(advanceReadCursor(7, 9), 9);
});

test("readCursorForRows: серверный max seq из загруженных строк", () => {
  assert.equal(readCursorForRows([{ id: "a", seq_id: 5 }, { id: "b", seq_id: 12 }, { id: "c" }]), 12);
  assert.equal(readCursorForRows([]), 0);
});

test("unread: точный GREATEST(last_seq - last_read_seq, 0), в т.ч. > 100", () => {
  assert.equal(computeUnreadCount(250, 3), 247);
  assert.equal(computeUnreadCount(3, 3), 0);
  assert.equal(computeUnreadCount(3, 10), 0, "отрицательный unread схлопывается в 0");
  assert.equal(computeUnreadCount("1000", "1"), 999);
  assert.equal(normalizeUnreadCount("167"), 167);
  assert.equal(normalizeUnreadCount(null), 0);
  assert.equal(normalizeUnreadCount(-5), 0);
});

test("list_chats keyset-курсор: (last_message_at, chat_id) последней строки", () => {
  const page = [
    { chat_id: "c-3", last_message_at: "2026-01-03T00:00:00Z" },
    { chat_id: "c-2", last_message_at: "2026-01-02T00:00:00Z" },
  ];
  assert.deepEqual(nextChatListCursor(page), {
    beforeTs: "2026-01-02T00:00:00Z",
    beforeChatId: "c-2",
  });
  assert.equal(nextChatListCursor([]), null);
  assert.equal(nextChatListCursor([{ chat_id: "c-1", last_message_at: null }]), null);
  assert.equal(chatListHasMore(new Array(100).fill({}), 100), true);
  assert.equal(chatListHasMore(new Array(99).fill({}), 100), false);
});

test("dual-read сравнение списков чатов находит расхождения unread/превью/состава", () => {
  const same = compareChatLists(
    [{ id: "u1", unreadCount: 120, lastMessageTime: "t1", lastMessage: "hi" }],
    [{ id: "u1", unreadCount: 120, lastMessageTime: "t1", lastMessage: "hi" }],
  );
  assert.equal(same.hasDiff, false);

  const diff = compareChatLists(
    [
      { id: "u1", unreadCount: 120, lastMessageTime: "t1", lastMessage: "hi" },
      { id: "only-v2", unreadCount: 1 },
    ],
    [
      { id: "u1", unreadCount: 1, lastMessageTime: "t2", lastMessage: "old" },
      { id: "only-legacy", unreadCount: 2 },
    ],
  );
  assert.equal(diff.hasDiff, true);
  assert.deepEqual(diff.missingInV2, ["only-legacy"]);
  assert.deepEqual(diff.missingInLegacy, ["only-v2"]);
  assert.deepEqual(diff.unreadMismatch, [{ id: "u1", v2: 120, legacy: 1 }]);
  assert.equal(diff.lastMessageTimeMismatch.length, 1);
  assert.deepEqual(diff.previewMismatch, ["u1"]);
});

test("фича-флаги: read/send по умолчанию включены, dual-read по умолчанию выключен", () => {
  assert.equal(parseMessagingFlag(undefined), true);
  assert.equal(parseMessagingFlag(""), true);
  assert.equal(parseMessagingFlag("true"), true);
  assert.equal(parseMessagingFlag("false"), false);
  assert.equal(parseMessagingFlag("0"), false);
  assert.equal(parseMessagingFlag("OFF"), false);

  assert.equal(parseOptInFlag(undefined), false);
  assert.equal(parseOptInFlag("1"), true);
  assert.equal(parseOptInFlag("true"), true);

  const prev = {
    read: process.env.NEXT_PUBLIC_MESSAGING_V2_READ,
    send: process.env.NEXT_PUBLIC_MESSAGING_V2_SEND,
    dual: process.env.NEXT_PUBLIC_MESSAGING_V2_DUAL_READ,
  };
  try {
    delete process.env.NEXT_PUBLIC_MESSAGING_V2_READ;
    delete process.env.NEXT_PUBLIC_MESSAGING_V2_SEND;
    delete process.env.NEXT_PUBLIC_MESSAGING_V2_DUAL_READ;
    assert.equal(isMessagingV2ReadEnabled(), true);
    assert.equal(isMessagingV2SendEnabled(), true);
    assert.equal(isMessagingV2DualReadEnabled(), false);
    process.env.NEXT_PUBLIC_MESSAGING_V2_READ = "false";
    process.env.NEXT_PUBLIC_MESSAGING_V2_SEND = "0";
    assert.equal(isMessagingV2ReadEnabled(), false);
    assert.equal(isMessagingV2SendEnabled(), false);
    process.env.NEXT_PUBLIC_MESSAGING_V2_DUAL_READ = "true";
    assert.equal(isMessagingV2DualReadEnabled(), true);
  } finally {
    for (const [k, v] of [
      ["NEXT_PUBLIC_MESSAGING_V2_READ", prev.read],
      ["NEXT_PUBLIC_MESSAGING_V2_SEND", prev.send],
      ["NEXT_PUBLIC_MESSAGING_V2_DUAL_READ", prev.dual],
    ]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("SQL-контракт 0033: SECURITY DEFINER RPC, проверка участия, keyset без OFFSET, outbox без E2EE", () => {
  for (const fn of [
    "ensure_direct_chat",
    "send_message",
    "fetch_messages_before",
    "fetch_messages_after",
    "fetch_message_window",
    "list_chats",
    "mark_chat_read",
    "edit_message",
    "delete_message",
    "pin_message",
    "fetch_reply_targets",
  ]) {
    assert.match(
      migrationSql,
      new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`),
      `RPC ${fn} должен быть в миграции`,
    );
  }
  // Каждая функция ниже объявлена как SECURITY DEFINER; проверяем счётчик.
  const definers = migrationSql.match(/SECURITY DEFINER/g) || [];
  assert.ok(definers.length >= 11, "все RPC — SECURITY DEFINER");
  assert.ok((migrationSql.match(/SET search_path = public/g) || []).length >= 11);

  // Проверка участия в chat_members в hot-path RPC.
  assert.ok(
    (migrationSql.match(/FROM public\.chat_members cm/g) || []).length >= 5,
    "send/list/read/before/after проверяют chat_members",
  );
  assert.match(migrationSql, /auth\.uid\(\)/);

  // Keyset: никакого OFFSET в SQL (комментарии не считаем); лимиты
  // ограничены и имеют дефолты.
  const sqlNoComments = migrationSql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  assert.doesNotMatch(sqlNoComments, /\bOFFSET\b/i);
  assert.match(migrationSql, /p_before_seq BIGINT DEFAULT NULL/);
  assert.match(migrationSql, /p_limit\s+INTEGER DEFAULT 50/);
  assert.match(migrationSql, /ORDER BY m\.seq_id DESC/);
  assert.match(migrationSql, /ORDER BY m\.seq_id ASC/);

  // Атомарная отправка: блокировка строки чата + инкремент last_seq.
  assert.match(migrationSql, /FOR UPDATE/);
  assert.match(migrationSql, /last_seq = c\.last_seq \+ 1/);
  assert.match(migrationSql, /chat_summary/);
  assert.match(migrationSql, /message_outbox/);
  // В payload outbox только id/метаданные — без content/nonce.
  const outboxPayloads = [...migrationSql.matchAll(/jsonb_build_object\(([\s\S]*?)\)\s*\)?;/g)];
  assert.ok(outboxPayloads.length > 0);
  for (const m of outboxPayloads) {
    assert.doesNotMatch(m[1], /'content'|'nonce'/, "outbox payload не содержит E2EE-поля");
  }
  assert.match(migrationSql, /'client_message_id', p_client_message_id/);

  // Курсор прочтения монотонен и не трогает messages.
  assert.match(
    migrationSql,
    /SET last_read_seq = GREATEST\(cm\.last_read_seq, v_candidate\)/,
  );
  const markReadBody = migrationSql.slice(
    migrationSql.indexOf("CREATE OR REPLACE FUNCTION public.mark_chat_read"),
    migrationSql.indexOf("CREATE OR REPLACE FUNCTION public.fetch_reply_targets"),
  );
  assert.doesNotMatch(markReadBody, /UPDATE public\.messages/);
  assert.match(markReadBody, /unread_count/);

  // Гранты: только authenticated/service_role.
  assert.match(migrationSql, /REVOKE ALL ON FUNCTION public\.send_message/);
  assert.match(migrationSql, /GRANT EXECUTE ON FUNCTION public\.send_message/);

  // Триггер-страховка для legacy-INSERT: аллокация seq_id + sync summary/outbox.
  assert.match(migrationSql, /CREATE TRIGGER messages_legacy_assign_seq_trg/);
  assert.match(migrationSql, /BEFORE INSERT ON public\.messages/);
  assert.match(migrationSql, /CREATE TRIGGER messages_after_insert_sync_trg/);
  assert.match(migrationSql, /AFTER INSERT ON public\.messages/);
  assert.match(migrationSql, /echo\.messages_skip_sync/);
});

test("empty list_chats result does not read legacy DM rows while v2 is enabled", () => {
  assert.match(chatListSource, /if \(v2\.dmChats\.length > 0\)/);
  assert.match(chatListSource, /\} else \{\s*usedV2List = true;/);
  assert.match(chatListSource, /if \(!usedV2List\)\s*\{\s*dmChats = await fetchLegacyDmChats/);
});

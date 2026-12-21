"use client";

/**
 * Shared, account-scoped post view tracker for ChannelView and FeedScreen.
 *
 * - One `view` per post per account per app lifetime: the set lives in memory
 *   and (for authenticated accounts) is persisted in SQLCipher via
 *   `chat-cache` under `echo_channel_views_v1_{userId}`.
 * - LRU-capped at 2000 post IDs so the KV value stays bounded.
 * - Shared view queue per account: debounce 400 ms, at most one flush per 5 s,
 *   immediate flush when the queue reaches 20, keepalive flush on pagehide /
 *   visibilitychange(hidden).
 * - Anonymous views (`accountKey === "anon"`) are memory-only and never
 *   persisted; the server counts them as before.
 */

import { invoke } from "@tauri-apps/api/core";
import { cacheGetBounded, cacheSet } from "@/hooks/echo/chat-cache";
import { getChannelClient, type PostSignalItem } from "@/lib/channel-api";

export type AccountKey = string;

export const ANON_ACCOUNT_KEY = "anon";
export const VIEW_PERSIST_PREFIX = "echo_channel_views_v1_";
export const MAX_PERSISTED_VIEWS = 2000;
export const VIEW_THRESHOLD = 0.6;
export const VIEW_MIN_MS = 1000;
export const VIEW_QUEUE_DEBOUNCE_MS = 400;
export const VIEW_QUEUE_MIN_INTERVAL_MS = 5000;
export const VIEW_QUEUE_MAX = 20;
export const VIEW_PERSIST_DEBOUNCE_MS = 1000;

export interface ViewQueueOptions {
  accountKey?: string | null;
  userId?: string | null;
}

interface QueuedView {
  postId: string;
  accountKey: AccountKey;
  userId: string | null;
  item: PostSignalItem;
}

interface AccountQueue {
  queue: QueuedView[];
  timer: ReturnType<typeof setTimeout> | null;
  lastFlushAt: number | null;
  inFlight: boolean;
}

const memory = new Map<AccountKey, Set<string>>();
const hydration = new Map<AccountKey, Promise<void>>();
const pendingPersist = new Map<AccountKey, Set<string>>();
const persistTimers = new Map<AccountKey, ReturnType<typeof setTimeout>>();
const queues = new Map<AccountKey, AccountQueue>();

let lifecycleInstalled = false;

export function channelViewsStorageKey(accountKey: AccountKey): string {
  return `${VIEW_PERSIST_PREFIX}${accountKey}`;
}

function hasTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function touchView(accountKey: AccountKey, postId: string): void {
  let set = memory.get(accountKey);
  if (!set) {
    set = new Set<string>();
    memory.set(accountKey, set);
  }
  if (set.has(postId)) set.delete(postId);
  set.add(postId);
  while (set.size > MAX_PERSISTED_VIEWS) {
    const oldest = set.values().next().value;
    if (typeof oldest !== "string") break;
    set.delete(oldest);
  }
}

function parseStoredIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1 || !Array.isArray(parsed.ids)) {
      return [];
    }
    const ids: string[] = [];
    for (const id of parsed.ids) {
      if (typeof id === "string" && id.length > 0) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

function mergeHydratedViews(accountKey: AccountKey, incoming: string[]): void {
  if (incoming.length === 0) return;
  const existing = memory.get(accountKey);
  const merged = new Set<string>();
  for (const id of incoming) {
    if (merged.has(id)) merged.delete(id);
    merged.add(id);
  }
  if (existing) {
    for (const id of existing) {
      if (merged.has(id)) merged.delete(id);
      merged.add(id);
    }
  }
  while (merged.size > MAX_PERSISTED_VIEWS) {
    const oldest = merged.values().next().value;
    if (typeof oldest !== "string") break;
    merged.delete(oldest);
  }
  memory.set(accountKey, merged);
}

/** Read persisted views for an authenticated account once. No-op for anon. */
export function ensureHydrated(accountKey: AccountKey): Promise<void> {
  if (!accountKey || accountKey === ANON_ACCOUNT_KEY) return Promise.resolve();
  const existing = hydration.get(accountKey);
  if (existing) return existing;
  const promise = cacheGetBounded(channelViewsStorageKey(accountKey))
    .then((raw) => {
      mergeHydratedViews(accountKey, parseStoredIds(raw));
    })
    .catch((error) => {
      console.warn("[VIEW-TRACKER] hydrate failed:", error);
      hydration.delete(accountKey);
    });
  hydration.set(accountKey, promise);
  return promise;
}

export function hasClaimed(accountKey: AccountKey, postId: string): boolean {
  if (!accountKey || !postId) return false;
  return memory.get(accountKey)?.has(postId) ?? false;
}

/** Claim a post view synchronously; `false` if it was already claimed. */
export function claim(accountKey: AccountKey, postId: string): boolean {
  if (!accountKey || !postId) return false;
  if (hasClaimed(accountKey, postId)) return false;
  touchView(accountKey, postId);
  return true;
}

/** Roll back a claim after a failed send so the view can be retried later. */
export function release(accountKey: AccountKey, postId: string): void {
  if (!accountKey || !postId) return;
  memory.get(accountKey)?.delete(postId);
}

function schedulePersist(accountKey: AccountKey): void {
  if (accountKey === ANON_ACCOUNT_KEY || persistTimers.has(accountKey)) return;
  const timer = setTimeout(() => {
    persistTimers.delete(accountKey);
    void writePersisted(accountKey);
  }, VIEW_PERSIST_DEBOUNCE_MS);
  persistTimers.set(accountKey, timer);
}

async function writePersisted(accountKey: AccountKey): Promise<void> {
  if (accountKey === ANON_ACCOUNT_KEY) return;
  pendingPersist.delete(accountKey);
  const ids = Array.from(memory.get(accountKey) ?? []).slice(-MAX_PERSISTED_VIEWS);
  try {
    const ok = await cacheSet(
      channelViewsStorageKey(accountKey),
      JSON.stringify({ v: 1, ids }),
    );
    if (!ok) console.warn("[VIEW-TRACKER] persist failed:", accountKey);
  } catch (error) {
    console.warn("[VIEW-TRACKER] persist failed:", accountKey, error);
  }
}

function flushPersistNow(accountKey: AccountKey): void {
  if (accountKey === ANON_ACCOUNT_KEY) return;
  const timer = persistTimers.get(accountKey);
  if (timer) {
    clearTimeout(timer);
    persistTimers.delete(accountKey);
  }
  if (!pendingPersist.has(accountKey)) return;
  void writePersisted(accountKey);
}

/** Mark a view as successfully sent; schedules a debounced SQLCipher write. */
export function markPersisted(accountKey: AccountKey, postId: string): void {
  if (!accountKey || !postId) return;
  if (accountKey === ANON_ACCOUNT_KEY) return;
  touchView(accountKey, postId);
  let pending = pendingPersist.get(accountKey);
  if (!pending) {
    pending = new Set<string>();
    pendingPersist.set(accountKey, pending);
  }
  pending.add(postId);
  schedulePersist(accountKey);
}

/**
 * Drop in-memory state for one account (logout/account switch) or all accounts.
 * Pending successful views are flushed to storage first; persisted keys stay.
 */
export function resetMemory(accountKey?: AccountKey): void {
  if (accountKey) {
    flushPersistNow(accountKey);
    memory.delete(accountKey);
    hydration.delete(accountKey);
    pendingPersist.delete(accountKey);
    const timer = persistTimers.get(accountKey);
    if (timer) {
      clearTimeout(timer);
      persistTimers.delete(accountKey);
    }
    return;
  }
  const keys = new Set<string>([
    ...memory.keys(),
    ...hydration.keys(),
    ...pendingPersist.keys(),
    ...persistTimers.keys(),
  ]);
  for (const key of keys) flushPersistNow(key);
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  memory.clear();
  hydration.clear();
  pendingPersist.clear();
}

function flushAllPersistence(): void {
  const keys = new Set<string>([...pendingPersist.keys(), ...persistTimers.keys()]);
  for (const key of keys) flushPersistNow(key);
}

function getQueue(accountKey: AccountKey): AccountQueue {
  let state = queues.get(accountKey);
  if (!state) {
    state = { queue: [], timer: null, lastFlushAt: null, inFlight: false };
    queues.set(accountKey, state);
  }
  return state;
}

function scheduleFlush(accountKey: AccountKey, delay: number): void {
  const state = getQueue(accountKey);
  if (state.timer) return;
  const minIntervalWait =
    state.lastFlushAt === null
      ? 0
      : state.lastFlushAt + VIEW_QUEUE_MIN_INTERVAL_MS - Date.now();
  const wait = Math.max(0, delay, minIntervalWait);
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushAccountQueue(accountKey, false);
  }, wait);
}

async function flushAccountQueue(accountKey: AccountKey, force: boolean): Promise<void> {
  const state = queues.get(accountKey);
  if (!state) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.queue.length === 0 || state.inFlight) return;

  if (!force && state.lastFlushAt !== null) {
    const minIntervalWait = state.lastFlushAt + VIEW_QUEUE_MIN_INTERVAL_MS - Date.now();
    if (minIntervalWait > 0) {
      scheduleFlush(accountKey, minIntervalWait);
      return;
    }
  }

  const client = getChannelClient();
  if (!client) {
    const dropped = state.queue.splice(0, state.queue.length);
    for (const entry of dropped) release(entry.accountKey, entry.postId);
    return;
  }

  const batch = state.queue.splice(0, state.queue.length);
  state.lastFlushAt = Date.now();
  state.inFlight = true;
  try {
    const result = await client.postEventsBatch(
      batch.map((entry) => entry.item),
      {
        keepalive: true,
        auth:
          accountKey !== ANON_ACCOUNT_KEY &&
          batch.some((entry) => Boolean(entry.userId)),
      },
    );
    const okPostIds = new Set(result.ok.map((item) => item.postId));
    for (const entry of batch) {
      if (okPostIds.has(entry.postId)) markPersisted(entry.accountKey, entry.postId);
      else release(entry.accountKey, entry.postId);
    }
  } catch (error) {
    console.warn("[VIEW-TRACKER] flush failed:", error);
    for (const entry of batch) release(entry.accountKey, entry.postId);
  } finally {
    state.inFlight = false;
    if (state.queue.length > 0) scheduleFlush(accountKey, VIEW_QUEUE_DEBOUNCE_MS);
  }
}

function flushAllQueues(force: boolean): void {
  for (const [accountKey, state] of Array.from(queues.entries())) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.queue.length > 0) void flushAccountQueue(accountKey, force);
  }
}

function handlePageHideEvent(): void {
  flushAllPersistence();
  flushAllQueues(true);
}

function handleBeforeUnloadEvent(): void {
  flushAllPersistence();
  flushAllQueues(true);
}

function handleVisibilityEvent(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushAllPersistence();
    flushAllQueues(true);
  }
}

function ensureLifecycleListeners(): void {
  if (lifecycleInstalled || typeof window === "undefined") return;
  lifecycleInstalled = true;
  window.addEventListener("pagehide", handlePageHideEvent);
  window.addEventListener("beforeunload", handleBeforeUnloadEvent);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityEvent);
  }
}

function detachLifecycleListeners(): void {
  if (!lifecycleInstalled || typeof window === "undefined") return;
  lifecycleInstalled = false;
  window.removeEventListener("pagehide", handlePageHideEvent);
  window.removeEventListener("beforeunload", handleBeforeUnloadEvent);
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityEvent);
  }
}

/**
 * Queue a `view` for a post. Claims the post first; returns `false` when the
 * post was already claimed for this account (nothing queued).
 */
export function enqueueView(postId: string, options: ViewQueueOptions = {}): boolean {
  if (!postId) return false;
  const accountKey =
    options.accountKey && options.accountKey.length > 0
      ? options.accountKey
      : options.userId && options.userId.length > 0
        ? options.userId
        : ANON_ACCOUNT_KEY;
  const userId =
    options.userId ?? (accountKey === ANON_ACCOUNT_KEY ? null : accountKey);
  if (!claim(accountKey, postId)) return false;

  ensureLifecycleListeners();
  const state = getQueue(accountKey);
  state.queue.push({
    postId,
    accountKey,
    userId,
    item: { postId, event: { type: "view" } },
  });
  if (state.queue.length >= VIEW_QUEUE_MAX) {
    void flushAccountQueue(accountKey, true);
  } else {
    scheduleFlush(accountKey, VIEW_QUEUE_DEBOUNCE_MS);
  }
  return true;
}

/** Force-flush all queued views and pending view persistence (unmount/pagehide). */
export function flushViews(): void {
  flushAllPersistence();
  flushAllQueues(true);
}

/**
 * Full in-memory reset (tests / "clear cache"): drops memory, queues, timers
 * and best-effort removes persisted `echo_channel_views_v1_*` keys.
 */
export function clearAll(): void {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  pendingPersist.clear();
  memory.clear();
  hydration.clear();
  for (const state of queues.values()) {
    if (state.timer) clearTimeout(state.timer);
    state.queue.length = 0;
  }
  queues.clear();
  detachLifecycleListeners();
  if (hasTauri()) {
    try {
      void invoke("delete_auth_progress_prefix", { prefix: VIEW_PERSIST_PREFIX }).catch(
        () => undefined,
      );
    } catch {
      /* ignore */
    }
  }
}

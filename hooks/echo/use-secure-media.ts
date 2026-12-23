"use client";

import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { supabase } from "@/lib/supabase";
import {
  base64ToBytes,
  bytesToBase64,
  decryptEnvelopeToBlob,
  decryptMediaV2,
  isMediaV2Error,
  isSecureEnvelope,
  sha256Hex,
  type MediaV2ErrorKind as MediaV2ErrorType,
  type ShieldMediaV2Meta,
} from "@/lib/media";
import {
  cacheDeleteMedia,
  cacheGetMediaBounded,
  cacheSetMedia,
  clearCacheMemoryPrefix,
  listCacheEntriesWithPrefix,
} from "./chat-cache";

/* ═══════════════════════════════════════════════════════════════════
 * Shield Media v3 (аватары v2) + legacy-пути (v1/незашифрованные)
 *
 * v2-аватары:
 *   • DEK случайный на версию, ключ запрашиваем через `release-media-key`
 *     под одноразовую X25519-пару Rust.
 *   • Ключ кэша — `mediaId/keyId` (НЕ path#nonce); запись v3 содержит
 *     область, владельца, версию, path, nonce, MIME, алгоритм и SHA-256
 *     расшифрованных байтов.
 *   • Новый префикс SQLCipher `echo_media_blob_v3:` — старые ключи
 *     `echo_media_blob_v1:` никогда не читаются.
 *   • При несовпадении версии/keyId/хэша запись удаляется и грузится заново.
 *   • Никаких fallback'ов с версионированной записи на старую по одному path.
 *
 * Legacy v1/незашифрованные пути оставлены только для чтения/миграции:
 *   • `loadSecureMediaUrl` — v1-расшифровка (E2EE-сид) для не-аватаров
 *     (голосовые/треки/вложения) и для СВОЕГО старого v1-аватара.
 *   • signed-URL без персиста — для старых незашифрованных файлов из
 *     приватного bucket.
 * ═══════════════════════════════════════════════════════════════════ */

export type MediaStatus = "loading" | "ready" | "denied" | "offline" | "corrupted";

export interface MediaLoadState {
  status: MediaStatus;
  url: string | null;
}

const PERSIST_V3_PREFIX = "echo_media_blob_v3:";
const PERSIST_MAX_BYTES = 2 * 1024 * 1024;
const MAX_PERSIST_ENTRIES = 200;
const MAX_PERSIST_TOTAL_BYTES = 40 * 1024 * 1024;
const STALE_META_EVENT = "echo:avatar-meta-stale";

function logMedia(message: string): void {
  console.info(`[MEDIA-CACHE] ${message}`);
}

/* ═══════════════════════════════════════════════════════════════════
 * Привязка к аккаунту
 * ═══════════════════════════════════════════════════════════════════ */

let boundAccountId: string | null = null;
let hydratePromise: Promise<void> | null = null;

type MemoryV3Entry = {
  url: string;
  scope: "profile" | "group";
  targetId: string;
  mediaId: string;
  keyId: string;
  version: number;
  path: string;
  nonce: string;
  mime: string;
  algorithm: string;
  sha256: string;
};

const memoryV3 = new Map<string, MemoryV3Entry>();
const inFlightV3 = new Map<string, Promise<LoadV3Result>>();
const inFlightMetaV3 = new Map<string, ShieldMediaV2Meta>();
type LoadV3Result = { url: string | null; status: Exclude<MediaStatus, "loading"> };
const lastStaleNotified = new Map<string, number>();

/**
 * Поколения кэша. Позволяют отбросить асинхронный результат загрузки,
 * если за время запроса запись инвалидировали (смена версии/logout) —
 * иначе старый blob: URL попал бы в L0/SQLCipher и утёк бы без освобождения.
 */
let cacheEpoch = 0;
const keyEpoch = new Map<string, number>();

/**
 * Подписчики на изменения L0/поколений. Нужны React-хукам, чтобы держать
 * собственный state (в т.ч. blob: URL) согласованным с кэшем: после
 * инвалидации/вытеснения/очистки старый blob: уже отозван и не должен
 * оставаться в разметке.
 */
type MediaCacheEvent =
  | { kind: "clear"; reload: boolean }
  | {
      kind: "invalidate-start";
      scope: "profile" | "group";
      targetId: string;
      minVersion?: number;
    }
  | {
      kind: "invalidate-end";
      scope: "profile" | "group";
      targetId: string;
      minVersion?: number;
    }
  /** Запись снята (несовпадение/повреждение). URL нужно убрать из UI. */
  | { kind: "key-revoked"; key: string }
  /** Запись вытеснена эвикцией — URL убрать и перезагрузить. */
  | { kind: "key-evicted"; key: string };

const cacheEventListeners = new Set<(event: MediaCacheEvent) => void>();

function emitCacheEvent(event: MediaCacheEvent): void {
  for (const listener of Array.from(cacheEventListeners)) {
    try {
      listener(event);
    } catch (e) {
      console.warn("[MEDIA-CACHE] cache listener failed:", e);
    }
  }
}

function invalidationAffectsMeta(
  event: {
    scope: "profile" | "group";
    targetId: string;
    minVersion?: number;
  },
  meta: ShieldMediaV2Meta,
): boolean {
  if (meta.scope !== event.scope || meta.targetId !== event.targetId) return false;
  if (event.minVersion == null) return true;
  return Number(meta.version) < event.minVersion;
}

type LoadGuard = { epoch: number; keyGen: number };

function loadGuard(key: string): LoadGuard {
  return { epoch: cacheEpoch, keyGen: keyEpoch.get(key) ?? 0 };
}

function bumpKeyEpoch(key: string): void {
  keyEpoch.set(key, (keyEpoch.get(key) ?? 0) + 1);
}

function guardCurrent(key: string, guard: LoadGuard): boolean {
  return guard.epoch === cacheEpoch && guard.keyGen === (keyEpoch.get(key) ?? 0);
}

const STALE_RESULT: LoadV3Result = { url: null, status: "denied" };

function mediaKey(meta: Pick<ShieldMediaV2Meta, "mediaId" | "keyId">): string {
  return `${meta.mediaId}/${meta.keyId}`;
}

function metaIdentity(meta: ShieldMediaV2Meta): string {
  return [
    meta.scope,
    meta.targetId,
    meta.mediaId,
    meta.keyId,
    meta.version,
    meta.path,
    meta.nonce,
    meta.mime,
    meta.algorithm || "AES-256-GCM",
  ].join("|");
}

function memoryMatches(entry: MemoryV3Entry, meta: ShieldMediaV2Meta): boolean {
  return (
    entry.scope === meta.scope &&
    entry.targetId === meta.targetId &&
    entry.mediaId === meta.mediaId &&
    entry.keyId === meta.keyId &&
    Number(entry.version) === Number(meta.version) &&
    entry.path === meta.path &&
    entry.nonce === meta.nonce &&
    entry.mime === meta.mime &&
    entry.algorithm === (meta.algorithm || "AES-256-GCM")
  );
}

function revokeMemoryEntry(
  key: string,
  notify?: "revoked" | "evicted",
): void {
  const entry = memoryV3.get(key);
  if (!entry) return;
  try {
    if (entry.url.startsWith("blob:")) URL.revokeObjectURL(entry.url);
  } catch {
    /* ignore */
  }
  memoryV3.delete(key);
  if (notify === "revoked") emitCacheEvent({ kind: "key-revoked", key });
  else if (notify === "evicted") emitCacheEvent({ kind: "key-evicted", key });
}

function clearAllL0(): void {
  // Инвалидируем все незавершённые загрузки: их результат не должен
  // вернуться в кэш нового аккаунта и не должен утечь blob: URL.
  cacheEpoch++;
  keyEpoch.clear();
  for (const key of Array.from(memoryV3.keys())) revokeMemoryEntry(key);
  inFlightV3.clear();
  inFlightMetaV3.clear();
  for (const key of Array.from(legacyV1Memory.keys())) {
    const url = legacyV1Memory.get(key);
    if (url?.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
  }
  legacyV1Memory.clear();
  legacyV1InFlight.clear();
  legacyMemory.clear();
  // Разблокируем ожидающих signed-URL: их батчи больше не будут выполнены
  // под этим поколением кэша, иначе промисы повиснут навсегда.
  for (const batch of signedBatches.values()) {
    if (batch.timer) clearTimeout(batch.timer);
    for (const list of batch.waiters.values()) {
      for (const resolve of list) resolve(null);
    }
  }
  signedBatches.clear();
  signedCache.clear();
  expiredSignedUrls.clear();
  signedUrlExpiry.clear();
  // Attachment blob LRU (chat images) — отдельный кэш, чистим вместе с L0.
  clearAttachmentBlobCache();
  lastStaleNotified.clear();
  emitCacheEvent({ kind: "clear", reload: boundAccountId !== null });
}

/**
 * Привязать медиа-кэш к аккаунту. При смене пользователя (или выходе)
 * L0-кэш освобождается, а SQLCipher-записи v3 удаляются по префиксу.
 * Первый bind после холодного старта не стирает кэш: записи проверяются
 * по accountId при чтении/гидратации.
 */
export async function bindMediaCacheAccount(userId: string | null): Promise<void> {
  const next = userId || null;
  if (boundAccountId === next) return;
  const prev = boundAccountId;
  boundAccountId = next;
  hydratePromise = null;
  if (prev !== null && prev !== next) {
    clearAllL0();
    clearCacheMemoryPrefix(PERSIST_V3_PREFIX);
    try {
      await invoke("delete_auth_progress_prefix", { prefix: PERSIST_V3_PREFIX });
    } catch (e) {
      console.warn("[MEDIA-CACHE] clear v3 prefix failed:", e);
    }
  }
  if (next) {
    // Прогреваем записи только после привязки к аккаунту: чужие accountId
    // удаляются при гидратации/чтении.
    await primeMediaCache();
  }
}

/* ═══════════════════════════════════════════════════════════════════
 * Персистентный кэш v3 (SQLCipher)
 * ═══════════════════════════════════════════════════════════════════ */

type PersistedMediaV3 = {
  v: 3;
  scope: "profile" | "group";
  ownerId: string;
  version: number;
  path: string;
  nonce: string;
  mime: string;
  algorithm: string;
  sha256: string;
  data: string;
  size: number;
  accountId?: string | null;
  updatedAt?: number;
};

function canPersistMeta(meta: ShieldMediaV2Meta, size: number): boolean {
  return (
    (meta.bucket || "avatars") === "avatars" &&
    size > 0 &&
    size <= PERSIST_MAX_BYTES
  );
}

async function deletePersistedV3(meta: ShieldMediaV2Meta): Promise<void> {
  const key = PERSIST_V3_PREFIX + mediaKey(meta);
  await cacheDeleteMedia(key);
}

async function readPersistedV3(meta: ShieldMediaV2Meta): Promise<{
  url: string;
  sha256: string;
} | null> {
  if (!boundAccountId) return null;
  if ((meta.bucket || "avatars") !== "avatars") return null;
  const key = PERSIST_V3_PREFIX + mediaKey(meta);
  try {
    const raw = await cacheGetMediaBounded(key);
    if (!raw) return null;
    const rec = JSON.parse(raw) as PersistedMediaV3;
    if (
      rec?.v !== 3 ||
      rec.scope !== meta.scope ||
      rec.ownerId !== meta.targetId ||
      Number(rec.version) !== Number(meta.version) ||
      rec.path !== meta.path ||
      rec.nonce !== meta.nonce ||
      rec.mime !== meta.mime ||
      rec.algorithm !== (meta.algorithm || "AES-256-GCM") ||
      !rec.data
    ) {
      await cacheDeleteMedia(key);
      logMedia(`v3 mismatch — removed ${mediaKey(meta)}`);
      return null;
    }
    if (rec.accountId !== boundAccountId) {
      await cacheDeleteMedia(key);
      logMedia(`v3 account mismatch — removed ${mediaKey(meta)}`);
      return null;
    }
    const bytes = base64ToBytes(rec.data);
    if (rec.size && rec.size !== bytes.byteLength) {
      await cacheDeleteMedia(key);
      return null;
    }
    const hash = await sha256Hex(bytes);
    if (!rec.sha256 || rec.sha256.toLowerCase() !== hash.toLowerCase()) {
      await cacheDeleteMedia(key);
      logMedia(`v3 sha256 mismatch — removed ${mediaKey(meta)}`);
      return null;
    }
    const blob = new Blob([bytes as unknown as BlobPart], {
      type: rec.mime || meta.mime,
    });
    return { url: URL.createObjectURL(blob), sha256: hash };
  } catch (e) {
    console.warn("[MEDIA-CACHE] read persisted v3 failed:", e);
    return null;
  }
}

let evictionRunning = false;
let evictionPending = false;

async function evictPersistedMedia(protectedKey?: string): Promise<void> {
  if (evictionRunning) {
    evictionPending = true;
    return;
  }
  evictionRunning = true;
  const protectedFullKey = protectedKey
    ? `${PERSIST_V3_PREFIX}${protectedKey}`
    : null;
  try {
    do {
      evictionPending = false;
      const entries = await listCacheEntriesWithPrefix(PERSIST_V3_PREFIX);
      if (entries.length === 0) break;
      let totalBytes = entries.reduce((sum, e) => sum + Math.max(0, e.size || 0), 0);
      const sorted = [...entries].sort((a, b) => a.updated_at - b.updated_at);
      const toDelete: string[] = [];
      while (
        sorted.length > 0 &&
        (entries.length - toDelete.length > MAX_PERSIST_ENTRIES ||
          totalBytes > MAX_PERSIST_TOTAL_BYTES)
      ) {
        const idx = sorted.findIndex((e) => e.key !== protectedFullKey);
        if (idx === -1) break;
        const victim = sorted.splice(idx, 1)[0];
        toDelete.push(victim.key);
        totalBytes -= Math.max(0, victim.size || 0);
      }
      for (const key of toDelete) {
        await cacheDeleteMedia(key);
        const mk = key.slice(PERSIST_V3_PREFIX.length);
        revokeMemoryEntry(mk, "evicted");
        logMedia(`v3 evicted ${key}`);
      }
    } while (evictionPending);
  } catch (e) {
    console.warn("[MEDIA-CACHE] v3 eviction failed:", e);
  } finally {
    evictionRunning = false;
  }
}

async function persistMediaV3(
  meta: ShieldMediaV2Meta,
  bytes: Uint8Array,
  sha256: string,
  mime: string,
  guard?: LoadGuard,
): Promise<void> {
  // Без привязанного аккаунта не пишем: запись должна быть строго
  // привязана к accountId (иначе её пришлось бы удалять при гидратации).
  if (!boundAccountId) return;
  if (!canPersistMeta(meta, bytes.byteLength)) return;
  const key = mediaKey(meta);
  if (guard && !guardCurrent(key, guard)) return;
  try {
    const record: PersistedMediaV3 = {
      v: 3,
      scope: meta.scope,
      ownerId: meta.targetId,
      version: Number(meta.version),
      path: meta.path,
      nonce: meta.nonce,
      mime: mime || meta.mime,
      algorithm: meta.algorithm || "AES-256-GCM",
      sha256,
      data: bytesToBase64(bytes as Uint8Array<ArrayBuffer>),
      size: bytes.byteLength,
      accountId: boundAccountId,
      updatedAt: Date.now(),
    };
    const ok = await cacheSetMedia(
      PERSIST_V3_PREFIX + key,
      JSON.stringify(record),
    );
    if (ok) {
      // Запись могла завершиться уже после инвалидации — удаляем её.
      if (guard && !guardCurrent(key, guard)) {
        await cacheDeleteMedia(PERSIST_V3_PREFIX + key);
        return;
      }
      logMedia(`v3 persisted ${key} size=${bytes.byteLength}`);
      void evictPersistedMedia(key);
    }
  } catch (e) {
    console.warn("[MEDIA-CACHE] persist v3 failed:", e);
  }
}

/* ═══════════════════════════════════════════════════════════════════
 * Прогрев L0 из SQLCipher (только v3; v1 не читаем)
 * ═══════════════════════════════════════════════════════════════════ */

export function primeMediaCache(): Promise<void> {
  if (!boundAccountId) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  const epoch = cacheEpoch;
  const accountId = boundAccountId;
  hydratePromise = (async () => {
    try {
      let entries = await listCacheEntriesWithPrefix(PERSIST_V3_PREFIX);
      if (entries.length === 0) return;
      const initialTotal = entries.reduce(
        (sum, e) => sum + Math.max(0, e.size || 0),
        0,
      );
      if (
        entries.length > MAX_PERSIST_ENTRIES ||
        initialTotal > MAX_PERSIST_TOTAL_BYTES
      ) {
        await evictPersistedMedia();
        entries = await listCacheEntriesWithPrefix(PERSIST_V3_PREFIX);
        if (entries.length === 0) return;
      }
      let hydrated = 0;
      const BATCH = 16;
      for (let i = 0; i < entries.length; i += BATCH) {
        if (epoch !== cacheEpoch || boundAccountId !== accountId) break;
        const batch = entries.slice(i, i + BATCH);
        await Promise.all(
          batch.map(async (entry) => {
            const mk = entry.key.slice(PERSIST_V3_PREFIX.length);
            if (!mk || memoryV3.has(mk)) return;
            const raw = await cacheGetMediaBounded(entry.key);
            if (!raw) return;
            try {
              const rec = JSON.parse(raw) as PersistedMediaV3;
              if (rec?.v !== 3 || !rec.data) {
                await cacheDeleteMedia(entry.key);
                return;
              }
              // Аккаунт/эпоха могли смениться, пока читали SQLCipher: не
              // возвращаем чужой blob в L0 нового пользователя.
              if (epoch !== cacheEpoch || boundAccountId !== accountId || rec.accountId !== accountId) {
                await cacheDeleteMedia(entry.key);
                return;
              }
              const bytes = base64ToBytes(rec.data);
              const hash = await sha256Hex(bytes);
              if (epoch !== cacheEpoch || boundAccountId !== accountId) {
                await cacheDeleteMedia(entry.key);
                return;
              }
              if (!rec.sha256 || rec.sha256.toLowerCase() !== hash.toLowerCase()) {
                await cacheDeleteMedia(entry.key);
                return;
              }
              const url = URL.createObjectURL(
                new Blob([bytes as unknown as BlobPart], { type: rec.mime }),
              );
              memoryV3.set(mk, {
                url,
                scope: rec.scope,
                targetId: rec.ownerId,
                mediaId: mk.slice(0, mk.indexOf("/")),
                keyId: mk.slice(mk.indexOf("/") + 1),
                version: Number(rec.version),
                path: rec.path,
                nonce: rec.nonce,
                mime: rec.mime,
                algorithm: rec.algorithm,
                sha256: hash,
              });
              hydrated++;
            } catch {
              await cacheDeleteMedia(entry.key);
            }
          }),
        );
      }
      if (hydrated > 0) {
        logMedia(`v3 hydrated=${hydrated} records (SQLCipher -> memory)`);
      }
    } catch (e) {
      console.warn("[MEDIA-CACHE] v3 prime failed:", e);
    }
  })();
  return hydratePromise;
}

/* ═══════════════════════════════════════════════════════════════════
 * Инвалидация кэша конкретной цели (после смены версии / logout)
 * ═══════════════════════════════════════════════════════════════════ */

/**
 * Удалить кэш версий цели (по умолчанию — все версии; если передан
 * `minVersion`, удаляются только версии < minVersion). Освобождает blob: URL.
 */
export async function invalidateAvatarMediaCache(
  scope: "profile" | "group",
  targetId: string,
  minVersion?: number,
): Promise<void> {
  const matches = (scopeV: string, owner: string, version: number) =>
    scopeV === scope &&
    owner === targetId &&
    (minVersion == null || version < minVersion);

  // Сначала синхронно снимаем L0 и уведомляем подписчиков: их state мог
  // хранить blob: URL, который сейчас будет отозван.
  emitCacheEvent({
    kind: "invalidate-start",
    scope,
    targetId,
    minVersion,
  });

  for (const [key, entry] of Array.from(memoryV3.entries())) {
    if (matches(entry.scope, entry.targetId, entry.version)) {
      bumpKeyEpoch(key);
      revokeMemoryEntry(key);
      inFlightV3.delete(key);
      inFlightMetaV3.delete(key);
    }
  }
  // In-flight загрузки, которых ещё нет в memoryV3: помечаем их поколение
  // устаревшим, чтобы поздний ответ не записал старую версию в кэш и не
  // вернул URL.createObjectURL без освобождения.
  for (const [key, meta] of Array.from(inFlightMetaV3.entries())) {
    if (matches(meta.scope, meta.targetId, Number(meta.version))) {
      bumpKeyEpoch(key);
      inFlightV3.delete(key);
      inFlightMetaV3.delete(key);
    }
  }
  try {
    const entries = await listCacheEntriesWithPrefix(PERSIST_V3_PREFIX);
    for (const entry of entries) {
      const raw = await cacheGetMediaBounded(entry.key);
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw) as PersistedMediaV3;
        if (matches(rec.scope, rec.ownerId, Number(rec.version))) {
          const mk = entry.key.slice(PERSIST_V3_PREFIX.length);
          bumpKeyEpoch(mk);
          await cacheDeleteMedia(entry.key);
          revokeMemoryEntry(mk);
        }
      } catch {
        /* битая запись — удалим */
        await cacheDeleteMedia(entry.key);
      }
    }
  } catch (e) {
    console.warn("[MEDIA-CACHE] invalidate target failed:", e);
  } finally {
    // Только после удаления persisted-записей разрешаем повторную загрузку.
    emitCacheEvent({
      kind: "invalidate-end",
      scope,
      targetId,
      minVersion,
    });
  }
}

/* ═══════════════════════════════════════════════════════════════════
 * Signed-URL (legacy-файлы из приватного bucket; НЕ персистим)
 * ═══════════════════════════════════════════════════════════════════ */

const SIGNED_BATCH_DELAY_MS = 40;
const SIGNED_BATCH_CHUNK = 100;

interface SignedBatch {
  paths: string[];
  waiters: Map<string, Array<(url: string | null) => void>>;
  timer: ReturnType<typeof setTimeout> | null;
}

const signedBatches = new Map<string, SignedBatch>();
const signedCache = new Map<string, Promise<string | null>>();
const legacyMemory = new Map<string, string>();
const expiredSignedUrls = new Set<string>();
// Signed-URL живёт 1 час; в памяти держим с запасом меньше, чтобы не
// отдавать почти истёкшую ссылку как кэш (и не хранить её долговременно).
const SIGNED_URL_TTL_MS = 55 * 60 * 1000;
const signedUrlExpiry = new Map<string, number>();

function requestSignedUrl(bucket: string, path: string): Promise<string | null> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return Promise.resolve(null);
  }
  let batch = signedBatches.get(bucket);
  if (!batch) {
    batch = { paths: [], waiters: new Map(), timer: null };
    signedBatches.set(bucket, batch);
  }
  const promise = new Promise<string | null>((resolve) => {
    const list = batch!.waiters.get(path);
    if (list) list.push(resolve);
    else batch!.waiters.set(path, [resolve]);
    if (!batch!.paths.includes(path)) batch!.paths.push(path);
  });
  if (!batch.timer) {
    batch.timer = setTimeout(() => {
      void flushSignedBatch(bucket);
    }, SIGNED_BATCH_DELAY_MS);
  }
  return promise;
}

async function flushSignedBatch(bucket: string): Promise<void> {
  const batch = signedBatches.get(bucket);
  if (!batch) return;
  signedBatches.delete(bucket);
  const epoch = cacheEpoch;
  const paths = batch.paths;
  const urls = new Map<string, string | null>();
  for (let i = 0; i < paths.length; i += SIGNED_BATCH_CHUNK) {
    const chunk = paths.slice(i, i + SIGNED_BATCH_CHUNK);
    try {
      const { data, error } = await supabase.storage
        .from(bucket)
        .createSignedUrls(chunk, 60 * 60);
      if (epoch !== cacheEpoch) return;
      if (!error && data) {
        for (const item of data as Array<{ path?: string; signedUrl?: string | null }>) {
          if (item?.path) urls.set(item.path, item.signedUrl ?? null);
        }
      }
    } catch {
      /* офлайн — получат null и попробуют позже */
    }
  }
  if (epoch !== cacheEpoch) return;
  for (const path of paths) {
    const list = batch.waiters.get(path) ?? [];
    const url = urls.get(path) ?? null;
    if (url) {
      signedUrlExpiry.set(legacyKey(bucket, path), Date.now() + SIGNED_URL_TTL_MS);
    }
    for (const resolve of list) resolve(url);
  }
}

function isAlreadySignedUrl(url: string): boolean {
  return url.includes("/storage/v1/object/sign/") || url.includes("token=");
}

function decodeStoragePath(raw: string): string {
  const clean = raw.split("?")[0].split("#")[0];
  if (!clean) return "";
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

/**
 * Извлечь storage-путь из ПУБЛИЧНОГО URL Supabase Storage.
 * Нужно для legacy-медиа (старые незашифрованные аватары/обложки из
 * приватного bucket) — открываем через короткоживущий signed-URL.
 */
export function publicUrlToStoragePath(bucket: string, url?: string | null): string | null {
  if (!url) return null;
  const marker = `/storage/v1/object/public/${bucket}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  const decoded = decodeStoragePath(url.slice(idx + marker.length));
  return decoded || null;
}

function signedUrlToStoragePath(bucket: string, url?: string | null): string | null {
  if (!url) return null;
  const marker = `/storage/v1/object/sign/${bucket}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  const decoded = decodeStoragePath(url.slice(idx + marker.length));
  return decoded || null;
}

function storageUrlToPath(bucket: string, url?: string | null): string | null {
  return publicUrlToStoragePath(bucket, url) ?? signedUrlToStoragePath(bucket, url);
}

function legacyKey(bucket: string, path: string): string {
  return `${bucket}/${path}`;
}

/** Инвалидировать закэшированный signed-URL (истёк/ошибка <img>). */
export function invalidateSignedStorageUrl(bucket: string, url?: string | null): void {
  if (!url) return;
  if (url.startsWith("blob:") || url.startsWith("data:")) return;
  if (isAlreadySignedUrl(url)) expiredSignedUrls.add(url);
  const path = storageUrlToPath(bucket, url);
  if (!path) return;
  const key = legacyKey(bucket, path);
  signedCache.delete(key);
  legacyMemory.delete(key);
  signedUrlExpiry.delete(key);
  logMedia(`invalidated signed ${key}`);
}

function freshLegacyMemory(key: string): string | null {
  const mem = legacyMemory.get(key);
  if (!mem) return null;
  const expiresAt = signedUrlExpiry.get(key) ?? 0;
  if (expiresAt > Date.now()) return mem;
  legacyMemory.delete(key);
  signedUrlExpiry.delete(key);
  return null;
}

async function resolveLegacyStorageUrl(
  bucket: string,
  path: string,
): Promise<string | null> {
  const key = legacyKey(bucket, path);
  const mem = freshLegacyMemory(key);
  if (mem) return mem;
  const existing = signedCache.get(key);
  if (existing) return existing;
  const pending: Promise<string | null> = (async () => {
    try {
      const epoch = cacheEpoch;
      const signedUrl = await requestSignedUrl(bucket, path);
      if (!signedUrl) return null;
      if (epoch !== cacheEpoch) return null;
      legacyMemory.set(key, signedUrl);
      if (!signedUrlExpiry.has(key)) {
        signedUrlExpiry.set(key, Date.now() + SIGNED_URL_TTL_MS);
      }
      return signedUrl;
    } catch {
      return freshLegacyMemory(key);
    }
  })();
  signedCache.set(key, pending);
  void pending.then((u) => {
    if (!u && signedCache.get(key) === pending) signedCache.delete(key);
  });
  return pending;
}

export async function loadSignedStorageUrl(
  bucket: string,
  url?: string | null,
): Promise<string | null> {
  if (!url) return null;
  if (isAlreadySignedUrl(url)) {
    if (!expiredSignedUrls.has(url)) return url;
    const signedPath = signedUrlToStoragePath(bucket, url);
    if (!signedPath) return null;
    expiredSignedUrls.delete(url);
    return resolveLegacyStorageUrl(bucket, signedPath);
  }
  const path = publicUrlToStoragePath(bucket, url);
  if (!path) return null;
  return resolveLegacyStorageUrl(bucket, path);
}

/** Синхронный peek legacy signed-URL из памяти. */
export function peekSignedStorageUrl(
  bucket: string,
  url?: string | null,
): string | null {
  if (!url) return null;
  if (isAlreadySignedUrl(url)) {
    return expiredSignedUrls.has(url) ? null : url;
  }
  const path = publicUrlToStoragePath(bucket, url);
  if (!path) return null;
  return freshLegacyMemory(legacyKey(bucket, path));
}

type LegacyHookState = { key: string; tick: number; url: string | null };

/** React-хук: signed-URL/object-URL для legacy публичной ссылки или null. */
export function useSignedStorageUrl(
  bucket: string,
  url: string | null | undefined,
  enabled = true,
  refreshTick = 0,
): string | null {
  const path = url ? publicUrlToStoragePath(bucket, url) : null;
  const alreadySigned = Boolean(url && isAlreadySignedUrl(url));
  const key =
    enabled && url
      ? path
        ? legacyKey(bucket, path)
        : alreadySigned
          ? url
          : null
      : null;

  const [localTick, setLocalTick] = useState(0);
  const tick = refreshTick + localTick;
  const [state, setState] = useState<LegacyHookState>(() => ({
    key: key ?? "",
    tick,
    url: key ? peekSignedStorageUrl(bucket, url) : null,
  }));

  const peeked = key ? peekSignedStorageUrl(bucket, url) : null;
  const stateUrl =
    state.key === key && state.tick === tick ? state.url : null;
  const result = peeked ?? stateUrl;

  // Очистка L0 (смена аккаунта) отзывает и signed-URL кэш: сбрасываем state
  // и перезапрашиваем ссылку, чтобы не держать удалённую запись.
  useEffect(() => {
    const onCacheEvent = (event: MediaCacheEvent) => {
      if (event.kind !== "clear") return;
      setState((prev) => ({ key: "", tick: prev.tick, url: null }));
      setLocalTick((t) => t + 1);
    };
    cacheEventListeners.add(onCacheEvent);
    return () => {
      cacheEventListeners.delete(onCacheEvent);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !url || !key) return;
    if (peeked) return;
    let cancelled = false;
    loadSignedStorageUrl(bucket, url).then((u) => {
      if (!cancelled && u) setState({ key, tick, url: u });
    });
    return () => {
      cancelled = true;
    };
  }, [bucket, url, enabled, key, peeked, tick]);

  return result;
}

/* ═══════════════════════════════════════════════════════════════════
 * Legacy v1 (AES-GCM на E2EE-сиде) — только чтение/миграция
 * ═══════════════════════════════════════════════════════════════════ */

const legacyV1Memory = new Map<string, string>();
const legacyV1InFlight = new Map<string, Promise<string | null>>();

function v1Key(bucket: string, path: string, nonce: string): string {
  return `${bucket}/${path}#${nonce}`;
}

function peekLegacyV1Url(
  bucket: string,
  path?: string | null,
  nonce?: string | null,
): string | null {
  if (!path || !nonce) return null;
  return legacyV1Memory.get(v1Key(bucket, path, nonce)) ?? null;
}

/**
 * LEGACY v1: скачать и расшифровать конверт { nonce, data }.
 * Используется для голосовых/треков/вложений и СВОЕГО старого аватара.
 * Для v2-аватаров не вызывается.
 */
export async function loadSecureMediaUrl(
  bucket: string,
  path: string,
  nonce: string | null | undefined,
  mime = "application/octet-stream",
): Promise<string | null> {
  if (!path || !isSecureEnvelope(nonce, "x")) return null;
  const key = v1Key(bucket, path, nonce as string);
  const resolved = legacyV1Memory.get(key);
  if (resolved) return resolved;
  const existing = legacyV1InFlight.get(key);
  if (existing) return existing;

  const pending: Promise<string | null> = (async () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return null;
    const epoch = cacheEpoch;
    try {
      let signedUrl = await requestSignedUrl(bucket, path);
      if (!signedUrl || epoch !== cacheEpoch) return null;
      let res = await fetch(signedUrl, { cache: "no-store" });
      if (epoch !== cacheEpoch) return null;
      if (!res.ok && [400, 401, 403].includes(res.status)) {
        // signed URL истёк — один повтор со свежим.
        signedUrl = await requestSignedUrl(bucket, path);
        if (!signedUrl || epoch !== cacheEpoch) return null;
        res = await fetch(signedUrl, { cache: "no-store" });
        if (epoch !== cacheEpoch) return null;
      }
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (epoch !== cacheEpoch) return null;
      const blob = await decryptEnvelopeToBlob(
        nonce,
        bytesToBase64(buf),
        mime,
      );
      // Очистка кэша (смена аккаунта) произошла, пока расшифровывали:
      // не кладём blob в кэш нового пользователя и не отдаём его хуку.
      if (epoch !== cacheEpoch) return null;
      const url = URL.createObjectURL(blob);
      legacyV1Memory.set(key, url);
      return url;
    } catch {
      if (epoch !== cacheEpoch) return null;
      return legacyV1Memory.get(key) ?? null;
    }
  })();

  legacyV1InFlight.set(key, pending);
  void pending.finally(() => {
    if (legacyV1InFlight.get(key) === pending) legacyV1InFlight.delete(key);
  });
  return pending;
}

/** React-хук legacy v1: blob-URL или null. */
export function useSecureMediaUrl(
  bucket: string,
  path: string | null | undefined,
  nonce: string | null | undefined,
  mime = "application/octet-stream",
  enabled = true,
  refreshTick = 0,
): string | null {
  const key =
    enabled && path && nonce ? v1Key(bucket, path, nonce) : null;
  const [localTick, setLocalTick] = useState(0);
  const tick = refreshTick + localTick;
  const [state, setState] = useState<LegacyHookState>(() => ({
    key: key ?? "",
    tick,
    url: key ? peekLegacyV1Url(bucket, path, nonce) : null,
  }));
  const peeked = key ? peekLegacyV1Url(bucket, path, nonce) : null;
  const stateUrl =
    state.key === key && state.tick === tick ? state.url : null;
  const url = peeked ?? stateUrl;

  // После очистки L0 blob: URL из legacyV1Memory отозваны.
  useEffect(() => {
    const onCacheEvent = (event: MediaCacheEvent) => {
      if (event.kind !== "clear") return;
      setState((prev) => ({ key: "", tick: prev.tick, url: null }));
      setLocalTick((t) => t + 1);
    };
    cacheEventListeners.add(onCacheEvent);
    return () => {
      cacheEventListeners.delete(onCacheEvent);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !path || !nonce || !key) return;
    if (peeked) return;
    let cancelled = false;
    loadSecureMediaUrl(bucket, path, nonce, mime).then((u) => {
      if (!cancelled && u) setState({ key, tick, url: u });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bucket, path, nonce, enabled, key, peeked, tick]);

  return url;
}

/* ═══════════════════════════════════════════════════════════════════
 * Shield Media v2 loader (аватары)
 * ═══════════════════════════════════════════════════════════════════ */

function notifyMetaStale(meta: ShieldMediaV2Meta): void {
  const targetKey = `${meta.scope}:${meta.targetId}`;
  if (lastStaleNotified.get(targetKey) === meta.version) return;
  lastStaleNotified.set(targetKey, meta.version);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(STALE_META_EVENT, {
        detail: {
          scope: meta.scope,
          targetId: meta.targetId,
          keyId: meta.keyId,
          version: meta.version,
        },
      }),
    );
  }
}

/** Синхронный peek blob-URL v2 из L0 (если метаданные совпадают). */
export function peekAvatarMediaUrl(
  meta: ShieldMediaV2Meta | null | undefined,
): string | null {
  if (!meta) return null;
  const entry = memoryV3.get(mediaKey(meta));
  if (!entry) return null;
  return memoryMatches(entry, meta) ? entry.url : null;
}

async function fetchCiphertextBytes(meta: ShieldMediaV2Meta): Promise<Uint8Array> {
  const bucket = meta.bucket || "avatars";
  let signedUrl = await requestSignedUrl(bucket, meta.path);
  if (!signedUrl) {
    throw Object.assign(new Error("signed_url_unavailable"), { __kind: "network" });
  }
  let res: Response;
  try {
    res = await fetch(signedUrl, { cache: "no-store" });
  } catch {
    throw Object.assign(new Error("network fetch failed"), { __kind: "network" });
  }
  if (!res.ok && [400, 401, 403].includes(res.status)) {
    // Истёкший signed URL — один повтор со свежим URL.
    signedUrl = await requestSignedUrl(bucket, meta.path);
    if (!signedUrl) {
      throw Object.assign(new Error("signed_url_unavailable"), { __kind: "network" });
    }
    try {
      res = await fetch(signedUrl, { cache: "no-store" });
    } catch {
      throw Object.assign(new Error("network fetch failed"), { __kind: "network" });
    }
  }
  if (!res.ok) {
    if (res.status === 404) {
      throw Object.assign(new Error("media object not found"), { __kind: "stale" });
    }
    throw Object.assign(new Error(`storage HTTP ${res.status}`), {
      __kind: res.status === 401 || res.status === 403 ? "denied" : "unknown",
    });
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function loadAvatarMediaV2Once(
  meta: ShieldMediaV2Meta,
  guard: LoadGuard,
  retried = false,
): Promise<LoadV3Result> {
  const key = mediaKey(meta);
  if (!guardCurrent(key, guard)) return STALE_RESULT;
  const mem = memoryV3.get(key);
  if (mem) {
    if (memoryMatches(mem, meta)) return { url: mem.url, status: "ready" };
    // Та же пара mediaId/keyId, но другие метаданные — запись невалидна.
    revokeMemoryEntry(key, "revoked");
    await deletePersistedV3(meta);
  }

  // 1. Офлайн-кэш v3 (проверяет версию/keyId/path/nonce/хэш; при
  //    несовпадении запись удаляется и идёт загрузка заново).
  const persisted = await readPersistedV3(meta);
  if (persisted) {
    if (!guardCurrent(key, guard)) {
      try {
        URL.revokeObjectURL(persisted.url);
      } catch {
        /* ignore */
      }
      return STALE_RESULT;
    }
    memoryV3.set(key, {
      url: persisted.url,
      scope: meta.scope,
      targetId: meta.targetId,
      mediaId: meta.mediaId,
      keyId: meta.keyId,
      version: Number(meta.version),
      path: meta.path,
      nonce: meta.nonce,
      mime: meta.mime,
      algorithm: meta.algorithm || "AES-256-GCM",
      sha256: persisted.sha256,
    });
    return { url: persisted.url, status: "ready" };
  }

  // 2. Офлайн?
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { url: null, status: "offline" };
  }

  // 3. Сеть: ciphertext → release DEK → decrypt v2 в Rust.
  try {
    const fileBytes = await fetchCiphertextBytes(meta);
    if (!guardCurrent(key, guard)) return STALE_RESULT;
    const fullMeta: ShieldMediaV2Meta = {
      ...meta,
      bucket: meta.bucket || "avatars",
      algorithm: meta.algorithm || "AES-256-GCM",
    };
    const { blob, sha256, mime } = await decryptMediaV2({
      meta: fullMeta,
      fileBytes,
    });
    if (!guardCurrent(key, guard)) return STALE_RESULT;
    const plainBuf = await blob.arrayBuffer();
    const plainBytes = new Uint8Array(plainBuf);
    if (!guardCurrent(key, guard)) return STALE_RESULT;
    const url = URL.createObjectURL(
      new Blob([plainBytes as unknown as BlobPart], {
        type: mime || fullMeta.mime,
      }),
    );
    memoryV3.set(key, {
      url,
      scope: fullMeta.scope,
      targetId: fullMeta.targetId,
      mediaId: fullMeta.mediaId,
      keyId: fullMeta.keyId,
      version: Number(fullMeta.version),
      path: fullMeta.path,
      nonce: fullMeta.nonce,
      mime: mime || fullMeta.mime,
      algorithm: fullMeta.algorithm,
      sha256,
    });
    await persistMediaV3(
      fullMeta,
      plainBytes,
      sha256,
      mime || fullMeta.mime,
      guard,
    );
    if (!guardCurrent(key, guard)) {
      // Инвалидация пришла, пока писали в SQLCipher: не отдаём URL наружу.
      return STALE_RESULT;
    }
    return { url, status: "ready" };
  } catch (e) {
    if (!guardCurrent(key, guard)) return STALE_RESULT;
    const errKind =
      isMediaV2Error(e)
        ? e.kind
        : typeof (e as { __kind?: string })?.__kind === "string"
          ? ((e as { __kind: string }).__kind as MediaV2ErrorType)
          : "unknown";

    if (errKind === "network") return { url: null, status: "offline" };
    if (errKind === "auth") return { url: null, status: "denied" };
    if (errKind === "denied") {
      // 403 на ключ: права могли измениться / версия сменилась — перечитать
      // метаданные (событие обработает sync-слой), без бесконечного retry.
      notifyMetaStale(meta);
      return { url: null, status: "denied" };
    }
    if (errKind === "stale") {
      notifyMetaStale(meta);
      return { url: null, status: "denied" };
    }
    if (errKind === "corrupted") {
      // Повреждённый файл/кэш: удаляем кэш и пробуем запросить объект заново
      // ровно один раз (без бесконечного цикла).
      await deletePersistedV3(meta);
      revokeMemoryEntry(key, "revoked");
      if (!retried && guardCurrent(key, guard)) {
        return loadAvatarMediaV2Once(meta, guard, true);
      }
      return { url: null, status: "corrupted" };
    }
    return { url: null, status: "corrupted" };
  }
}

/** Загрузить v2-медиа (single-flight по mediaId/keyId). */
export function loadAvatarMediaV2(meta: ShieldMediaV2Meta): Promise<LoadV3Result> {
  const key = mediaKey(meta);
  const peek = peekAvatarMediaUrl(meta);
  if (peek) return Promise.resolve({ url: peek, status: "ready" as const });
  const existing = inFlightV3.get(key);
  if (existing) return existing;
  const guard = loadGuard(key);
  const pending = loadAvatarMediaV2Once(meta, guard).finally(() => {
    if (inFlightV3.get(key) === pending) {
      inFlightV3.delete(key);
      inFlightMetaV3.delete(key);
    }
  });
  inFlightV3.set(key, pending);
  inFlightMetaV3.set(key, meta);
  return pending;
}

/**
 * React-хук v2-аватара. Возвращает состояние
 * `loading | ready | denied | offline | corrupted` вместо `string | null`.
 * Устаревший асинхронный результат не применяется, если версия/метаданные
 * уже сменились. При `offline` повторяет загрузку по событию `online`.
 */
export function useAvatarMediaV2(
  meta: ShieldMediaV2Meta | null | undefined,
  enabled = true,
): MediaLoadState & { refresh: () => void } {
  const activeMeta = enabled && meta ? meta : null;
  const identity = activeMeta ? metaIdentity(activeMeta) : null;
  const metaRef = useRef<ShieldMediaV2Meta | null>(activeMeta);
  metaRef.current = activeMeta;
  const runGenRef = useRef(0);

  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{
    identity: string | null;
    status: MediaStatus;
    url: string | null;
  }>(() => ({
    identity,
    status: identity ? (peekAvatarMediaUrl(activeMeta) ? "ready" : "loading") : "denied",
    url: identity ? peekAvatarMediaUrl(activeMeta) : null,
  }));

  const peeked = activeMeta ? peekAvatarMediaUrl(activeMeta) : null;
  const stateMatches = identity !== null && state.identity === identity;
  const status: MediaStatus = peeked
    ? "ready"
    : identity === null
      ? "denied"
      : stateMatches
        ? state.status
        : "loading";
  const url = peeked ?? (stateMatches ? state.url : null);

  useEffect(() => {
    if (!enabled || !activeMeta || !identity) return;
    if (peekAvatarMediaUrl(activeMeta)) return;
    let cancelled = false;
    const runGen = ++runGenRef.current;
    setState((prev) =>
      prev.identity === identity && prev.status === "loading" && prev.url === null
        ? prev
        : { identity, status: "loading", url: null },
    );
    const requestMeta = activeMeta;
    void loadAvatarMediaV2(requestMeta).then((res) => {
      if (cancelled || runGenRef.current !== runGen) return;
      const latest = metaRef.current;
      // Применяем результат только если запрошенная версия всё ещё актуальна.
      if (!latest || metaIdentity(latest) !== identity) return;
      setState({ identity, status: res.status, url: res.url });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity, enabled, tick]);

  // Синхронизация state с кэшем: инвалидация/вытеснение отзывают blob: URL
  // в L0, поэтому уже отрисованный state.url нельзя оставлять в разметке.
  useEffect(() => {
    const onCacheEvent = (event: MediaCacheEvent) => {
      const current = metaRef.current;
      if (!current) return;
      if (event.kind === "clear") {
        const id = metaIdentity(current);
        runGenRef.current++;
        setState({ identity: id, status: "loading", url: null });
        if (event.reload) setTick((t) => t + 1);
        return;
      }
      if (event.kind === "key-revoked") {
        if (mediaKey(current) !== event.key) return;
        const id = metaIdentity(current);
        setState((prev) =>
          prev.identity === id && prev.status === "loading" && prev.url === null
            ? prev
            : { identity: id, status: "loading", url: null },
        );
        return;
      }
      if (event.kind === "key-evicted") {
        if (mediaKey(current) !== event.key) return;
        const id = metaIdentity(current);
        runGenRef.current++;
        setState({ identity: id, status: "loading", url: null });
        setTick((t) => t + 1);
        return;
      }
      if (!invalidationAffectsMeta(event, current)) return;
      const id = metaIdentity(current);
      if (event.kind === "invalidate-start") {
        runGenRef.current++;
        setState({ identity: id, status: "loading", url: null });
        return;
      }
      // invalidate-end: полная инвалидация цели (без minVersion) — текущие
      // метаданные ещё актуальны, перезагружаем. Если версия < minVersion,
      // она устарела: ждём новые метаданные от родителя, старую не грузим.
      if (event.minVersion == null) {
        runGenRef.current++;
        setTick((t) => t + 1);
      }
    };
    cacheEventListeners.add(onCacheEvent);
    return () => {
      cacheEventListeners.delete(onCacheEvent);
    };
  }, []);

  // Возврат сети: одна повторная попытка для offline-состояния.
  useEffect(() => {
    if (!identity || status !== "offline") return;
    const onOnline = () => setTick((t) => t + 1);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [identity, status]);

  return {
    status,
    url,
    refresh: () => setTick((t) => t + 1),
  };
}

/** Событие «метаданные аватара устарели» — для sync-слоя (перечитать строку). */
export const AVATAR_META_STALE_EVENT = STALE_META_EVENT;

/* ═══════════════════════════════════════════════════════════════════
 * Chat image attachments (E2EE files)
 *
 * Blob-URL LRU (макс. 24 записи / ~96 МБ) + single-flight + не более 2
 * параллельных расшифровок. При смене аккаунта/очистке кэша URL
 * отзываются, незавершённые результаты не применяются.
 * ═══════════════════════════════════════════════════════════════════ */

export type AttachmentMediaStatus =
  | "loading"
  | "ready"
  | "offline"
  | "denied"
  | "corrupted"
  | "unsupported";

export interface AttachmentLoadResult {
  url: string | null;
  status: Exclude<AttachmentMediaStatus, "loading">;
}

export interface AttachmentLoadState {
  status: AttachmentMediaStatus;
  url: string | null;
}

const ATTACHMENT_LRU_MAX_ENTRIES = 24;
const ATTACHMENT_LRU_MAX_BYTES = 96 * 1024 * 1024;
const ATTACHMENT_MAX_CONCURRENT = 2;

type AttachmentBlobEntry = {
  url: string;
  bytes: number;
  keyUserId: string;
};

const attachmentBlobLru = new Map<string, AttachmentBlobEntry>();
const attachmentInFlight = new Map<string, Promise<AttachmentLoadResult>>();
let attachmentLruBytes = 0;

// Очередь ограничителя параллелизма (не более 2 расшифровок одновременно).
let attachmentActive = 0;
const attachmentQueue: Array<() => void> = [];

function attachmentKey(meta: {
  path: string;
  nonce: string;
  v?: number;
}): string {
  return `${meta.path}#${meta.nonce}#${meta.v ?? 1}`;
}

function revokeAttachmentEntry(key: string): void {
  const entry = attachmentBlobLru.get(key);
  if (!entry) return;
  attachmentBlobLru.delete(key);
  attachmentLruBytes = Math.max(0, attachmentLruBytes - entry.bytes);
  try {
    if (entry.url.startsWith("blob:")) URL.revokeObjectURL(entry.url);
  } catch {
    /* ignore */
  }
}

function touchAttachmentEntry(key: string): void {
  const entry = attachmentBlobLru.get(key);
  if (!entry) return;
  attachmentBlobLru.delete(key);
  attachmentBlobLru.set(key, entry);
}

function putAttachmentBlob(
  key: string,
  url: string,
  bytes: number,
  keyUserId: string,
): void {
  revokeAttachmentEntry(key);
  attachmentBlobLru.set(key, { url, bytes, keyUserId });
  attachmentLruBytes += bytes;
  while (
    attachmentBlobLru.size > ATTACHMENT_LRU_MAX_ENTRIES ||
    (attachmentLruBytes > ATTACHMENT_LRU_MAX_BYTES && attachmentBlobLru.size > 1)
  ) {
    const oldest = attachmentBlobLru.keys().next().value as string | undefined;
    if (!oldest || oldest === key) break;
    revokeAttachmentEntry(oldest);
  }
}

/** Полностью очистить кэш blob-URL вложений (смена аккаунта/выход). */
export function clearAttachmentBlobCache(): void {
  for (const key of Array.from(attachmentBlobLru.keys())) {
    revokeAttachmentEntry(key);
  }
  attachmentBlobLru.clear();
  attachmentLruBytes = 0;
  attachmentInFlight.clear();
  // Ожидающие в очереди сами увидят смену epoch и завершатся denied.
}

/** Синхронный peek готового blob-URL вложения. */
export function peekAttachmentImageUrl(
  meta: { path: string; nonce: string; v?: number } | null | undefined,
): string | null {
  if (!meta?.path || !meta.nonce) return null;
  const key = attachmentKey(meta);
  const entry = attachmentBlobLru.get(key);
  if (!entry) return null;
  touchAttachmentEntry(key);
  return entry.url;
}

/** Сбросить кэш одного вложения (например, после ошибки декодирования). */
export function invalidateAttachmentImage(
  meta: { path: string; nonce: string; v?: number } | null | undefined,
): void {
  if (!meta?.path || !meta.nonce) return;
  const key = attachmentKey(meta);
  attachmentInFlight.delete(key);
  revokeAttachmentEntry(key);
}

function attachmentAcquire(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = () => {
      attachmentActive++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        attachmentActive = Math.max(0, attachmentActive - 1);
        const next = attachmentQueue.shift();
        if (next) next();
      });
    };
    if (attachmentActive < ATTACHMENT_MAX_CONCURRENT) grant();
    else attachmentQueue.push(grant);
  });
}

function classifyAttachmentError(e: any): Exclude<AttachmentMediaStatus, "loading"> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  const msg = String(e?.message ?? e ?? "").toLowerCase();
  if (e?.name === "TypeError" && (msg.includes("fetch") || msg.includes("network"))) return "offline";
  if (msg.includes("не удалось получить ссылку") || msg.includes("failed to fetch") || msg.includes("network")) {
    return "offline";
  }
  const status = typeof e?.status === "number" ? e.status : typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (typeof status === "number") {
    if (status === 401 || status === 403) return "denied";
    if (status === 404) return "corrupted";
  }
  if (msg.includes("скачивание: 401") || msg.includes("скачивание: 403")) return "denied";
  if (msg.includes("скачивание: 404")) return "corrupted";
  if (msg.includes("нет публичного ключа") || msg.includes("нет группового ключа")) return "denied";
  return "corrupted";
}

/**
 * Загрузить и расшифровать фото-вложение в blob: URL.
 * Single-flight по path#nonce, ограничитель параллелизма (2).
 */
export function loadAttachmentImageUrl(
  meta: any,
  keyUserId: string,
  groupKeyB64?: string | null,
): Promise<AttachmentLoadResult> {
  if (!meta?.path || !meta?.nonce) {
    return Promise.resolve({ url: null, status: "unsupported" });
  }
  const key = attachmentKey(meta);
  const cached = attachmentBlobLru.get(key);
  if (cached) {
    touchAttachmentEntry(key);
    return Promise.resolve({ url: cached.url, status: "ready" });
  }
  const existing = attachmentInFlight.get(key);
  if (existing) return existing;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return Promise.resolve({ url: null, status: "offline" });
  }

  const epoch = cacheEpoch;
  const pending: Promise<AttachmentLoadResult> = (async () => {
    const release = await attachmentAcquire();
    try {
      // Пока ждали слот, кэш могли очистить или запись уже положили.
      if (epoch !== cacheEpoch) return { url: null, status: "denied" };
      const again = attachmentBlobLru.get(key);
      if (again) {
        touchAttachmentEntry(key);
        return { url: again.url, status: "ready" };
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return { url: null, status: "offline" };
      }
      const { downloadFileBytes } = await import("@/lib/files");
      const plain = await downloadFileBytes(meta, keyUserId, groupKeyB64);
      if (epoch !== cacheEpoch) return { url: null, status: "denied" };
      const mime = meta.mime || "application/octet-stream";
      const blob = new Blob([plain as unknown as BlobPart], { type: mime });
      const url = URL.createObjectURL(blob);
      if (epoch !== cacheEpoch) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
        return { url: null, status: "denied" };
      }
      putAttachmentBlob(key, url, plain.byteLength, keyUserId);
      return { url, status: "ready" as const };
    } catch (e) {
      if (epoch !== cacheEpoch) return { url: null, status: "denied" };
      console.warn("[MEDIA-CACHE] attachment load failed:", e);
      return { url: null, status: classifyAttachmentError(e) };
    } finally {
      release();
    }
  })();

  attachmentInFlight.set(key, pending);
  void pending.finally(() => {
    if (attachmentInFlight.get(key) === pending) attachmentInFlight.delete(key);
  });
  return pending;
}

function attachmentIdentity(
  meta: any,
  keyUserId: string,
  groupKeyB64?: string | null,
): string | null {
  if (!meta?.path || !meta?.nonce || !keyUserId) return null;
  return `${attachmentKey(meta)}|${keyUserId}|${groupKeyB64 ?? ""}|${meta.mime ?? ""}`;
}

/**
 * React-хук blob-URL фото-вложения. Устаревшие результаты не применяются
 * при смене path#nonce; при offline — повтор по событию `online`.
 */
export function useAttachmentImageUrl(
  meta: any,
  keyUserId: string,
  groupKeyB64?: string | null,
  enabled = true,
  localPreviewUrl?: string | null,
): AttachmentLoadState & { refresh: () => void } {
  const activeMeta = enabled && meta?.path && meta?.nonce ? meta : null;
  const identity = activeMeta ? attachmentIdentity(activeMeta, keyUserId, groupKeyB64) : null;
  const preview =
    localPreviewUrl ?? (activeMeta as any)?._localPreviewUrl ?? null;

  const metaRef = useRef<any>(activeMeta);
  metaRef.current = activeMeta;
  const keyUserRef = useRef(keyUserId);
  keyUserRef.current = keyUserId;
  const groupKeyRef = useRef(groupKeyB64);
  groupKeyRef.current = groupKeyB64;
  const runGenRef = useRef(0);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{
    identity: string | null;
    status: AttachmentMediaStatus;
    url: string | null;
  }>(() => {
    if (preview) return { identity, status: "ready", url: preview };
    const peeked = activeMeta ? peekAttachmentImageUrl(activeMeta) : null;
    return {
      identity,
      status: !identity ? "unsupported" : peeked ? "ready" : "loading",
      url: peeked,
    };
  });

  const peeked = activeMeta ? peekAttachmentImageUrl(activeMeta) : null;
  const stateMatches = identity !== null && state.identity === identity;
  let status: AttachmentMediaStatus;
  let url: string | null;
  if (preview) {
    status = "ready";
    url = preview;
  } else if (peeked) {
    status = "ready";
    url = peeked;
  } else if (identity === null) {
    status = "unsupported";
    url = null;
  } else {
    status = stateMatches ? state.status : "loading";
    url = stateMatches ? state.url : null;
  }

  useEffect(() => {
    if (preview) return;
    if (!enabled || !activeMeta || !identity) return;
    if (peekAttachmentImageUrl(activeMeta)) return;
    let cancelled = false;
    const runGen = ++runGenRef.current;
    const currentIdentity = identity;
    setState((prev) =>
      prev.identity === currentIdentity && prev.status === "loading" && prev.url === null
        ? prev
        : { identity: currentIdentity, status: "loading", url: null },
    );
    void loadAttachmentImageUrl(
      activeMeta,
      keyUserId,
      groupKeyB64,
    ).then((res) => {
      if (cancelled || runGenRef.current !== runGen) return;
      const latest = metaRef.current;
      if (!latest) return;
      if (
        attachmentIdentity(latest, keyUserRef.current, groupKeyRef.current) !==
        currentIdentity
      ) {
        return;
      }
      setState({ identity: currentIdentity, status: res.status, url: res.url });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity, enabled, tick, preview]);

  // Очистка аккаунта/кэша — сбросить state (URL уже отозваны).
  useEffect(() => {
    const onCacheEvent = (event: MediaCacheEvent) => {
      if (event.kind !== "clear") return;
      const current = metaRef.current;
      const id = current
        ? attachmentIdentity(current, keyUserRef.current, groupKeyRef.current)
        : null;
      runGenRef.current++;
      setState({ identity: id, status: id ? "loading" : "unsupported", url: null });
      if (event.reload) setTick((t) => t + 1);
    };
    cacheEventListeners.add(onCacheEvent);
    return () => {
      cacheEventListeners.delete(onCacheEvent);
    };
  }, []);

  // Возврат сети: одна повторная попытка из offline.
  useEffect(() => {
    if (!identity || status !== "offline") return;
    const onOnline = () => setTick((t) => t + 1);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [identity, status]);

  return {
    status,
    url,
    refresh: () => {
      if (activeMeta) invalidateAttachmentImage(activeMeta);
      setTick((t) => t + 1);
    },
  };
}

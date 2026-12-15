"use client";

import { useState, useEffect } from "react";
import { supabase } from "@/lib/supabase";
import {
  base64ToBytes,
  bytesToBase64,
  compressAvatar,
  decryptEnvelopeToBlob,
  isSecureEnvelope,
} from "@/lib/media";
import {
  cacheDeleteMedia,
  cacheGetMediaBounded,
  cacheSetMedia,
  listCacheEntriesWithPrefix,
} from "./chat-cache";

/**
 * useSecureMediaUrl — резолвер защищённого медиа.
 *
 * Берёт зашифрованный конверт из ПРИВАТНОГО bucket (через короткоживущий
 * signed-URL), скачивает байты, расшифровывает в Rust и возвращает object-URL
 * (blob:), который уже можно отдать в `<img>/<audio>/<video>`. Результат
 * кэшируется в памяти на время сессии, а аватарки — ещё и в SQLCipher
 * (переживают перезапуск и открываются офлайн).
 *
 * Возвращает `null`, пока не расшифровано / если данных нет — компоненты
 * используют это как "показать заглушку".
 */

// L0: готовые object-URL в памяти. Ключи secure включают nonce версии контента
// (`bucket/path#nonce`), legacy — `bucket/path`. Это даёт мгновенный
// синхронный peek при маунте/переключении чатов и не путает версии аватара.
const secureMemory = new Map<string, string>();
const legacyMemory = new Map<string, string>();

const cache = new Map<string, Promise<string | null>>();
const signedCache = new Map<string, Promise<string | null>>();
const expiredSignedUrls = new Set<string>();

function contentKey(bucket: string, path: string): string {
  return `${bucket}/${path}`;
}

function secureContentKey(bucket: string, path: string, nonce: string): string {
  return `${bucket}/${path}#${nonce}`;
}

function logMedia(message: string): void {
  console.info(`[MEDIA-CACHE] ${message}`);
}

// ═══════════════════════════════════════════════════════════════════
// Персистентный кэш медиа (аватарок) в SQLCipher.
//
// Signed-URL живёт час и офлайн недоступен, поэтому после первой
// расшифровки/скачивания сохраняем САМИ БАЙТЫ. Тогда аватарка:
//   • больше не запрашивается при каждом маунте/перезапуске;
//   • открывается без интернета;
//   • не плодит createSignedUrl + fetch на каждый рендер списка.
// Ключ включает nonce (версию контента), поэтому новая аватарка не
// подменяется старой. Крупные legacy JPG сжимаются перед сохранением.
// Размер/число записей ограничены LRU-eviction (200 шт. / 40 МБ).
// ═══════════════════════════════════════════════════════════════════

const PERSIST_BUCKETS = new Set(["avatars"]);
const PERSIST_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_RECOMPRESS_BYTES = 256 * 1024;
const PERSIST_LARGE_LOG_BYTES = 1024 * 1024;
const MAX_PERSIST_ENTRIES = 200;
const MAX_PERSIST_TOTAL_BYTES = 40 * 1024 * 1024;
const PERSIST_PREFIX = "echo_media_blob_v1:";

type PersistedMedia = {
  v?: number;
  mime: string;
  data: string;
  size?: number;
  bucket?: string;
  path?: string;
  nonce?: string | null;
};

function canPersist(bucket: string, size: number): boolean {
  return PERSIST_BUCKETS.has(bucket) && size > 0 && size <= PERSIST_MAX_BYTES;
}

async function readPersistedMedia(
  bucket: string,
  contentKeys: string[],
  fallbackMime?: string,
): Promise<string | null> {
  if (!PERSIST_BUCKETS.has(bucket)) return null;
  for (let i = 0; i < contentKeys.length; i++) {
    const ck = contentKeys[i];
    if (!ck) continue;
    try {
      const raw = await cacheGetMediaBounded(`${PERSIST_PREFIX}${ck}`);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as PersistedMedia;
      if (!parsed?.data) continue;
      const mime = parsed.mime || fallbackMime || "application/octet-stream";
      const bytes = base64ToBytes(parsed.data);
      const url = URL.createObjectURL(
        new Blob([bytes as unknown as BlobPart], { type: mime }),
      );
      logMedia(
        `hit-persist ${ck}${i > 0 ? " (legacy-v1 fallback)" : ""} size=${bytes.byteLength}`,
      );
      return url;
    } catch (e) {
      console.warn("[MEDIA-CACHE] read persisted media failed:", e);
    }
  }
  return null;
}

// LRU-eviction: список ключей + updated_at из secure_store, удаление старых
// через delete_auth_progress (cacheDeleteMedia). Single-flight + повторный
// проход, если во время eviction кто-то ещё дописал блоб.
let evictionRunning = false;
let evictionPending = false;

async function evictPersistedMedia(protectedContentKey?: string): Promise<void> {
  if (evictionRunning) {
    evictionPending = true;
    return;
  }
  evictionRunning = true;
  const protectedKey = protectedContentKey
    ? `${PERSIST_PREFIX}${protectedContentKey}`
    : null;
  try {
    do {
      evictionPending = false;
      const entries = await listCacheEntriesWithPrefix(PERSIST_PREFIX);
      if (entries.length === 0) break;
      let totalBytes = entries.reduce((sum, e) => sum + Math.max(0, e.size || 0), 0);
      const sorted = [...entries].sort((a, b) => a.updated_at - b.updated_at);
      const toDelete: string[] = [];
      while (
        sorted.length > 0 &&
        (entries.length - toDelete.length > MAX_PERSIST_ENTRIES ||
          totalBytes > MAX_PERSIST_TOTAL_BYTES)
      ) {
        const idx = sorted.findIndex((e) => e.key !== protectedKey);
        if (idx === -1) break;
        const victim = sorted.splice(idx, 1)[0];
        toDelete.push(victim.key);
        totalBytes -= Math.max(0, victim.size || 0);
      }
      for (const key of toDelete) {
        await cacheDeleteMedia(key);
        const ck = key.slice(PERSIST_PREFIX.length);
        secureMemory.delete(ck);
        legacyMemory.delete(ck);
        logMedia(`evicted ${key}`);
      }
    } while (evictionPending);
  } catch (e) {
    console.warn("[MEDIA-CACHE] eviction failed:", e);
  } finally {
    evictionRunning = false;
  }
}

async function persistMediaBlob(
  bucket: string,
  ck: string,
  blob: Blob,
  meta: { path: string; nonce?: string | null; mime?: string | null },
): Promise<void> {
  if (!PERSIST_BUCKETS.has(bucket)) return;

  let finalBlob = blob;
  if (blob.size > AVATAR_RECOMPRESS_BYTES) {
    try {
      let candidate = blob;
      if (!candidate.type.startsWith("image/") && meta.mime?.startsWith("image/")) {
        candidate = blob.slice(0, blob.size, meta.mime);
      }
      const compressed = await compressAvatar(candidate);
      if (compressed && compressed.size > 0 && compressed.size < blob.size) {
        finalBlob = compressed;
        logMedia(
          `recompressed ${ck} size=${blob.size}->${compressed.size} mime=${compressed.type || "image/webp"}`,
        );
      }
    } catch (e) {
      console.warn("[MEDIA-CACHE] avatar recompress failed:", e);
    }
  }

  if (finalBlob.size > PERSIST_LARGE_LOG_BYTES) {
    logMedia(
      `persist-large ${ck} size=${finalBlob.size} (>${PERSIST_LARGE_LOG_BYTES}, soft limit ${PERSIST_MAX_BYTES})`,
    );
  }

  if (!canPersist(bucket, finalBlob.size)) {
    logMedia(`persist-skip(size=${finalBlob.size}) ${ck}`);
    return;
  }

  try {
    const buf = await finalBlob.arrayBuffer();
    const data = bytesToBase64(buf);
    const mime =
      finalBlob.type || blob.type || meta.mime || "application/octet-stream";
    const record: PersistedMedia = {
      v: 2,
      mime,
      data,
      size: finalBlob.size,
      bucket,
      path: meta.path,
      nonce: meta.nonce ?? null,
    };
    const ok = await cacheSetMedia(`${PERSIST_PREFIX}${ck}`, JSON.stringify(record));
    if (ok) {
      logMedia(`persisted(size=${finalBlob.size}, mime=${mime}) ${ck}`);
      void evictPersistedMedia(ck);
    } else {
      logMedia(`persist-skip(write-failed) ${ck}`);
    }
  } catch (e) {
    console.warn("[MEDIA-CACHE] persist avatar failed:", e);
  }
}

// ═══════════════════════════════════════════════════════════════════
// Синхронные peek-функции L0-кэша для хуков/компонентов.
// ═══════════════════════════════════════════════════════════════════

/** Готовый object-URL зашифрованного медиа из памяти (или null). */
export function peekSecureMediaUrl(
  bucket: string,
  path?: string | null,
  nonce?: string | null,
): string | null {
  if (!path || !nonce) return null;
  return (
    secureMemory.get(secureContentKey(bucket, path, nonce)) ??
    // Fallback для старых v1-записей без nonce в ключе (прогреты hydrate'ом).
    legacyMemory.get(contentKey(bucket, path)) ??
    null
  );
}

/** Готовый object-URL/signed URL legacy-медиа из памяти (или null). */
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
  return legacyMemory.get(contentKey(bucket, path)) ?? null;
}

/**
 * Прогрев L0-кэша из SQLCipher при старте приложения: читаем сохранённые
 * blob'ы и создаём object-URL в памяти. После этого хуки получают аватарку
 * синхронно с первого рендера (без мигания и без сетевых запросов).
 */
let hydratePromise: Promise<void> | null = null;

export function primeMediaCache(): Promise<void> {
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      let entries = await listCacheEntriesWithPrefix(PERSIST_PREFIX);
      if (entries.length === 0) return;
      // Применяем лимиты (200 шт. / 40MB) ещё на старте: если БД разрослась,
      // вытесняем самые старые записи до прогрева L0.
      const initialTotal = entries.reduce(
        (sum, e) => sum + Math.max(0, e.size || 0),
        0,
      );
      if (
        entries.length > MAX_PERSIST_ENTRIES ||
        initialTotal > MAX_PERSIST_TOTAL_BYTES
      ) {
        await evictPersistedMedia();
        entries = await listCacheEntriesWithPrefix(PERSIST_PREFIX);
        if (entries.length === 0) return;
      }
      let hydrated = 0;
      const BATCH = 16;
      for (let i = 0; i < entries.length; i += BATCH) {
        const batch = entries.slice(i, i + BATCH);
        await Promise.all(
          batch.map(async (entry) => {
            const ck = entry.key.slice(PERSIST_PREFIX.length);
            if (!ck) return;
            if (secureMemory.has(ck) || legacyMemory.has(ck)) return;
            const raw = await cacheGetMediaBounded(entry.key);
            if (!raw) return;
            try {
              const parsed = JSON.parse(raw) as PersistedMedia;
              if (!parsed?.data || !parsed?.mime) return;
              const bytes = base64ToBytes(parsed.data);
              const blob = new Blob([bytes as unknown as BlobPart], {
                type: parsed.mime,
              });
              const url = URL.createObjectURL(blob);
              const hasNonce = Boolean(parsed.nonce) && ck.includes("#");
              if (hasNonce) {
                secureMemory.set(ck, url);
              } else {
                // legacy-запись либо старый v1-ключ без nonce.
                legacyMemory.set(ck, url);
              }
              hydrated++;
            } catch {
              /* битая запись — пропускаем */
            }
          }),
        );
      }
      if (hydrated > 0) {
        logMedia(`hit-persist hydrated=${hydrated} records (SQLCipher -> memory)`);
      }
    } catch (e) {
      console.warn("[MEDIA-CACHE] prime failed:", e);
    }
  })();
  return hydratePromise;
}

// ═══════════════════════════════════════════════════════════════════
// Батчинг signed-URL.
//
// Раньше каждая аватарка в списке/группе дергала createSignedUrl —
// на большой чат это сотни запросов подряд. Supabase умеет отдавать
// signed-URL пачкой (createSignedUrls), поэтому собираем запросы за
// короткое окно и отправляем одним вызовом на bucket.
// ═══════════════════════════════════════════════════════════════════

const SIGNED_BATCH_DELAY_MS = 40;
const SIGNED_BATCH_CHUNK = 100;

interface SignedBatch {
  paths: string[];
  waiters: Map<string, Array<(url: string | null) => void>>;
  timer: ReturnType<typeof setTimeout> | null;
}

const signedBatches = new Map<string, SignedBatch>();

function requestSignedUrl(bucket: string, path: string): Promise<string | null> {
  // Офлайн: не собираем батч, который всё равно упадёт. Компонент
  // перезапросит URL при следующем маунте/возврате сети.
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

  const paths = batch.paths;
  const urls = new Map<string, string | null>();

  for (let i = 0; i < paths.length; i += SIGNED_BATCH_CHUNK) {
    const chunk = paths.slice(i, i + SIGNED_BATCH_CHUNK);
    try {
      const { data, error } = await supabase.storage
        .from(bucket)
        .createSignedUrls(chunk, 60 * 60);
      if (!error && data) {
        for (const item of data as Array<{ path?: string; signedUrl?: string | null }>) {
          if (item?.path) urls.set(item.path, item.signedUrl ?? null);
        }
      }
    } catch {
      /* офлайн — все получат null и попробуют позже */
    }
  }

  for (const path of paths) {
    const list = batch.waiters.get(path) ?? [];
    const url = urls.get(path) ?? null;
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
 * Извлечь storage-путь из ПУБЛИЧНОГО URL Supabase Storage
 * (`.../storage/v1/object/public/<bucket>/<path>`).
 *
 * Нужно для LEGACY-медиа: до перехода на шифрование в БД сохранялись прямые
 * публичные ссылки. После того как bucket'ы стали приватными (0007), такие
 * ссылки отдают 400. Но объект в бакете остался — мы достаём путь и открываем
 * его через короткоживущий signed-URL (для незашифрованных legacy-файлов).
 *
 * Возвращает `null`, если URL не относится к этому bucket'у (внешняя ссылка
 * или другой бакет) — тогда вызывающий код использует `src` как есть.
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

/**
 * Инвалидировать закэшированный URL для signed-ссылки (например, <img>
 * получил onError после истечения часа). Следующий вызов loader'а запросит
 * свежий signed-URL / перекачает blob.
 */
export function invalidateSignedStorageUrl(bucket: string, url?: string | null): void {
  if (!url) return;
  if (url.startsWith("blob:") || url.startsWith("data:")) return;
  if (isAlreadySignedUrl(url)) expiredSignedUrls.add(url);
  const path = storageUrlToPath(bucket, url);
  if (!path) return;
  const key = contentKey(bucket, path);
  signedCache.delete(key);
  legacyMemory.delete(key);
  logMedia(`invalidated signed ${key}`);
}

/** Получить (или скачать+расшифровать) блоб-URL для зашифрованного медиа. */
export async function loadSecureMediaUrl(
  bucket: string,
  path: string,
  nonce: string | null | undefined,
  mime = "application/octet-stream",
): Promise<string | null> {
  if (!path || !isSecureEnvelope(nonce, "x")) return null;

  const key = secureContentKey(bucket, path, nonce as string);
  const resolved = secureMemory.get(key);
  if (resolved) {
    logMedia(`hit-memory secure ${key}`);
    return resolved;
  }

  const existing = cache.get(key);
  if (existing) return existing;

  const pending: Promise<string | null> = (async (): Promise<string | null> => {
    // 1. Офлайн-кэш: аватар уже расшифровывали ранее (новый ключ с nonce,
    //    fallback — старый v1-ключ без nonce).
    const persisted = await readPersistedMedia(
      bucket,
      [key, contentKey(bucket, path)],
      mime,
    );
    if (persisted) {
      secureMemory.set(key, persisted);
      return persisted;
    }

    // 2. Сеть: signed-URL (батчем) → байты → расшифровка в Rust.
    try {
      logMedia(`miss-network secure ${key}`);
      const signedUrl = await requestSignedUrl(bucket, path);
      if (!signedUrl) return null;

      const res = await fetch(signedUrl);
      if (!res.ok) return null;

      const encrypted = await encryptForDecrypt(await res.arrayBuffer());
      const blob = await decryptEnvelopeToBlob(nonce, encrypted, mime);
      const url = URL.createObjectURL(blob);
      secureMemory.set(key, url);
      // Дожидаемся записи, чтобы аватар не потерялся при закрытии приложения.
      await persistMediaBlob(bucket, key, blob, {
        path,
        nonce,
        mime: blob.type || mime,
      });
      return url;
    } catch {
      return secureMemory.get(key) ?? null;
    }
  })();

  cache.set(key, pending);
  void pending.then((url) => {
    // Неуспех НЕ кэшируем: иначе аватар останется пустым до перезапуска
    // (в т.ч. после возврата сети). Следующий маунт попробует снова.
    if (!url && cache.get(key) === pending) cache.delete(key);
  });
  return pending;
}

/** arrayBuffer зашифрованного блоба -> base64 (это поле data конверта). */
async function encryptForDecrypt(buf: ArrayBuffer): Promise<string> {
  return bytesToBase64(buf);
}

async function resolveLegacyStorageUrl(
  bucket: string,
  path: string,
): Promise<string | null> {
  const key = contentKey(bucket, path);
  const resolved = legacyMemory.get(key);
  if (resolved) {
    logMedia(`hit-memory legacy ${key}`);
    return resolved;
  }

  const existing = signedCache.get(key);
  if (existing) return existing;

  const pending: Promise<string | null> = (async (): Promise<string | null> => {
    // Офлайн-кэш: legacy-аватар уже скачивали ранее.
    const persisted = await readPersistedMedia(bucket, [key]);
    if (persisted) {
      legacyMemory.set(key, persisted);
      return persisted;
    }

    try {
      logMedia(`miss-network legacy ${key}`);
      const signedUrl = await requestSignedUrl(bucket, path);
      if (!signedUrl) return null;

      // Аватарки (включая legacy JPG >512KB) сохраняем байтами: всегда
      // делаем object-URL и персистим, НЕ отдаём signed-URL основным путём.
      if (PERSIST_BUCKETS.has(bucket)) {
        try {
          const res = await fetch(signedUrl);
          if (res.ok) {
            const blob = await res.blob();
            const objectUrl = URL.createObjectURL(blob);
            legacyMemory.set(key, objectUrl);
            await persistMediaBlob(bucket, key, blob, {
              path,
              nonce: null,
              mime: blob.type || "application/octet-stream",
            });
            return objectUrl;
          }
        } catch {
          /* не смогли скачать blob — отдадим signed-URL как fallback */
        }
      }

      return signedUrl;
    } catch {
      return legacyMemory.get(key) ?? null;
    }
  })();

  signedCache.set(key, pending);
  void pending.then((resolvedUrl) => {
    if (!resolvedUrl && signedCache.get(key) === pending) signedCache.delete(key);
  });
  return pending;
}

/**
 * Signed-URL для LEGACY-объекта по его публичной ссылке.
 *
 * Возвращает:
 *   • сам URL, если он уже signed (`/object/sign/...` или содержит `token=`);
 *   • object-URL/blob (для avatars — с персистом байтов) или короткоживущий
 *     signed-URL, если `url` — публичная ссылка на приватный bucket;
 *   • `null`, если URL внешний / не из этого bucket'а → вызывающий использует
 *     `src` напрямую.
 */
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

type HookState = { key: string; tick: number; url: string | null };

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
        ? contentKey(bucket, path)
        : alreadySigned
          ? url
          : null
      : null;

  const [state, setState] = useState<HookState>(() => ({
    key: key ?? "",
    tick: refreshTick,
    url: key ? peekSignedStorageUrl(bucket, url) : null,
  }));

  const peeked = key ? peekSignedStorageUrl(bucket, url) : null;
  const stateUrl =
    state.key === key && state.tick === refreshTick ? state.url : null;
  const result = peeked ?? stateUrl;

  useEffect(() => {
    if (!enabled || !url || !key) return;
    if (peeked) {
      logMedia(`hit-memory legacy ${key}`);
      return;
    }
    let cancelled = false;
    loadSignedStorageUrl(bucket, url).then((u) => {
      if (!cancelled && u) setState({ key, tick: refreshTick, url: u });
    });
    return () => {
      cancelled = true;
    };
  }, [bucket, url, enabled, key, peeked, refreshTick]);

  return result;
}

/** React-хук: возвращает blob-URL или null. */
export function useSecureMediaUrl(
  bucket: string,
  path: string | null | undefined,
  nonce: string | null | undefined,
  mime = "application/octet-stream",
  enabled = true,
  refreshTick = 0,
): string | null {
  const key =
    enabled && path && nonce
      ? secureContentKey(bucket, path, nonce)
      : null;

  const [state, setState] = useState<HookState>(() => ({
    key: key ?? "",
    tick: refreshTick,
    url: key ? peekSecureMediaUrl(bucket, path, nonce) : null,
  }));

  const peeked = key ? peekSecureMediaUrl(bucket, path, nonce) : null;
  const stateUrl =
    state.key === key && state.tick === refreshTick ? state.url : null;
  const url = peeked ?? stateUrl;

  useEffect(() => {
    if (!enabled || !path || !nonce || !key) return;
    if (peeked) {
      logMedia(`hit-memory secure ${key}`);
      return;
    }
    let cancelled = false;
    loadSecureMediaUrl(bucket, path, nonce, mime).then((u) => {
      if (!cancelled && u) setState({ key, tick: refreshTick, url: u });
    });
    return () => {
      cancelled = true;
    };
    // mime/не-enable-флаги менять на лету не будем
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bucket, path, nonce, enabled, key, peeked, refreshTick]);

  return url;
}

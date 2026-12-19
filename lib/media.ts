"use client";

import { invoke } from "@tauri-apps/api/core";
import { supabase, ensureSupabaseSessionFresh } from "@/lib/supabase";

/**
 * Shield Media — единый слой шифрования и сжатия медиа.
 *
 * Поток загрузки:
 *   1. Фронтенд (опционально) сжимает картинку canvas'ом (аватар -> WebP ~Q82).
 *   2. Байты передаются в Rust `media_encrypt` (AES-256-GCM, ключ из E2EE-сида).
 *   3. Зашифрованный конверт заливается в ПРИВАТНЫЙ bucket (публичная ссылка
 *      больше не используется).
 *
 * Поток отображения:
 *   1. `loadSecureMediaUrl(bucket, path, mime)` берёт короткоживущий signed-URL.
 *   2. Скачивает зашифрованные байты, отдаёт в Rust `media_decrypt`.
 *   3. Из расшифрованных байт делает object-URL (blob:) и кэширует.
 *
 * Прямая ссылка на блоб в браузере бесполезна — это AES-GCM шифротекст,
 * расшифровать который умеет только приложение (ключ не покидает Rust).
 */

/** ArrayBuffer -> base64 (без блока на больших файлах, для < ~8 МБ). */
export function bytesToBase64(bytes: Uint8Array<ArrayBuffer> | ArrayBuffer): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      u8.subarray(i, i + CHUNK) as unknown as number[],
    );
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

export function isSecureEnvelope(nonce?: string | null, data?: string | null): boolean {
  return typeof nonce === "string" && typeof data === "string" && nonce.length > 0 && data.length > 0;
}

export interface MediaEnvelope {
  nonce: string;
  data: string;
}

/** Зашифровать произвольный Blob через Rust media_encrypt (LEGACY v1). */
export async function encryptBlob(blob: Blob): Promise<MediaEnvelope> {
  const keyOk = await ensureMediaKeyReady();
  if (!keyOk) {
    throw new Error(
      "Медиа-ключ не загружен. Войди в аккаунт заново или восстанови E2EE по мнемонике.",
    );
  }
  const buf = await blob.arrayBuffer();
  const plaintextB64 = bytesToBase64(buf);
  const env = await invoke<MediaEnvelope>("media_encrypt", {
    plaintextB64,
  });
  if (!isSecureEnvelope(env.nonce, env.data)) {
    throw new Error("media_encrypt вернул пустой конверт (ключ не загружен?)");
  }
  return env;
}

/** Расшифровать конверт через Rust media_decrypt -> Blob (LEGACY v1). */
export async function decryptEnvelopeToBlob(
  nonce: string | null | undefined,
  data: string,
  mime = "application/octet-stream",
): Promise<Blob> {
  if (!nonce || !data) throw new Error("Пустой конверт медиа");
  const plaintextB64 = await invoke<string>("media_decrypt", { nonce, data });
  return new Blob([base64ToBytes(plaintextB64) as unknown as BlobPart], { type: mime });
}

/** Доступен ли медиа-ключ (E2EE-сид загружен). */
export async function mediaKeyReady(): Promise<boolean> {
  try {
    return await invoke<boolean>("media_key_status");
  } catch {
    return false;
  }
}

/**
 * Гарантировать готовность медиа-ключа (E2EE-сид загружен в Rust KeyStore).
 * Медиа-ключ = HKDF(E2EE seed), поэтому без восстановленного сида шифрование
 * медиа невозможно. Если ключа нет — пробуем device-bound restore (как при
 * старте приложения). Возвращает `false`, если восстановить не удалось
 * (нет сохранённого ключа / сменилось железо / запуск вне Tauri).
 */
export async function ensureMediaKeyReady(): Promise<boolean> {
  try {
    if (await invoke<boolean>("media_key_status")) return true;
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    if (userId) {
      try {
        await invoke("crypto_restore_key", { userId });
      } catch (e) {
        console.warn("[MEDIA] key restore failed:", e);
      }
    }
    return await invoke<boolean>("media_key_status");
  } catch {
    return false;
  }
}

/**
 * Сжать изображение canvas'ом как в Telegram: ресайз под maxSize, WebP ~quality.
 * Легко, без артефактов. Если WebP недоступен — JPEG. Не-картинки не трогаем.
 */
export async function compressImage(
  file: Blob,
  opts: { maxSize?: number; quality?: number; format?: string } = {},
): Promise<Blob> {
  const { maxSize = 1280, quality = 0.82, format = "image/webp" } = opts;
  if (!file.type.startsWith("image/")) return file;

  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = src;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Не удалось прочитать изображение"));
    });

    const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, w, h);

    try {
      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), format, quality);
      });
      if (blob) return blob;
      const fallback = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.85);
      });
      return fallback || file;
    } catch {
      return file;
    }
  } finally {
    URL.revokeObjectURL(src);
  }
}

/** Сжатие аватара: меньше 512px не увеличиваем, WebP Q82 (не "говно", но легко). */
export async function compressAvatar(file: Blob): Promise<Blob> {
  return compressImage(file, { maxSize: 512, quality: 0.82, format: "image/webp" });
}

/**
 * Загрузить медиа одним шагом: [сжать] -> зашифровать -> upload в приватный bucket.
 * LEGACY v1 (используется для треков/обложек/старых сообщений, НЕ для аватаров).
 */
export async function uploadShieldedMedia(
  bucket: string,
  path: string,
  file: Blob,
  opts: { compress?: boolean; maxSize?: number } = {},
): Promise<{ storagePath: string; mime: string; nonce?: string }> {
  const byteSource = opts.compress
    ? await compressImage(file, { maxSize: opts.maxSize })
    : file;
  const env = await encryptBlob(byteSource);

  await supabase.storage
    .from(bucket)
    .upload(path, new Blob([base64ToBytes(env.data) as unknown as BlobPart], { type: "application/octet-stream" }), {
      upsert: true,
      contentType: "application/octet-stream",
    });

  return { storagePath: path, mime: byteSource.type || "application/octet-stream", nonce: env.nonce };
}
// ═══════════════════════════════════════════════════════════════════
// Shield Media v2 (актуальный формат аватаров)
//
//   • DEK случайный на версию файла (не зависит от E2EE-сида).
//   • Заголовок ECH2 + AES-256-GCM с AAD из заголовка и path.
//   • DEK обёрнут под ключ сервиса; для чтения клиент создаёт одноразовую
//     X25519-пару в Rust, Edge Function `release-media-key` возвращает DEK,
//     запечатанный под неё, а расшифровка и сверка заголовка идут в Rust.
// ═══════════════════════════════════════════════════════════════════

export type MediaScope = "profile" | "group";

/** Полные метаданные версии v2 (из commit_avatar_update / get_avatar_media_meta). */
export interface ShieldMediaV2Meta {
  scope: MediaScope;
  targetId: string;
  mediaId: string;
  keyId: string;
  version: number;
  path: string;
  bucket: string;
  nonce: string;
  mime: string;
  algorithm: string;
  format?: number;
}

export type MediaV2ErrorKind =
  | "auth"
  | "denied"
  | "stale"
  | "network"
  | "corrupted"
  | "unknown";

export class MediaV2Error extends Error {
  kind: MediaV2ErrorKind;
  status?: number;
  constructor(kind: MediaV2ErrorKind, message: string, status?: number) {
    super(message);
    this.name = "MediaV2Error";
    this.kind = kind;
    this.status = status;
  }
}

export function isMediaV2Error(e: unknown): e is MediaV2Error {
  return e instanceof MediaV2Error;
}

export interface EncryptMediaV2Input {
  scope: MediaScope;
  targetId: string;
  mediaId: string;
  keyId: string;
  version: number;
  path: string;
  mime: string;
  wrapPubB64: string;
  wrapKeyId: string;
}

export interface EncryptMediaV2Result {
  file: Uint8Array<ArrayBuffer>;
  wrappedDek: string;
  wrapKeyId: string;
  nonce: string;
  algorithm: string;
}

/** Зашифровать blob в Shield Media v2 (случайный DEK; E2EE-сид не нужен). */
export async function encryptMediaV2(
  blob: Blob,
  input: EncryptMediaV2Input,
): Promise<EncryptMediaV2Result> {
  const plaintextB64 = bytesToBase64(await blob.arrayBuffer());
  const res = await invoke<{
    file_b64: string;
    wrapped_dek: string;
    wrap_key_id: string;
    nonce: string;
    algorithm: string;
  }>("media_encrypt_v2", {
    plaintextB64,
    scope: input.scope,
    targetId: input.targetId,
    mediaId: input.mediaId,
    keyId: input.keyId,
    version: input.version,
    path: input.path,
    mime: input.mime,
    wrapPubB64: input.wrapPubB64,
    wrapKeyId: input.wrapKeyId,
  });
  if (!res?.file_b64 || !res?.wrapped_dek || !res?.nonce) {
    throw new MediaV2Error("unknown", "media_encrypt_v2 вернул пустой результат");
  }
  return {
    file: base64ToBytes(res.file_b64),
    wrappedDek: res.wrapped_dek,
    wrapKeyId: res.wrap_key_id || input.wrapKeyId,
    nonce: res.nonce,
    algorithm: res.algorithm || "AES-256-GCM",
  };
}

export async function sha256Hex(data: Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined;
  if (!subtle) {
    // Fallback только для очень старых окружений без WebCrypto.
    let hash = 2166136261;
    for (let i = 0; i < bytes.length; i++) {
      hash ^= bytes[i];
      hash = Math.imul(hash, 16777619);
    }
    return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}-${bytes.byteLength}`;
  }
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes as unknown as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface MediaKeyRequest {
  requestId: string;
  publicKey: string;
}

/** Создать одноразовую X25519-пару для запроса DEK (живёт в Rust). */
export async function createMediaKeyRequest(): Promise<MediaKeyRequest> {
  const res = await invoke<{ request_id: string; public_key: string }>(
    "media_key_request_create",
  );
  if (!res?.request_id || !res?.public_key) {
    throw new MediaV2Error("unknown", "media_key_request_create: пустой ответ");
  }
  return { requestId: res.request_id, publicKey: res.public_key };
}

export async function cancelMediaKeyRequest(requestId: string): Promise<void> {
  try {
    await invoke("media_key_request_cancel", { requestId });
  } catch {
    /* ignore */
  }
}

async function readFunctionError(error: unknown): Promise<{
  status?: number;
  code?: string;
  message: string;
}> {
  const err = error as {
    message?: string;
    status?: number;
    context?: { status?: number; json?: () => Promise<unknown> };
  };
  let message = String(err?.message ?? "");
  let code: string | undefined;
  try {
    const body = (await err?.context?.json?.()) as {
      error?: string;
      code?: string;
    } | null;
    if (body?.error) message = body.error;
    if (body?.code) code = body.code;
  } catch {
    /* тело уже прочитано или не JSON */
  }
  return { status: err?.status ?? err?.context?.status, code, message };
}

function errorKindFromStatus(message: string, status?: number, code?: string): MediaV2ErrorKind {
  if (code === "denied") return "denied";
  if (code === "stale") return "stale";
  if (status === 401) return "auth";
  if (status === 403) return "denied";
  if (status === 404 || status === 409) return "stale";
  if (/not a group member|not allowed|forbidden/i.test(message)) return "denied";
  if (/not active|not the current version|not found/i.test(message)) return "stale";
  if (/Failed to fetch|NetworkError|network|load failed|offline/i.test(message)) return "network";
  return "unknown";
}

interface ReleaseResponse {
  key_id: string;
  media_id: string;
  scope: string;
  target_id: string;
  version: number;
  bucket: string;
  path: string;
  nonce: string;
  mime: string;
  algorithm: string;
  sealed_eph_pub: string;
  sealed_nonce: string;
  sealed_ciphertext: string;
}

async function requestReleasedKey(
  meta: ShieldMediaV2Meta,
  clientPublicKey: string,
): Promise<ReleaseResponse> {
  const body = {
    scope: meta.scope,
    target_id: meta.targetId,
    key_id: meta.keyId,
    client_public_key: clientPublicKey,
  };
  let { data, error } = await supabase.functions.invoke("release-media-key", { body });
  if (error) {
    const first = await readFunctionError(error);
    if (first.status === 401) {
      try {
        await ensureSupabaseSessionFresh();
      } catch {
        throw new MediaV2Error("auth", "Сессия истекла", 401);
      }
      ({ data, error } = await supabase.functions.invoke("release-media-key", { body }));
      if (error) {
        const second = await readFunctionError(error);
        throw new MediaV2Error(
          errorKindFromStatus(second.message, second.status, second.code),
          second.message || "Не удалось получить ключ медиа",
          second.status,
        );
      }
    } else {
      throw new MediaV2Error(
        errorKindFromStatus(first.message, first.status, first.code),
        first.message || "Не удалось получить ключ медиа",
        first.status,
      );
    }
  }
  const rel = data as ReleaseResponse | null;
  if (!rel?.sealed_ciphertext || !rel?.sealed_eph_pub || !rel?.sealed_nonce) {
    throw new MediaV2Error("unknown", "release-media-key вернул неполный ответ");
  }
  // Сервер обязан вернуть ровно запрошенную актуальную версию.
  if (
    String(rel.scope) !== meta.scope ||
    String(rel.target_id) !== meta.targetId ||
    String(rel.key_id) !== meta.keyId ||
    String(rel.media_id) !== meta.mediaId ||
    Number(rel.version) !== Number(meta.version) ||
    String(rel.path) !== meta.path ||
    String(rel.nonce) !== meta.nonce ||
    String(rel.mime) !== meta.mime
  ) {
    throw new MediaV2Error("stale", "Версия аватара устарела");
  }
  return rel;
}

/**
 * Получить DEK с сервера под одноразовую пару клиента и расшифровать файл v2
 * в Rust (сверка заголовка с метаданными БД до расшифровки).
 */
export async function decryptMediaV2(opts: {
  meta: ShieldMediaV2Meta;
  fileBytes: Uint8Array | ArrayBuffer;
  /** Уже созданный запрос ключа (если нужно переиспользовать). */
  keyRequest?: MediaKeyRequest;
}): Promise<{ blob: Blob; sha256: string; mime: string }> {
  const { meta } = opts;
  const keyReq = opts.keyRequest ?? (await createMediaKeyRequest());
  let released: ReleaseResponse;
  try {
    released = await requestReleasedKey(meta, keyReq.publicKey);
  } catch (e) {
    await cancelMediaKeyRequest(keyReq.requestId);
    throw e;
  }

  const bytesForB64 =
    opts.fileBytes instanceof Uint8Array
      ? (opts.fileBytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(opts.fileBytes);
  const fileB64 = bytesToBase64(bytesForB64);
  let res: { plaintext_b64: string; mime: string; sha256: string };
  try {
    res = await invoke("media_decrypt_v2", {
      requestId: keyReq.requestId,
      sealedEphPub: released.sealed_eph_pub,
      sealedNonce: released.sealed_nonce,
      sealedCiphertext: released.sealed_ciphertext,
      fileB64,
      scope: meta.scope,
      targetId: meta.targetId,
      mediaId: meta.mediaId,
      keyId: meta.keyId,
      version: meta.version,
      path: meta.path,
      nonce: meta.nonce,
      mime: meta.mime,
    });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e ?? "");
    if (/header_mismatch/i.test(msg)) {
      throw new MediaV2Error("stale", msg);
    }
    if (/corrupted|decrypt_failed|права|tampered|wrong key/i.test(msg)) {
      throw new MediaV2Error("corrupted", msg);
    }
    throw new MediaV2Error("unknown", msg || "Ошибка расшифровки медиа");
  }

  if (!res?.plaintext_b64) {
    throw new MediaV2Error("corrupted", "media_decrypt_v2 вернул пустой результат");
  }
  const bytes = base64ToBytes(res.plaintext_b64);
  const actualHash = await sha256Hex(bytes);
  if (res.sha256 && res.sha256.toLowerCase() !== actualHash.toLowerCase()) {
    throw new MediaV2Error("corrupted", "SHA-256 расшифрованных байтов не совпал");
  }
  const mime = res.mime || meta.mime || "application/octet-stream";
  return {
    blob: new Blob([bytes as unknown as BlobPart], { type: mime }),
    sha256: actualHash,
    mime,
  };
}

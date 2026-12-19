"use client";

/**
 * Единый сервис загрузки аватаров (Shield Media v2) для профилей и групп.
 *
 * Поток: сжатие → begin_avatar_update (резерв версии/mediaId/пути) →
 * шифрование v2 в Rust → upload нового объекта без upsert → регистрация
 * wrapped DEK (Edge Function) → commit_avatar_update одной транзакцией.
 * Возвращает только авторитетные серверные метаданные версии.
 */

import { supabase } from "@/lib/supabase";
import {
  compressAvatar,
  encryptMediaV2,
  type MediaScope,
  type ShieldMediaV2Meta,
} from "@/lib/media";

export interface BeginAvatarUpdateResult {
  scope: MediaScope;
  targetId: string;
  mediaId: string;
  keyId: string;
  version: number;
  path: string;
  bucket: string;
  wrapKeyId: string;
  wrapPublicKey: string;
  algorithm: string;
}

function asNumber(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : v == null ? fallback : String(v);
}

/**
 * Нормализовать ответ RPC (snake_case) в ShieldMediaV2Meta.
 * Возвращает null для v1/пустой версии.
 */
export function normalizeAvatarMediaMeta(raw: unknown): ShieldMediaV2Meta | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const format = asNumber(r.format ?? r.avatar_format, 0);
  const version = asNumber(r.version ?? r.avatar_version, 0);
  const scope = str(r.scope);
  const targetId = str(r.target_id ?? r.targetId ?? r.id);
  const mediaId = str(r.media_id ?? r.avatar_media_id ?? r.mediaId);
  const keyId = str(r.key_id ?? r.avatar_key_id ?? r.keyId);
  const path = str(r.avatar_storage_path ?? r.path);
  const nonce = str(r.avatar_nonce ?? r.nonce);
  const mime = str(r.avatar_mime ?? r.mime);
  if (format !== 2 || version <= 0 || !mediaId || !keyId || !path || !nonce || !mime) {
    return null;
  }
  if (scope !== "profile" && scope !== "group") return null;
  if (!targetId) return null;
  return {
    scope,
    targetId,
    mediaId,
    keyId,
    version,
    path,
    bucket: str(r.bucket, "avatars") || "avatars",
    nonce,
    mime,
    algorithm: str(r.algorithm, "AES-256-GCM") || "AES-256-GCM",
    format: 2,
  };
}

/** Построить v2-метаданные из строки profiles (или похожего объекта). */
export function avatarMetaFromProfileRow(row: {
  id?: string | null;
  avatar_version?: number | string | null;
  avatar_media_id?: string | null;
  avatar_key_id?: string | null;
  avatar_format?: number | string | null;
  avatar_storage_path?: string | null;
  avatar_nonce?: string | null;
  avatar_mime?: string | null;
} | null | undefined): ShieldMediaV2Meta | null {
  if (!row?.id) return null;
  if (asNumber(row.avatar_format, 1) !== 2) return null;
  return normalizeAvatarMediaMeta({
    scope: "profile",
    target_id: row.id,
    version: row.avatar_version,
    media_id: row.avatar_media_id,
    key_id: row.avatar_key_id,
    path: row.avatar_storage_path,
    nonce: row.avatar_nonce,
    mime: row.avatar_mime,
    format: 2,
  });
}

/** Построить v2-метаданные группы из строки groups + расшифрованных метаданных. */
export function avatarMetaFromGroupRow(
  groupRow: {
    id?: string | null;
    avatar_version?: number | string | null;
    avatar_media_id?: string | null;
    avatar_key_id?: string | null;
    avatar_format?: number | string | null;
  } | null | undefined,
  meta: {
    avatar_url?: string | null;
    avatar_nonce?: string | null;
    avatar_mime?: string | null;
  } | null | undefined,
): ShieldMediaV2Meta | null {
  if (!groupRow?.id || !meta) return null;
  if (asNumber(groupRow.avatar_format, 1) !== 2) return null;
  const path = str(meta.avatar_url);
  const nonce = str(meta.avatar_nonce);
  if (!path || !nonce) return null;
  return normalizeAvatarMediaMeta({
    scope: "group",
    target_id: groupRow.id,
    version: groupRow.avatar_version,
    media_id: groupRow.avatar_media_id,
    key_id: groupRow.avatar_key_id,
    path,
    nonce,
    mime: str(meta.avatar_mime, "image/webp") || "image/webp",
    format: 2,
  });
}

function beginResult(raw: any): BeginAvatarUpdateResult {
  if (!raw || typeof raw !== "object") {
    throw new Error("begin_avatar_update вернул пустой ответ");
  }
  return {
    scope: raw.scope === "group" ? "group" : "profile",
    targetId: str(raw.target_id),
    mediaId: str(raw.media_id),
    keyId: str(raw.key_id),
    version: asNumber(raw.version),
    path: str(raw.path),
    bucket: str(raw.bucket, "avatars") || "avatars",
    wrapKeyId: str(raw.wrap_key_id),
    wrapPublicKey: str(raw.wrap_public_key),
    algorithm: str(raw.algorithm, "AES-256-GCM") || "AES-256-GCM",
  };
}

/** 1. Зарезервировать монотонную версию + mediaId + immutable path. */
export async function beginAvatarUpdate(
  scope: MediaScope,
  targetId: string,
): Promise<BeginAvatarUpdateResult> {
  const { data, error } = await supabase.rpc("begin_avatar_update", {
    p_scope: scope,
    p_target_id: targetId,
  });
  if (error) throw new Error(error.message || "Не удалось начать обновление аватара");
  const res = beginResult(data);
  if (!res.mediaId || !res.keyId || !res.path || !res.wrapPublicKey || !res.wrapKeyId) {
    throw new Error("Сервер не настроен для Shield Media v2 (нет активного ключа обёртки)");
  }
  return res;
}

/** 2. Залить шифротекст НОВЫМ объектом (без upsert) по immutable-пути. */
export async function uploadAvatarCiphertextImmutable(
  bucket: string,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const blob = new Blob([bytes as unknown as BlobPart], {
    type: "application/octet-stream",
  });
  // Короткоживущий signed upload URL на новый объект.
  let signedError: unknown = null;
  try {
    const { data, error } = await supabase.storage
      .from(bucket)
      .createSignedUploadUrl(path);
    if (error || !data?.token) {
      signedError = error ?? new Error("createSignedUploadUrl: пустой токен");
    } else {
      const { error: upErr } = await supabase.storage
        .from(bucket)
        .uploadToSignedUrl(path, data.token, blob, {
          contentType: "application/octet-stream",
          // immutable-путь: версия никогда не перезаписывается, поэтому
          // объект можно кэшировать максимально долго.
          cacheControl: "31536000",
        });
      if (upErr) throw upErr;
      return;
    }
  } catch (e) {
    signedError = e;
  }

  // Fallback: прямой upload без upsert (та же RLS-политика bucket'а).
  const { error } = await supabase.storage.from(bucket).upload(path, blob, {
    upsert: false,
    contentType: "application/octet-stream",
    cacheControl: "31536000",
  });
  if (error) {
    const msg = (error as { message?: string })?.message ?? String(error);
    if (/exists|duplicate/i.test(msg)) {
      throw new Error("Объект аватара уже существует — повторите попытку");
    }
    throw new Error(
      `Не удалось загрузить аватар: ${msg}${signedError ? "" : ""}`,
    );
  }
}

/** 3. Зарегистрировать wrapped DEK для draft через Edge Function. */
export async function registerMediaKeyDraft(input: {
  keyId: string;
  mediaId: string;
  wrappedDek: string;
  wrapKeyId: string;
  nonce: string;
  mime: string;
}): Promise<void> {
  const { data, error } = await supabase.functions.invoke("register-media-key", {
    body: {
      key_id: input.keyId,
      media_id: input.mediaId,
      wrapped_dek: input.wrappedDek,
      wrap_key_id: input.wrapKeyId,
      nonce: input.nonce,
      mime: input.mime,
      wrap_format: 1,
    },
  });
  if (error) {
    let msg = String((error as { message?: string })?.message ?? error);
    try {
      const err = error as { context?: { json?: () => Promise<unknown> } };
      const body = await err?.context?.json?.();
      const m = (body as { error?: string } | null)?.error;
      if (m) msg = m;
    } catch {
      /* ignore */
    }
    throw new Error(msg || "Не удалось зарегистрировать ключ аватара");
  }
  if ((data as { ok?: boolean } | null)?.ok === false) {
    throw new Error("Регистрация ключа аватара отклонена сервером");
  }
}

export interface GroupCommitSealedMetadata {
  encryptedMetadata: string;
  metadataNonce: string;
  senderPub?: string | null;
}

export interface UploadAvatarV2Options {
  scope: MediaScope;
  targetId: string;
  file: Blob;
  /** Для групп: запечатать метаданные с path/nonce/mime новой версии. */
  prepareGroupCommit?: (info: {
    path: string;
    nonce: string;
    mime: string;
    version: number;
    mediaId: string;
    keyId: string;
  }) => Promise<GroupCommitSealedMetadata>;
  onProgress?: (stage: "compress" | "encrypt" | "upload" | "register" | "commit") => void;
}

/**
 * Полный цикл публикации нового аватара. Возвращает серверные метаданные
 * версии v2 (их нужно применить к UI/кэшам как авторитетные).
 */
export async function uploadAvatarV2(
  opts: UploadAvatarV2Options,
): Promise<ShieldMediaV2Meta> {
  const { scope, targetId, file, onProgress } = opts;
  if (!targetId) throw new Error("Не указан владелец аватара");

  onProgress?.("compress");
  const compressed = await compressAvatar(file);
  const mime = compressed.type || "image/webp";

  onProgress?.("encrypt");
  const draft = await beginAvatarUpdate(scope, targetId);
  const bucket = draft.bucket || "avatars";
  const encrypted = await encryptMediaV2(compressed, {
    scope,
    targetId,
    mediaId: draft.mediaId,
    keyId: draft.keyId,
    version: draft.version,
    path: draft.path,
    mime,
    wrapPubB64: draft.wrapPublicKey,
    wrapKeyId: draft.wrapKeyId,
  });

  onProgress?.("upload");
  await uploadAvatarCiphertextImmutable(bucket, draft.path, encrypted.file);

  onProgress?.("register");
  await registerMediaKeyDraft({
    keyId: draft.keyId,
    mediaId: draft.mediaId,
    wrappedDek: encrypted.wrappedDek,
    wrapKeyId: encrypted.wrapKeyId,
    nonce: encrypted.nonce,
    mime,
  });

  let sealed: GroupCommitSealedMetadata | null = null;
  if (scope === "group") {
    if (!opts.prepareGroupCommit) {
      throw new Error("Для группы нужны запечатанные метаданные (prepareGroupCommit)");
    }
    sealed = await opts.prepareGroupCommit({
      path: draft.path,
      nonce: encrypted.nonce,
      mime,
      version: draft.version,
      mediaId: draft.mediaId,
      keyId: draft.keyId,
    });
  }

  onProgress?.("commit");
  const { data, error } = await supabase.rpc("commit_avatar_update", {
    p_scope: scope,
    p_target_id: targetId,
    p_media_id: draft.mediaId,
    p_encrypted_metadata: sealed?.encryptedMetadata ?? null,
    p_metadata_nonce: sealed?.metadataNonce ?? null,
    p_sender_pub: sealed?.senderPub ?? null,
  });
  if (error) throw new Error(error.message || "Не удалось опубликовать аватар");

  const committed = normalizeAvatarMediaMeta(data);
  const result: ShieldMediaV2Meta = committed ?? {
    // Fallback: ответ RPC мог быть без части полей — собираем из draft.
    scope,
    targetId,
    mediaId: draft.mediaId,
    keyId: draft.keyId,
    version: draft.version,
    path: draft.path,
    bucket,
    nonce: encrypted.nonce,
    mime,
    algorithm: draft.algorithm || "AES-256-GCM",
    format: 2,
  };

  if (
    result.mediaId !== draft.mediaId ||
    result.keyId !== draft.keyId ||
    result.version !== draft.version ||
    result.path !== draft.path
  ) {
    throw new Error("Сервер вернул неожиданные метаданные аватара");
  }

  // Локальный commit: старые версии больше не должны показываться/читаться.
  // Освобождаем их blob: URL и SQLCipher-записи до того, как UI применит
  // авторитетные метаданные нового файла.
  try {
    const { invalidateAvatarMediaCache } = await import(
      "@/hooks/echo/use-secure-media"
    );
    await invalidateAvatarMediaCache(scope, targetId, result.version);
  } catch (e) {
    console.warn("[AVATAR] invalidate previous versions failed:", e);
  }

  return result;
}

/** Перечитать актуальные серверные метаданные аватара (RPC get_avatar_media_meta). */
export async function fetchAvatarMediaMeta(
  scope: MediaScope,
  targetId: string,
): Promise<ShieldMediaV2Meta | null> {
  const { data, error } = await supabase.rpc("get_avatar_media_meta", {
    p_scope: scope,
    p_target_id: targetId,
  });
  if (error) throw new Error(error.message || "Не удалось получить метаданные аватара");
  return normalizeAvatarMediaMeta(data);
}

/** Человекочитаемые ошибки RPC аватаров. */
export function avatarErrorMessage(error: unknown, fallback = "Не удалось обновить аватар"): string {
  const msg = String((error as { message?: string })?.message ?? error ?? "");
  if (/Требуется обновление/i.test(msg)) return "Требуется обновление приложения";
  if (/not authenticated/i.test(msg)) return "Нужно войти в аккаунт";
  if (/only profile owner/i.test(msg)) return "Менять аватар профиля может только владелец";
  if (/only group owner or admin/i.test(msg)) return "Это может сделать только владелец или админ";
  if (/stale avatar draft/i.test(msg)) return "Эта версия аватара устарела — попробуйте ещё раз";
  if (/no active media wrap key/i.test(msg)) return "Сервер ещё не настроен для обновления аватаров";
  if (/writes are disabled/i.test(msg)) return "Обновление аватаров временно отключено";
  return msg || fallback;
}

/**
 * Достать байты старого v1/незашифрованного аватара для ленивого перевода
 * владельцем в v2. Работает только если доступен старый ключ (v1) или
 * signed-URL (незашифрованная публичная ссылка приватного bucket'а).
 */
export async function recoverLegacyAvatarBlob(opts: {
  bucket: string;
  path?: string | null;
  nonce?: string | null;
  mime?: string | null;
  src?: string | null;
}): Promise<Blob | null> {
  try {
    const { loadSecureMediaUrl, loadSignedStorageUrl } = await import(
      "@/hooks/echo/use-secure-media"
    );
    let url: string | null = null;
    if (opts.path && opts.nonce) {
      // Зашифрованный legacy v1: только расшифровка старым ключом. Нельзя
      // подменять неудачу скачиванием src — там лежит тот же шифротекст.
      url = await loadSecureMediaUrl(
        opts.bucket,
        opts.path,
        opts.nonce,
        opts.mime || "image/webp",
      );
    } else if (opts.src) {
      // Старый незашифрованный аватар из приватного bucket — signed URL.
      url = await loadSignedStorageUrl(opts.bucket, opts.src);
    }
    if (!url) return null;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return blob.size > 0 ? blob : null;
  } catch (e) {
    console.warn("[AVATAR] legacy avatar recovery failed:", e);
    return null;
  }
}

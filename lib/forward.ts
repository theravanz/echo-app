"use client";

/**
 * Forward публичного поста канала в E2E-чат.
 *
 * Публичный контент канала НЕ попадает в `messages` как есть: текст
 * шифруется ключом целевого чата (DM — NaCl box через Rust, группа —
 * AES-GCM с `msg_key_0`), а каждое медиа скачивается из публичного
 * `channel-media`, шифруется заново и загружается в ПРИВАТНЫЙ bucket
 * `files` с новым `nonce`. Исходный пост канала не изменяется.
 *
 * E2E-пайплайн каналов не касается: здесь E2E применяется только к
 * целевому чату, канальный путь (`channel-api`, `channel-*`) крипто-слой
 * не импортирует.
 */

import { supabase } from "@/lib/supabase";
import {
  channelMediaUrl,
  getChannelClient,
  type Channel,
  type ChannelMedia,
  type ChannelPost,
} from "@/lib/channel-api";
import { encodeForwardedContent } from "@/lib/forward-meta";
import {
  MAX_FILE_BYTES,
  encryptFilePayload,
  makeFileMeta,
  uploadFileCipher,
  type FileMeta,
} from "@/lib/files";
import { encryptAndUploadGroupFile } from "@/lib/group-upload";
import type { Chat, UserProfile } from "@/hooks/echo/types";

export interface ChannelForwardDeps {
  post: ChannelPost;
  channel: Channel;
  targetChat: Chat;
  user: UserProfile;
  encryptMessage: (
    text: string,
    recipientId: string,
  ) => Promise<{ content: string; nonce: string } | null>;
  /** Прогресс перешифрования медиа: (готово, всего). */
  onMediaProgress?: (done: number, total: number) => void;
}

export interface ChannelForwardResult {
  /** id текстового сообщения с конвертом пересылки (подпись рендерит пузырь). */
  messageId: string;
  /** id сообщений с перешифрованными вложениями. */
  mediaMessageIds: string[];
  /** Сколько медиа перешифровано и загружено в приватный bucket. */
  mediaCount: number;
  /** Сколько медиа пришлось пропустить (битые/пустые объекты). */
  skippedMedia: number;
}

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/wav": ".wav",
  "application/pdf": ".pdf",
};

function extensionFor(mime: string): string {
  const clean = (mime || "").split(";")[0].trim().toLowerCase();
  if (EXT_BY_MIME[clean]) return EXT_BY_MIME[clean];
  const sub = clean.split("/")[1]?.replace(/[^a-z0-9]+/g, "");
  return sub ? `.${sub.slice(0, 8)}` : ".bin";
}

/**
 * Безопасный plaintext для E2E-сообщения (без HTML и без публичных URL).
 *
 * Заголовок «Переслано от …» не вшиваем в тело: он едет отдельным
 * мета-конвертом (см. lib/forward-meta.ts), чтобы пузырь мог нарисовать
 * подпись и кликабельное имя канала, а тело осталось чистым текстом поста.
 */
export function buildChannelForwardText(post: ChannelPost, channel: Channel): string {
  const mediaCount = post.media?.length ?? 0;
  const body =
    post.content.trim() ||
    (mediaCount > 0 ? `📎 Вложений: ${mediaCount}` : "");

  return encodeForwardedContent(
    {
      kind: "channel",
      id: channel.id,
      name: channel.name,
      username: channel.username,
      post_seq: post.seq_id,
    },
    body,
  );
}

/** Расширение/имя файла для вложения: сохраняем оригинальное, если оно есть. */
function mediaFileName(media: ChannelMedia, post: ChannelPost): string {
  const base = (media.path || "").split("/").filter(Boolean).pop();
  if (base) {
    return base.includes(".") ? base : `${base}${extensionFor(media.mime)}`;
  }
  return `channel-${post.channel_id.slice(0, 8)}-${post.seq_id}${extensionFor(media.mime)}`;
}

/** URL для скачивания: публичный `channel-media`, fallback — signed URL. */
async function downloadMediaBytes(media: ChannelMedia): Promise<Uint8Array> {
  const urls: string[] = [];
  const publicUrl = channelMediaUrl(media);
  if (publicUrl) urls.push(publicUrl);

  if (media.bucket && media.path) {
    try {
      const { data, error } = await supabase.storage
        .from(media.bucket)
        .createSignedUrl(media.path, 600);
      if (!error && data?.signedUrl && !urls.includes(data.signedUrl)) {
        urls.push(data.signedUrl);
      }
    } catch {
      /* public URL is enough for channel media */
    }
  }

  if (urls.length === 0) {
    throw new Error("Не удалось получить ссылку на медиа канала");
  }

  let lastError: unknown = null;
  for (const url of urls) {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        lastError = new Error(`Скачивание медиа: ${response.status}`);
        continue;
      }
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Не удалось скачать медиа канала");
}

/**
 * Перешифровать медиа канала под целевой чат.
 *
 * DM — `encryptFilePayload` (NaCl box, v:2) + upload в приватный `files`;
 * группа — AES-GCM через `msg_key_0` (v:3 / enc='group').
 */
async function prepareForwardedMedia(
  deps: ChannelForwardDeps,
  media: ChannelMedia,
): Promise<FileMeta> {
  const { post, targetChat, user } = deps;
  const bytes = await downloadMediaBytes(media);
  if (bytes.length === 0) {
    throw new Error("Медиа канала пустое");
  }
  if (bytes.length > MAX_FILE_BYTES) {
    throw new Error(
      `Медиа больше ${(MAX_FILE_BYTES / 1048576).toFixed(0)} МБ нельзя переслать в E2E-чат`,
    );
  }

  const mime = media.mime || "application/octet-stream";
  const name = mediaFileName(media, post);
  const file = new File([bytes as unknown as BlobPart], name, { type: mime });
  const extra: Partial<FileMeta> = {};
  if (mime.toLowerCase().startsWith("image/")) extra.mediaKind = "image";
  else if (mime.toLowerCase().startsWith("video/")) extra.mediaKind = "video";
  if (typeof media.width === "number" && media.width > 0) extra.width = Math.round(media.width);
  if (typeof media.height === "number" && media.height > 0) extra.height = Math.round(media.height);
  if (typeof media.duration === "number" && media.duration > 0) extra.durationMs = Math.round(media.duration);
  if ((media as any).asDocument === true) extra.asDocument = true;

  if (targetChat.type === "group") {
    const groupKey = targetChat.msg_key_0;
    if (!groupKey) {
      throw new Error("Нет группового ключа целевого чата");
    }
    // v:3 / enc='group': один шифротекст читают все участники группы.
    const handle = encryptAndUploadGroupFile(user.id, targetChat.id, groupKey, file);
    return { ...(await handle.metaPromise), ...extra };
  }

  // DM: NaCl box под публичный ключ получателя, v:2 (сырые байты).
  const payload = await encryptFilePayload(
    user.id,
    targetChat.id,
    file,
    targetChat.public_key ?? null,
    extra,
  );
  await uploadFileCipher(payload.cipher, payload.remotePath);
  return makeFileMeta(payload, targetChat.id);
}

async function insertMessage(row: Record<string, unknown>): Promise<string> {
  const { data, error } = await supabase
    .from("messages")
    .insert(row)
    .select("id")
    .single();
  if (error) throw error;
  return String(data.id);
}

/**
 * Зашифровать и вставить пересылку в `messages` целевого E2E-чата.
 *
 * Порядок: подпись → медиа → INSERT. Медиа готовятся ДО первой вставки,
 * чтобы при ошибке скачивания/шифрования в чат не ушла половина поста.
 * Возвращает id вставленных сообщений и число перешифрованных вложений.
 */
export async function forwardChannelPostToChat(
  deps: ChannelForwardDeps,
): Promise<ChannelForwardResult> {
  const { post, channel, targetChat, user, encryptMessage, onMediaProgress } = deps;

  if (!targetChat || targetChat.type === "channel") {
    throw new Error("Нельзя переслать канал в канал");
  }

  // 1. Подпись шифруем ключом ЦЕЛЕВОГО чата (до тяжёлых операций с медиа).
  const plaintext = buildChannelForwardText(post, channel);
  const encrypted = await encryptMessage(plaintext, targetChat.id);
  if (!encrypted) {
    throw new Error("E2EE-ключ целевого чата недоступен");
  }

  // 2. Медиа: скачать публичный объект → зашифровать заново → приватный bucket.
  const media = (post.media ?? []).filter((item) => item && item.path);
  const prepared: FileMeta[] = [];
  let skippedMedia = 0;

  for (let index = 0; index < media.length; index += 1) {
    try {
      prepared.push(await prepareForwardedMedia(deps, media[index]));
    } catch (error: any) {
      // Битый/пустой объект не должен блокировать пересылку текста.
      // Лимит размера и отсутствие ключа — блокируют (это не «битый файл»).
      const message = String(error?.message || error);
      if (message.includes("МБ") || message.includes("ключ")) throw error;
      console.warn("[CHANNEL-FORWARD] media skipped:", message);
      skippedMedia += 1;
    } finally {
      onMediaProgress?.(index + 1, media.length);
    }
  }

  // 3. Вставка: обычная E2E-строка + файлы с новым nonce в мете.
  const messageId = await insertMessage({
    sender_id: user.id,
    receiver_id: targetChat.id,
    content: encrypted.content,
    nonce: encrypted.nonce,
    type: "text",
    status: "sent",
  });

  const mediaMessageIds: string[] = [];
  for (const meta of prepared) {
    const id = await insertMessage({
      sender_id: user.id,
      receiver_id: targetChat.id,
      type: "file",
      content: JSON.stringify(meta),
      status: "sent",
    });
    mediaMessageIds.push(id);
  }

  // 4. Счётчик пересылок — best-effort (эндпоинт появляется в этапе 6).
  const client = getChannelClient();
  if (client && post.id) void client.postEvent(post.id, "forward");

  return {
    messageId,
    mediaMessageIds,
    mediaCount: prepared.length,
    skippedMedia,
  };
}

"use client";

/**
 * Пересылка сообщения из E2E-чата в другой E2E-чат.
 *
 * В отличие от публичного канала, исходное сообщение уже расшифровано
 * (в `Message.content` лежит plaintext, медиа — отдельный шифротекст).
 * Поэтому здесь:
 *  - текст/стикер/гиф — заново шифруется ключом целевого чата вместе с
 *    конвертом источника (`lib/forward-meta.ts`), чтобы пузырь нарисовал
 *    «Переслано от …»;
 *  - файл/голосовое — скачивается из Storage, расшифровывается ключом
 *    исходного чата, шифруется ключом целевого (DM — NaCl box, группа —
 *    AES-GCM с `msg_key_0`) и заливается новым объектом с новым `nonce`.
 *
 * Исходное сообщение не изменяется.
 */

import { supabase } from "@/lib/supabase";
import {
  encodeForwardedContent,
  type ForwardMeta,
} from "@/lib/forward-meta";
import {
  MAX_FILE_BYTES,
  downloadFileBytes,
  encryptFilePayload,
  keyUserFor,
  makeFileMeta,
  parseFileMeta,
  uploadFileCipher,
  type FileMeta,
} from "@/lib/files";
import {
  buildVoiceMeta,
  downloadVoiceBytes,
  encryptVoicePayload,
  parseVoiceMeta,
  uploadVoiceCipher,
  type VoiceMeta,
} from "@/lib/voice";
import {
  encryptAndUploadGroupFile,
  encryptAndUploadGroupVoice,
} from "@/lib/group-upload";
import type { Chat, Message, UserProfile } from "@/hooks/echo/types";

export interface ForwardMessageDeps {
  /** Расшифрованное сообщение-источник. */
  message: Message;
  /** Чат, в котором лежит сообщение (нужен групповой ключ для медиа). */
  sourceChat: Chat;
  /** Чат-получатель. */
  targetChat: Chat;
  user: UserProfile;
  /**
   * Подпись источника для текста. Если сообщение уже пересланное —
   * сохраняем его исходную подпись, а не «переслано от переславшего».
   */
  source: ForwardMeta;
  encryptMessage: (
    text: string,
    recipientId: string,
  ) => Promise<{ content: string; nonce: string } | null>;
}

/** Пересланный текст: конверт источника + тело. */
export function buildForwardedMessageText(
  message: Message,
  source: ForwardMeta,
): string {
  return encodeForwardedContent(message.forward ?? source, message.content ?? "");
}

function assertForwardable(deps: ForwardMessageDeps): void {
  if (!deps.user) throw new Error("Профиль недоступен");
  if (!deps.targetChat || deps.targetChat.type === "channel") {
    throw new Error("Нельзя переслать в канал");
  }
}

/** Ключ исходного сообщения: у группы — msg_key_0, у DM — собеседник. */
function sourceGroupKeyFor(deps: ForwardMessageDeps): string | null {
  return deps.sourceChat.type === "group"
    ? deps.sourceChat.msg_key_0 ?? null
    : null;
}

async function insertRow(row: Record<string, unknown>): Promise<{
  id: string;
  created_at?: string;
}> {
  const { data, error } = await supabase
    .from("messages")
    .insert(row)
    .select("id, created_at")
    .single();
  if (error) throw error;
  return { id: String(data.id), created_at: data.created_at ?? undefined };
}

/** Зашифровать файл под целевой чат (DM — v:2, группа — v:3/group). */
async function encryptFileForChat(
  deps: ForwardMessageDeps,
  file: File,
): Promise<FileMeta> {
  const { targetChat, user } = deps;
  if (targetChat.type === "group") {
    if (!targetChat.msg_key_0) {
      throw new Error("Нет группового ключа целевого чата");
    }
    const handle = encryptAndUploadGroupFile(
      user.id,
      targetChat.id,
      targetChat.msg_key_0,
      file,
    );
    return (await handle.metaPromise) as FileMeta;
  }

  const payload = await encryptFilePayload(
    user.id,
    targetChat.id,
    file,
    targetChat.public_key ?? null,
  );
  await uploadFileCipher(payload.cipher, payload.remotePath);
  return makeFileMeta(payload, targetChat.id);
}

/** Зашифровать голосовое под целевой чат. */
async function encryptVoiceForChat(
  deps: ForwardMessageDeps,
  blob: Blob,
  durationSec: number,
): Promise<VoiceMeta> {
  const { targetChat, user } = deps;
  if (targetChat.type === "group") {
    if (!targetChat.msg_key_0) {
      throw new Error("Нет группового ключа целевого чата");
    }
    const meta = await encryptAndUploadGroupVoice(
      user.id,
      targetChat.id,
      targetChat.msg_key_0,
      blob,
      durationSec,
    );
    return meta as unknown as VoiceMeta;
  }

  const payload = await encryptVoicePayload(
    user.id,
    targetChat.id,
    blob,
    durationSec,
    targetChat.public_key ?? null,
  );
  await uploadVoiceCipher(payload.cipher, payload.remotePath);
  return buildVoiceMeta(payload, targetChat.id);
}

/**
 * Переслать сообщение. Возвращает оптимистичные строки для целевого чата:
 * если он открыт, ChatArea домиксует их в ленту без ожидания realtime.
 */
export async function forwardChatMessageToChat(
  deps: ForwardMessageDeps,
): Promise<Message[]> {
  assertForwardable(deps);

  const { message, targetChat, user } = deps;
  const base = {
    sender_id: user.id,
    receiver_id: targetChat.id,
    status: "sent" as const,
  };

  // ─── Текст / стикер / гиф ───
  const isTextLike =
    !message.type ||
    message.type === "text" ||
    message.type === "sticker" ||
    message.type === "gif";
  if (isTextLike) {
    const plaintext = buildForwardedMessageText(message, deps.source);
    const encrypted = await deps.encryptMessage(plaintext, targetChat.id);
    if (!encrypted) throw new Error("E2EE-ключ целевого чата недоступен");

    const inserted = await insertRow({
      ...base,
      content: encrypted.content,
      nonce: encrypted.nonce,
      type: message.type ?? "text",
    });

    return [{
      id: inserted.id,
      sender_id: user.id,
      receiver_id: targetChat.id,
      content: message.content ?? "",
      forward: message.forward ?? deps.source,
      type: message.type ?? "text",
      status: "sent",
      created_at: inserted.created_at ?? new Date().toISOString(),
    }];
  }

  // ─── Файл ───
  if (message.type === "file") {
    const meta = parseFileMeta(message.content);
    if (!meta?.path) throw new Error("Файл недоступен для пересылки");

    const keyUserId = keyUserFor(message, meta.to, user.id);
    const bytes = await downloadFileBytes(meta, keyUserId, sourceGroupKeyFor(deps));
    if (bytes.length > MAX_FILE_BYTES) {
      throw new Error(
        `Файл больше ${(MAX_FILE_BYTES / 1048576).toFixed(0)} МБ нельзя переслать`,
      );
    }
    const file = new File([bytes as unknown as BlobPart], meta.name || "file", {
      type: meta.mime || "application/octet-stream",
    });
    // Подпись источника — в мете медиа: файл-пузырь тоже должен показывать
    // «Переслано от …» (content у файлов — открытый JSON, но sender_id и так
    // в строке сообщения).
    const newMeta: FileMeta = {
      ...(await encryptFileForChat(deps, file)),
      forward: meta.forward ?? message.forward ?? deps.source,
      // Пересылка не должна менять маршрутизацию вложения: документ остаётся
      // документом, а фото/видео — медиа редактора.
      ...(typeof meta.asDocument === "boolean" ? { asDocument: meta.asDocument } : {}),
      ...(meta.mediaKind ? { mediaKind: meta.mediaKind } : {}),
      ...(meta.width ? { width: meta.width } : {}),
      ...(meta.height ? { height: meta.height } : {}),
      ...(meta.durationMs ? { durationMs: meta.durationMs } : {}),
      ...(typeof meta.edited === "boolean" ? { edited: meta.edited } : {}),
      ...(meta.quality ? { quality: meta.quality } : {}),
    };
    const content = JSON.stringify(newMeta);
    const inserted = await insertRow({
      ...base,
      type: "file",
      content,
    });

    return [{
      id: inserted.id,
      sender_id: user.id,
      receiver_id: targetChat.id,
      content,
      type: "file",
      status: "sent",
      created_at: inserted.created_at ?? new Date().toISOString(),
    }];
  }

  // ─── Голосовое ───
  if (message.type === "voice") {
    const meta = parseVoiceMeta(message.content);
    if (!meta?.path) throw new Error("Голосовое недоступно для пересылки");

    const keyUserId = keyUserFor(message, meta.to, user.id);
    const bytes = await downloadVoiceBytes(meta, keyUserId, sourceGroupKeyFor(deps));
    const blob = new Blob([bytes as unknown as BlobPart], {
      type: meta.mime || "audio/webm",
    });
    const newMeta: VoiceMeta = {
      ...(await encryptVoiceForChat(deps, blob, meta.duration)),
      forward: meta.forward ?? message.forward ?? deps.source,
    };
    const content = JSON.stringify(newMeta);
    const inserted = await insertRow({
      ...base,
      type: "voice",
      content,
    });

    return [{
      id: inserted.id,
      sender_id: user.id,
      receiver_id: targetChat.id,
      content,
      voice: newMeta,
      type: "voice",
      status: "sent",
      created_at: inserted.created_at ?? new Date().toISOString(),
    }];
  }

  throw new Error("Такое сообщение нельзя переслать");
}

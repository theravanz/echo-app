"use client";

import { supabase } from "@/lib/supabase";
import { parseCallLogJson } from "./call-log";
import { forwardPreviewLabel, splitForwardedContent } from "@/lib/forward-meta";
import type { Chat, Message } from "./types";

/**
 * Reply-таргеты (исходные сообщения для ответов).
 *
 * Связь хранится публично в `messages.reply_to_id`: любой участник чата
 * видит, на какое сообщение дан ответ. Сам текст родителя по-прежнему
 * E2EE — здесь он расшифровывается тем же ключом, что и история.
 */

export type ReplyTarget = NonNullable<Message["reply_to"]>;

export type DecryptMessageFn = (
  encryptedBase64: string,
  nonceBase64: string,
  otherPartyId: string,
  chatId?: string,
) => Promise<string>;

/**
 * SELECT * вместо перечисления колонок: call_status/call_duration есть не
 * во всех инсталляциях схемы, а явный select несуществующей колонки валит
 * весь reply-join (плашка пропадала бы целиком).
 */
export const REPLY_TARGET_FIELDS = "*";

/** Заглушка, если исходное сообщение удалено (или недоступно по RLS). */
export function makeDeletedReplyTarget(id: string): ReplyTarget {
  return {
    id,
    sender_id: "",
    type: "text",
    content: "",
    deleted: true,
  };
}

/** Снимок уже загруженного сообщения для плашки (без повторного decrypt). */
export function replyTargetFromMessage(msg: Message): ReplyTarget {
  return {
    id: msg.id,
    sender_id: msg.sender_id,
    type: msg.type,
    content: msg.content,
    call_status: msg.call_status,
    call_duration: msg.call_duration,
    deleted: Boolean((msg as any).deleted),
  };
}

/** Расшифровать/нормализовать одну строку messages в reply-таргет. */
export async function resolveReplyTargetRow(
  row: any,
  currentUserId: string,
  decryptMessage: DecryptMessageFn,
  chats: Chat[],
): Promise<ReplyTarget> {
  let content = row.content || "";
  let callStatus = row.call_status;
  let callDuration = row.call_duration;

  // voice/file/call_log несут plaintext-мету в content — E2EE не применяем.
  if (row.type === "call_log" && (callStatus == null || callDuration == null)) {
    const meta = parseCallLogJson(content);
    callStatus = callStatus ?? meta.status;
    callDuration = callDuration ?? meta.duration;
  }

  if (row.type !== "voice" && row.type !== "file" && row.type !== "call_log") {
    const isGroup = chats.some((c) => c.id === row.receiver_id && c.type === "group");
    const otherId = row.sender_id === currentUserId ? row.receiver_id : row.sender_id;
    try {
      const plaintext = await decryptMessage(
        row.content || "",
        row.nonce || "",
        otherId,
        isGroup ? row.receiver_id : undefined,
      );
      const split = splitForwardedContent(plaintext);
      // В плашке ответа показываем тело пересланного поста; если оно
      // пустое — подпись источника вместо голой пустоты.
      content = split.content || forwardPreviewLabel(split.forward);
    } catch {
      content = "[E2EE Error]";
    }
  }

  return {
    id: row.id,
    sender_id: row.sender_id,
    type: row.type,
    content,
    call_status: callStatus,
    call_duration: callDuration,
    deleted: false,
  };
}

/**
 * Батч-загрузка reply-таргетов по id.
 * Бросает ошибку при сетевом сбое: вызывающая сторона сама решает, оставить
 * ли плашку пустой (не выдавать существующее сообщение за удалённое).
 */
export async function fetchReplyTargets(
  ids: string[],
  currentUserId: string,
  decryptMessage: DecryptMessageFn,
  chats: Chat[],
): Promise<Map<string, ReplyTarget>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  const map = new Map<string, ReplyTarget>();
  if (unique.length === 0) return map;

  const { data, error } = await supabase
    .from("messages")
    .select(REPLY_TARGET_FIELDS)
    .in("id", unique);

  if (error) throw error;

  await Promise.all(
    (data || []).map(async (row: any) => {
      map.set(row.id, await resolveReplyTargetRow(row, currentUserId, decryptMessage, chats));
    }),
  );

  return map;
}

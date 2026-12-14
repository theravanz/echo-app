"use client";

import type { Message } from "./types";
import { parseCallLogJson } from "./call-log";
import { parseVoiceMeta } from "@/lib/voice";
import { parseFileMeta } from "@/lib/files";
import { splitForwardedContent } from "@/lib/forward-meta";

export interface DecodeMessageContext {
  currentUserId: string;
  chatId: string;
  isGroupChat: boolean;
  decryptMessage: (
    ciphertext: string,
    nonce: string,
    otherPartyId: string,
    chatId?: string,
  ) => Promise<string>;
}

/**
 * Один пайплайн расшифровки строки messages для точечных выборок
 * (окно вокруг закреплённого сообщения, список закрепов).
 *
 * Важно: call_log/voice/file не проходят текстовый E2EE-дешифратор —
 * у них content это plaintext-метаданные, а шифруется отдельный ресурс.
 */
export async function decodeMessageRow(
  row: any,
  ctx: DecodeMessageContext,
): Promise<Message> {
  // Публичный канал: контент открытый, `nonce` нет. Криптографию НЕ трогаем —
  // даже если строка случайно попала в выборку `messages`.
  if (row?.kind === "channel_post") {
    return { ...row, content: row.content ?? "" } as Message;
  }

  if (row.type === "call_log") {
    const meta = parseCallLogJson(row.content || "");
    return {
      ...row,
      call_status: meta.status,
      call_duration: meta.duration,
    } as Message;
  }

  if (row.type === "voice") {
    return { ...row, voice: parseVoiceMeta(row.content) } as Message;
  }

  if (row.type === "file") {
    return { ...row, file: parseFileMeta(row.content) } as Message;
  }

  const otherId = row.sender_id === ctx.currentUserId ? row.receiver_id : row.sender_id;
  try {
    const plaintext = await ctx.decryptMessage(
      row.content || "",
      row.nonce || "",
      otherId,
      ctx.isGroupChat ? ctx.chatId : undefined,
    );
    const { content, forward } = splitForwardedContent(plaintext);
    return { ...row, content, forward } as Message;
  } catch (err) {
    console.error("[MESSAGE-DECODE] decrypt failed:", err);
    return { ...row, content: "[E2EE Error]" } as Message;
  }
}

export async function decodeMessageRows(
  rows: any[],
  ctx: DecodeMessageContext,
): Promise<Message[]> {
  return Promise.all(rows.map((row) => decodeMessageRow(row, ctx)));
}

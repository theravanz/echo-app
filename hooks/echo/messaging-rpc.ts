"use client";

import { supabase } from "@/lib/supabase";
import type { SendResultRow } from "./messaging-keyset";

function throwIfError(error: any): void {
  if (error) throw error;
}

/**
 * Сбой «RPC ещё не задеплонен» — вызывающий код обязан молча перейти на
 * legacy-путь (dual-read/dual-write совместимость старого сервера).
 */
export function isMissingRpcError(err: unknown): boolean {
  const e = err as any;
  const code = typeof e?.code === "string" ? e.code : "";
  if (code === "PGRST202" || code === "PGRST203" || code === "42883" || code === "404") {
    return true;
  }
  const message = `${e?.message ?? ""} ${e?.details ?? ""}`.toLowerCase();
  if (message.includes("could not find the function")) return true;
  if (message.includes("schema cache")) return true;
  if (message.includes("function public.") && message.includes("does not exist")) return true;
  return false;
}

export function isPeerNotFoundError(err: unknown): boolean {
  const e = err as any;
  const text = `${e?.message ?? ""} ${e?.details ?? ""}`.toLowerCase();
  return text.includes("peer_not_found") || text.includes("invalid_peer");
}

function applySignal(builder: any, signal?: AbortSignal): any {
  if (signal && builder && typeof builder.abortSignal === "function") {
    return builder.abortSignal(signal);
  }
  return builder;
}

export async function ensureDirectChatRpc(
  peerUserId: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = applySignal(
    supabase.rpc("ensure_direct_chat", { p_peer_id: peerUserId }),
    signal,
  );
  const { data, error } = await result;
  throwIfError(error);
  const chatId =
    typeof data === "string" ? data : data?.chat_id ?? data?.id ?? data?.chatId ?? null;
  if (!chatId) throw new Error("ensure_direct_chat: empty chat_id");
  return String(chatId);
}

export interface SendMessageRpcInput {
  chatId: string;
  content: string;
  nonce?: string | null;
  type?: string | null;
  replyToId?: string | null;
  clientMessageId?: string | null;
  signal?: AbortSignal;
}

export async function sendMessageRpc(input: SendMessageRpcInput): Promise<SendResultRow> {
  const result = applySignal(
    supabase.rpc("send_message", {
      p_chat_id: input.chatId,
      p_content: input.content,
      p_nonce: input.nonce ?? null,
      p_type: input.type || "text",
      p_reply_to_id: input.replyToId ?? null,
      p_client_message_id: input.clientMessageId ?? null,
    }),
    input.signal,
  );
  const { data, error } = await result;
  throwIfError(error);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.id) throw new Error("send_message: empty response");
  return row as SendResultRow;
}

export async function fetchMessagesBeforeRpc(
  chatId: string,
  beforeSeq: number | null,
  limit: number,
  signal?: AbortSignal,
): Promise<any[]> {
  const result = applySignal(
    supabase.rpc("fetch_messages_before", {
      p_chat_id: chatId,
      p_before_seq: beforeSeq,
      p_limit: limit,
    }),
    signal,
  );
  const { data, error } = await result;
  throwIfError(error);
  return Array.isArray(data) ? data : [];
}

export async function fetchMessagesAfterRpc(
  chatId: string,
  afterSeq: number,
  limit: number,
  signal?: AbortSignal,
): Promise<any[]> {
  const result = applySignal(
    supabase.rpc("fetch_messages_after", {
      p_chat_id: chatId,
      p_after_seq: afterSeq,
      p_limit: limit,
    }),
    signal,
  );
  const { data, error } = await result;
  throwIfError(error);
  return Array.isArray(data) ? data : [];
}

export async function fetchMessageWindowRpc(
  chatId: string,
  messageId: string,
  before: number,
  after: number,
  signal?: AbortSignal,
): Promise<any[]> {
  const result = applySignal(
    supabase.rpc("fetch_message_window", {
      p_chat_id: chatId,
      p_message_id: messageId,
      p_before: before,
      p_after: after,
    }),
    signal,
  );
  const { data, error } = await result;
  throwIfError(error);
  return Array.isArray(data) ? data : [];
}

export interface ChatSummaryRpcRow {
  chat_id: string;
  type: "dm" | "group" | string;
  group_id: string | null;
  peer_user_id: string | null;
  last_message_id: string | null;
  last_seq: number | string;
  last_read_seq: number | string;
  unread_count: number | string;
  last_message_at: string | null;
  last_sender_id: string | null;
  last_type: string | null;
  muted: boolean;
  role: string;
  created_at: string | null;
  last_message_content: string | null;
  last_message_nonce: string | null;
  last_message_receiver_id: string | null;
  last_message_kind: string | null;
  last_message_status: string | null;
}

export async function listChatsRpc(input: {
  beforeTs?: string | null;
  limit: number;
  beforeChatId?: string | null;
  signal?: AbortSignal;
}): Promise<ChatSummaryRpcRow[]> {
  const args: Record<string, unknown> = {
    p_before_ts: input.beforeTs ?? null,
    p_limit: input.limit,
  };
  if (input.beforeChatId) args.p_before_chat_id = input.beforeChatId;
  const result = applySignal(supabase.rpc("list_chats", args), input.signal);
  const { data, error } = await result;
  throwIfError(error);
  return Array.isArray(data) ? (data as ChatSummaryRpcRow[]) : [];
}

export async function markChatReadRpc(
  chatId: string,
  lastReadSeq: number,
): Promise<{ chat_id?: string; last_read_seq?: number; unread_count?: number }> {
  const { data, error } = await supabase.rpc("mark_chat_read", {
    p_chat_id: chatId,
    p_last_read_seq: lastReadSeq,
  });
  throwIfError(error);
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return {};
    }
  }
  return (data ?? {}) as { chat_id?: string; last_read_seq?: number; unread_count?: number };
}

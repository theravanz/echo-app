"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useE2EE } from "./use-e2ee";
import { decodeMessageRows } from "./message-decode";
import type { Chat, Message } from "./types";

interface UsePinnedMessagesArgs {
  chatId: string | null;
  chats: Chat[];
  currentUserId: string | null;
  /** Текущее окно сообщений — резервный источник, если БД ещё без колонок. */
  messages: Message[];
}

interface UsePinnedMessagesReturn {
  pins: Message[];
  loading: boolean;
  refresh: () => Promise<void>;
  pinMessage: (message: Message) => Promise<boolean>;
  unpinMessage: (message: Message) => Promise<boolean>;
}

/** Позиция сообщения в ленте (не время закрепа). */
const messageTs = (m: Message): number => {
  const v = Date.parse(m.created_at ?? "");
  return Number.isFinite(v) ? v : 0;
};

/**
 * Порядок списка закрепов — по позиции сообщения в чате: снизу вверх.
 * index 0 = самый нижний (последний) закреплённый пост в переписке.
 * Порядок нажатий «Закрепить» на отображение не влияет.
 */
const sortPins = (list: Message[]): Message[] =>
  [...list].sort((a, b) => messageTs(b) - messageTs(a));

const sameId = (a: unknown, b: unknown) => String(a) === String(b);

export function usePinnedMessages({
  chatId,
  chats,
  currentUserId,
  messages,
}: UsePinnedMessagesArgs): UsePinnedMessagesReturn {
  const { decryptMessage } = useE2EE(chats);
  const [pins, setPins] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;
  /** Защита от позднего ответа предыдущего чата. */
  const refreshSeqRef = useRef(0);
  const pinsRef = useRef<Message[]>(pins);
  pinsRef.current = pins;
  const channelSuffixRef = useRef(Math.random().toString(36).slice(2, 8));
  const pinSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isGroupChat = useMemo(
    () => Boolean(chatId && chats.some((c) => c.id === chatId && c.type === "group")),
    [chatId, chats],
  );

  const refresh = useCallback(async () => {
    if (!chatId || !currentUserId) {
      setPins([]);
      return;
    }

    const seq = ++refreshSeqRef.current;
    setLoading(true);
    try {
      const applyChatFilter = (query: any) => (
        isGroupChat
          ? query.eq("receiver_id", chatId)
          : query.or(
            `and(sender_id.eq.${currentUserId},receiver_id.eq.${chatId}),and(sender_id.eq.${chatId},receiver_id.eq.${currentUserId})`,
          )
      );

      const { data, error } = await applyChatFilter(
        supabase.from("messages").select("*").not("pinned_at", "is", null),
      ).order("pinned_at", { ascending: true });

      if (error) throw error;

      const decoded = await decodeMessageRows(data || [], {
        currentUserId,
        chatId,
        isGroupChat,
        decryptMessage,
      });
      if (seq !== refreshSeqRef.current) return;
      setPins(sortPins(decoded));
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      // Схема ещё без pinned_at (миграция не применена) либо офлайн.
      // Не роняем чат: показываем закрепы, которые уже есть в памяти.
      console.warn("[PINS] fetch failed, using in-memory fallback:", err);
      const fallback = messagesRef.current.filter((m) => Boolean(m.pinned_at));
      setPins(sortPins(fallback));
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, [chatId, currentUserId, isGroupChat, decryptMessage]);

  // refresh пересоздаётся при смене chats/decryptMessage, но подписки и
  // стартовый эффект не должны из-за этого перезапускаться.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // Групповой ключ (msg_key_0) может приехать позже списка чатов. Без него
  // закрепы расшифруются в [Key Error], поэтому ждём готовности ключа.
  const chatHasKeys = useMemo(() => {
    if (!chatId) return false;
    const chat = chats.find((c) => c.id === chatId);
    if (!chat) return false;
    return chat.type === "group" ? Boolean(chat.msg_key_0) : true;
  }, [chatId, chats]);

  useEffect(() => {
    setPins([]);
  }, [chatId]);

  useEffect(() => {
    if (chatId && !chatHasKeys) return;
    void refreshRef.current();
  }, [chatId, currentUserId, chatHasKeys]);

  /**
   * Realtime-синхронизация закрепов между устройствами/участниками.
   *
   * Подписка на messages UPDATE ловит в том числе старые сообщения, которых
   * нет в текущем окне ленты (onUpdateMessage в ChatArea их не увидит).
   * Реагируем ТОЛЬКО на изменение pinned_at: статусы прочтения и правки
   * текста не должны тянуть список закрепов.
   */
  useEffect(() => {
    if (!chatId || !currentUserId) return;

    const channel = supabase
      .channel(`pins-${chatId}-${channelSuffixRef.current}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "messages" },
        (payload: any) => {
          const row = payload?.new;
          if (!row?.id) return;

          const inChat = isGroupChat
            ? row.receiver_id === chatId
            : (row.sender_id === currentUserId && row.receiver_id === chatId) ||
              (row.sender_id === chatId && row.receiver_id === currentUserId);
          if (!inChat) return;

          const known = pinsRef.current.find((p) => sameId(p.id, row.id));
          const prevAt = known?.pinned_at ?? null;
          const nextAt = row.pinned_at ?? null;
          if (String(prevAt ?? "") === String(nextAt ?? "")) return;

          if (pinSyncTimerRef.current) clearTimeout(pinSyncTimerRef.current);
          pinSyncTimerRef.current = setTimeout(() => {
            pinSyncTimerRef.current = null;
            void refreshRef.current();
          }, 150);
        },
      )
      .subscribe();

    return () => {
      if (pinSyncTimerRef.current) {
        clearTimeout(pinSyncTimerRef.current);
        pinSyncTimerRef.current = null;
      }
      void supabase.removeChannel(channel);
    };
  }, [chatId, currentUserId, isGroupChat]);

  /**
   * Мгновенное локальное отражение pin/unpin, пока летит запрос.
   * Если RPC недоступен (старая схема), пробуем прямой UPDATE.
   */
  const setPinnedLocal = useCallback((message: Message, pinned: boolean) => {
    setPins((prev) => {
      const rest = prev.filter((p) => !sameId(p.id, message.id));
      if (!pinned) return rest;
      return sortPins([
        ...rest,
        { ...message, pinned_at: new Date().toISOString(), pinned_by: currentUserId },
      ]);
    });
  }, [currentUserId]);

  const pinMessage = useCallback(async (message: Message): Promise<boolean> => {
    if (!chatId || !currentUserId || !message?.id || String(message.id).startsWith("local_")) {
      return false;
    }

    const pinnedAt = new Date().toISOString();
    setPinnedLocal(message, true);

    try {
      // SECURITY DEFINER RPC: проверяет участие в чате и пишет оба поля.
      const { error } = await supabase.rpc("pin_message", {
        p_message_id: message.id,
        p_pin: true,
      });
      if (error) throw error;
    } catch (rpcError) {
      console.warn("[PINS] pin_message RPC failed, trying direct update:", rpcError);
      try {
        const { error } = await supabase
          .from("messages")
          .update({ pinned_at: pinnedAt, pinned_by: currentUserId })
          .eq("id", message.id);
        if (error) throw error;
      } catch (updateError) {
        console.error("[PINS] pin failed:", updateError);
        setPinnedLocal(message, false);
        await refresh();
        return false;
      }
    }

    return true;
  }, [chatId, currentUserId, refresh, setPinnedLocal]);

  const unpinMessage = useCallback(async (message: Message): Promise<boolean> => {
    if (!chatId || !currentUserId || !message?.id) return false;

    setPinnedLocal(message, false);

    try {
      const { error } = await supabase.rpc("pin_message", {
        p_message_id: message.id,
        p_pin: false,
      });
      if (error) throw error;
    } catch (rpcError) {
      console.warn("[PINS] unpin RPC failed, trying direct update:", rpcError);
      try {
        const { error } = await supabase
          .from("messages")
          .update({ pinned_at: null, pinned_by: null })
          .eq("id", message.id);
        if (error) throw error;
      } catch (updateError) {
        console.error("[PINS] unpin failed:", updateError);
        setPinnedLocal(message, true);
        await refresh();
        return false;
      }
    }

    return true;
  }, [chatId, currentUserId, refresh, setPinnedLocal]);

  return { pins, loading, refresh, pinMessage, unpinMessage };
}

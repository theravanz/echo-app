"use client";

/**
 * Forward публичного поста канала в E2E-чат.
 *
 * Медиа НЕ перезагружается и НЕ шифруется повторно: в E2E-сообщение
 * попадает безопасная публичная ссылка на файл из `channel-media`.
 * В `messages` уходит обычная E2E-строка (DM — NaCl box, группа — AES-GCM),
 * исходный пост канала не меняется.
 */

import { supabase } from "@/lib/supabase";
import {
  channelMediaUrl,
  getChannelClient,
  type Channel,
  type ChannelPost,
} from "@/lib/channel-api";
import { profileShareUrl } from "@/lib/app-url";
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
}

/** Безопасный plaintext для E2E-сообщения (без HTML). */
export function buildChannelForwardText(post: ChannelPost, channel: Channel): string {
  const lines: string[] = [];
  lines.push(`📢 ${channel.name}${channel.username ? ` (@${channel.username})` : ""}`);
  if (post.content.trim()) lines.push(post.content.trim());

  const mediaLinks = (post.media ?? [])
    .map((media) => channelMediaUrl(media))
    .filter((url): url is string => Boolean(url));
  if (mediaLinks.length > 0) lines.push(mediaLinks.join("\n"));

  lines.push(profileShareUrl(channel.username));
  return lines.join("\n\n");
}

/**
 * Зашифровать и вставить пересылку в `messages` целевого E2E-чата.
 * Возвращает id нового сообщения.
 */
export async function forwardChannelPostToChat(deps: ChannelForwardDeps): Promise<string> {
  const { post, channel, targetChat, user, encryptMessage } = deps;
  if (!targetChat || targetChat.type === "channel") {
    throw new Error("Нельзя переслать канал в канал");
  }

  const plaintext = buildChannelForwardText(post, channel);
  const encrypted = await encryptMessage(plaintext, targetChat.id);
  if (!encrypted) {
    throw new Error("E2EE-ключ целевого чата недоступен");
  }

  const { data, error } = await supabase
    .from("messages")
    .insert({
      sender_id: user.id,
      receiver_id: targetChat.id,
      content: encrypted.content,
      nonce: encrypted.nonce,
      type: "text",
      status: "sent",
    })
    .select("id")
    .single();

  if (error) throw error;

  // Счётчик пересылок — best-effort (стадия 6 может быть ещё не развёрнута).
  const client = getChannelClient();
  if (client && post.id) void client.postEvent(post.id, "forward");

  return String(data.id);
}

"use client";

import type { ForwardMeta } from "@/lib/forward-meta";
import type { ShieldMediaV2Meta } from "@/lib/media";

// === Domain Types ===

export interface UserProfile {
  id: string;
  username?: string;
  display_name?: string;
  avatar_url?: string;
  avatar_color?: string;
  avatar_storage_path?: string | null;
  avatar_nonce?: string | null;
  avatar_mime?: string | null;
  avatar_version?: number | null;
  avatar_media_id?: string | null;
  avatar_key_id?: string | null;
  avatar_format?: number | null;
  avatar_media?: ShieldMediaV2Meta | null;
  bio?: string;
  public_key?: string;
  email?: string;
  phone?: string;
  user_metadata?: Record<string, any>;
  created_at?: string;
}

/**
 * Публичный канал (Phase 5). Контент и медиа публичны, `nonce` нет.
 * Источник истины — echo-channel-service; E2E-поля здесь отсутствуют.
 */
export interface ChannelMedia {
  bucket: string;
  path: string;
  mime: string;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  url?: string | null;
}

export interface Channel {
  id: string;
  owner_id: string | null;
  name: string;
  username: string;
  avatar_url: string | null;
  subscribers_count: number;
  description: string | null;
  avatar_path: string | null;
  avatar_mime: string | null;
  is_public: boolean;
  allow_in_feed: boolean;
  last_post_seq: number;
  posts_count: number;
  created_at: string;
  updated_at: string;
}

export interface MeChannel extends Channel {
  last_read_seq: number;
  muted: boolean;
  subscribed_at: string;
  unread: number;
}

export interface ChannelPost {
  channel_id: string;
  seq_id: number;
  id: string;
  author_id: string | null;
  content: string;
  content_format: 'plain' | 'markdown' | string;
  media: ChannelMedia[] | null;
  link_preview: Record<string, unknown> | null;
  in_feed: boolean;
  is_edited: boolean;
  edited_at: string | null;
  deleted_at: string | null;
  views_count: number;
  forwards_count: number;
  reactions_count: number;
  comments_count: number;
  created_at: string;
  /** Local optimistic marker. */
  _pending?: boolean;
}

export interface Chat {
  id: string;
  type?: 'direct' | 'group' | 'channel';
  username?: string;
  display_name?: string;
  avatar_url?: string;
  avatar_color?: string;
  avatar_storage_path?: string | null;
  avatar_nonce?: string | null;
  avatar_mime?: string | null;
  avatar_version?: number | null;
  avatar_media_id?: string | null;
  avatar_key_id?: string | null;
  avatar_format?: number | null;
  avatar_media?: ShieldMediaV2Meta | null;
  bio?: string;
  public_key?: string;
  /** Кто может добавлять этого пользователя в группы (профиль). */
  group_invite_policy?: 'everyone' | 'contacts' | 'nobody' | null;
  /** conversations.id для RPC Phase 6 (DM — UUID диалога, группа == id). */
  chat_id?: string | null;
  creator_id?: string;
  member_ids?: string[];
  member_count?: number;
  group_seed?: string | null;
  msg_key_0?: string | null;
  // ── Групповые роли (место под будущие настройки в профиле группы) ──
  // my_role — роль ТЕКУЩЕГО юзера в этой группе (для гейтов UI).
  // Заполняется из group_members.role (миграция 0012), fallback — creator.
  my_role?: GroupRole | null;
  lastMessage?: string | null;
  lastMessageType?: 'text' | 'sticker' | 'gif' | 'voice' | 'call_log' | 'file' | null;
  lastMessageTime?: string | null;
  last_seen?: string | null;
  unreadCount?: number;
  created_at?: string | null;
  wallpaper_preset?: 'solid' | 'doodle' | 'photo';
  wallpaper_photo_url?: string | null;
  /** Public channel metadata (только для type === 'channel'). */
  channel?: Channel;
  /** Состояние подписки на канал (только для type === 'channel'). */
  channel_subscribed?: boolean;
  /** Уведомления канала выключены (muted). */
  channel_muted?: boolean;
}

/** Роль участника группы. Админов может быть много (owner — один). */
export type GroupRole = 'owner' | 'admin' | 'member';

/** Участник группы с профилем для рендера (ник/ава) и ролью. */
export interface GroupMember {
  user_id: string;
  role: GroupRole;
  joined_at?: string | null;
  username?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  avatar_color?: string | null;
  avatar_storage_path?: string | null;
  avatar_nonce?: string | null;
  avatar_mime?: string | null;
  avatar_version?: number | null;
  avatar_media_id?: string | null;
  avatar_key_id?: string | null;
  avatar_format?: number | null;
  avatar_media?: ShieldMediaV2Meta | null;
}

/**
 * Профиль отправителя для групповых пузырей (ник + ава слева).
 * Ключ — sender_id. Заполняется батчем из profiles, кэшируется в памяти
 * на время открытого чата (см. useGroupSenders).
 */
export interface GroupSenderProfile {
  id: string;
  username?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  avatar_color?: string | null;
  avatar_storage_path?: string | null;
  avatar_nonce?: string | null;
  avatar_mime?: string | null;
  avatar_version?: number | null;
  avatar_media_id?: string | null;
  avatar_key_id?: string | null;
  avatar_format?: number | null;
  avatar_media?: ShieldMediaV2Meta | null;
}

/** Акцентный цвет ника по id (детерминирован, как в Telegram). */
export function groupSenderColor(senderId: string): string {
  const palette = [
    '#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c',
    '#38d9a9', '#4dabf7', '#9775fa', '#f783ac',
  ];
  let h = 0;
  for (let i = 0; i < senderId.length; i++) h = (h * 31 + senderId.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}

export interface Message {
  id: string;
  sender_id: string;
  receiver_id: string;
  /** conversations.id (Phase 6 Stage 1 keyset/RPC). */
  chat_id?: string | null;
  /** Монотонный номер сообщения внутри чата. */
  seq_id?: number | null;
  /** Идемпотентный ключ отправки (повтор из очереди не создаёт дубль). */
  client_message_id?: string | null;
  content: string;
  nonce?: string;
  type?: 'text' | 'sticker' | 'gif' | 'voice' | 'call_log' | 'file';
  /**
   * Маркер публичного контента. Для `channel_post` все общие хуки обязаны
   * выйти ДО любой криптографии (см. message-decode/use-messages/use-realtime).
   */
  kind?: 'channel_post';
  /**
   * Источник пересылки (канал/человек). Живёт в E2EE-plaintext и
   * заполняется при расшифровке (см. lib/forward-meta.ts).
   */
  forward?: ForwardMeta | null;
  voice?: {
    path: string;
    nonce: string;
    mime: string;
    duration: number;
  } | null;
  status?: "sending" | "pending" | "sent" | "read";
  created_at: string;
  reply_to_id?: string | null;
  /** Метаданные лога звонка (для type === "call_log"). */
  call_status?: "incoming" | "outgoing" | "missed";
  call_duration?: number;
  reply_to?: {
    id: string;
    sender_id: string;
    type?: "text" | "sticker" | "gif" | "voice" | "file" | "call_log";
    content: string;
    call_status?: "incoming" | "outgoing" | "missed";
    call_duration?: number;
    /** Исходное сообщение удалено — в плашке показываем заглушку. */
    deleted?: boolean;
  } | null;
  is_edited?: boolean;
  read_at?: string;
  /** Закреплённое сообщение: время закрепа (null/undefined — не закреплено). */
  pinned_at?: string | null;
  /** Кто закрепил сообщение. */
  pinned_by?: string | null;
  _pendingContent?: string;
  _pending?: boolean;
}

/**
 * Медиа-пейлоад офлайн-очереди (voice/file).
 *
 * ВЫБОР (см. lib/outbox-media.ts): шифротекст живёт ФАЙЛОМ в Tauri AppCache
 * (`outbox/<tempId>.enc`), а очередь хранит только путь + plaintext-мету.
 * Почему не base64 в очередь: очередь персистится в SQLCipher и
 * перезаписывается целиком на каждое изменение — 10 МБ base64 = +33% размера,
 * полная сериализация blob'а на каждый чих и те же байты в JS-памяти (и в
 * стейте React, если положить их в Message).
 */
export interface PendingMedia {
  kind: 'voice' | 'file';
  /** Относительный путь шифротекста в AppCache — очередь хранит только путь. */
  outboxPath: string;
  /**
   * Планируемый путь в Storage (детерминирован локально, без сети).
   * Для группы: `<senderId>/g_<groupId>/v_<ts>-<rand>.enc` (voice) или
   * `<senderId>/g_<groupId>/f_<ts>-<rand>.enc` (file) — бакет выбирается
   * по `PendingMessage.type`, одинаково для DM и групп.
   */
  remotePath: string;
  nonce: string;
  mime: string;
  name?: string;
  size?: number;
  duration?: number;
  width?: number;
  height?: number;
  caption?: string;
  durationMs?: number;
  edited?: boolean;
  quality?: 'sd' | 'hd' | 'original';
  mediaKind?: 'image' | 'video';
  asDocument?: boolean;
}

/**
 * Сообщение в офлайн-очереди. Персистится через chat-cache (SQLCipher,
 * ключ `echo_queue_${userId}`), НЕ через localStorage.
 *
 * Инвариант контента:
 *  - `content` — то, что уйдёт в БД: для текста это E2EE-шифротекст,
 *    для voice/file — plaintext JSON-мета (шифруется только медиа).
 *  - `_pendingContent` — plaintext текста ТОЛЬКО для рендера пузыря
 *    (лежит в SQLCipher, как и остальные расшифрованные кэши).
 */
export interface PendingMessage extends Message {
  _pendingContent: string;
  _pending: true;
  status: 'pending' | 'sending';
  media?: PendingMedia;
  /** Офлайн-очередь: число неудачных попыток отправки (экспоненциальный backoff). */
  attempts?: number;
  /** Офлайн-очередь: epoch ms, раньше которого ретраить нельзя. */
  next_attempt_at?: number;
}

export type NetworkMode = 'direct' | 'relay' | 'normal';
export type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';
export type AppTab = 'chats' | 'feed' | 'community';
"use client";

/**
 * Описание трека для глобального мини-плеера.
 *
 * Один и тот же объект используется и пузырём в чате, и глобальным
 * провайдером: пузырь только запускает трек, а аудио-элемент, очередь,
 * прогресс и скорость живут на уровне приложения. Поэтому переход между
 * чатами не останавливает воспроизведение.
 */

import { BaseDirectory, readFile } from "@tauri-apps/plugin-fs";
import { ensureCachedFile, keyUserFor, parseFileMeta } from "@/lib/files";
import { loadVoiceUrl, parseVoiceMeta } from "@/lib/voice";
import { supabase } from "@/lib/supabase";
import {
  loadSecureMediaUrl,
  loadSignedStorageUrl,
} from "@/hooks/echo/use-secure-media";

export interface AudioTrackCover {
  src?: string | null;
  bucket: string;
  path?: string | null;
  nonce?: string | null;
  mime?: string | null;
}

export interface AudioTrack {
  /** Уникален в рамках приложения: `chatId:messageId` или `profile:<userId>`. */
  id: string;
  messageId: string;
  chatId: string;
  kind: "voice" | "file" | "profile";
  /** Для голосового — имя отправителя, для файла/профиля — название трека. */
  title: string;
  /** Вторая строка мини-плеера: исполнитель (профиль) или отправитель. */
  subtitle?: string | null;
  senderName?: string | null;
  /** Обложка для трека из профиля (в чатах остаются иконки). */
  cover?: AudioTrackCover | null;
  duration: number;
  /** Куда вернуться по клику на центр мини-плеера. */
  profileUserId?: string;
  profileChatId?: string | null;
  /** Сообщение для отказа, если источник недоступен (например, старый трек). */
  unavailableMessage?: string;
  /** Вызывается только при первом Play. */
  load: () => Promise<string | null>;
  /** Освобождение blob: URL при закрытии/смене трека. */
  dispose?: () => void;
}

export interface AudioTrackOptions {
  currentUserId?: string | null;
  groupKeyB64?: string | null;
  /** Имя отправителя для заголовка мини-плеера. */
  senderName?: string | null;
}

export interface ProfileAudioTrackData {
  id: string;
  display_name?: string | null;
  activity_type?: "music" | "custom" | null;
  activity_title?: string | null;
  activity_subtitle?: string | null;
  activity_file_url?: string | null;
  activity_audio_path?: string | null;
  activity_audio_nonce?: string | null;
  activity_cover_url?: string | null;
  activity_cover_path?: string | null;
  activity_cover_nonce?: string | null;
}

export const AUDIO_JUMP_EVENT = "echo:audio-jump";
export const AUDIO_PROFILE_JUMP_EVENT = "echo:audio-profile-jump";
export const PROFILE_TRACK_HIGHLIGHT_EVENT = "echo:profile-track-highlight";

export interface AudioJumpDetail {
  chatId: string;
  messageId: string;
}

export interface AudioProfileJumpDetail {
  profileUserId: string;
  /** Чат, из которого открыт профиль: в нём живёт правая панель. */
  chatId?: string | null;
}

/** Попросить ChatArea открыть нужный чат и подсветить сообщение. */
export function requestAudioJump(detail: AudioJumpDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<AudioJumpDetail>(AUDIO_JUMP_EVENT, { detail }));
}

/** Попросить ChatArea снова открыть профиль автора трека. */
export function requestAudioProfileJump(detail: AudioProfileJumpDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AudioProfileJumpDetail>(AUDIO_PROFILE_JUMP_EVENT, { detail }),
  );
}

/** Подсветить плашку трека, если профиль уже открыт. */
export function requestProfileTrackHighlight(profileUserId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<{ profileUserId: string }>(PROFILE_TRACK_HIGHLIGHT_EVENT, {
      detail: { profileUserId },
    }),
  );
}

export function profileTrackId(userId: string): string {
  return `profile:${userId}`;
}

const TRACKS_BUCKET = "tracks";
const TRACK_UNAVAILABLE = "Аудиофайл трека недоступен";

/** Сырые поля трека, общие для user_tracks и профиля. */
type TrackAudioRow = {
  title?: string | null;
  artist?: string | null;
  file_url?: string | null;
  audio_path?: string | null;
  audio_nonce?: string | null;
};

async function resolveStoredTrackAudio(row: TrackAudioRow): Promise<string | null> {
  if (row.audio_path && row.audio_nonce) {
    const secure = await loadSecureMediaUrl(
      TRACKS_BUCKET,
      row.audio_path,
      row.audio_nonce,
      "audio/mpeg",
    );
    if (secure) return secure;
  }
  if (row.file_url) {
    // Legacy: публичная ссылка на приватный bucket → короткоживущий signed-URL.
    const signed = await loadSignedStorageUrl(TRACKS_BUCKET, row.file_url);
    return signed || row.file_url;
  }
  return null;
}

/**
 * Трек «Сейчас играет» из профиля.
 *
 * Новые записи хранят зашифрованный audio_path/nonce прямо в activity-полях
 * профиля. Для записей до обновления путь ищем в user_tracks по владельцу и
 * названию/исполнителю. Если файла нет нигде — мини-плеер покажет аккуратный
 * тост «Аудиофайл трека недоступен», не ломая текущее воспроизведение.
 */
export function buildProfileAudioTrack(
  profile: ProfileAudioTrackData,
  chatId?: string | null,
): AudioTrack | null {
  if (!profile?.id || profile.activity_type !== "music" || !profile.activity_title) {
    return null;
  }

  const title = profile.activity_title;
  const artist = profile.activity_subtitle?.trim() || null;

  const load = async (): Promise<string | null> => {
    const own = await resolveStoredTrackAudio({
      title,
      artist,
      audio_path: profile.activity_audio_path,
      audio_nonce: profile.activity_audio_nonce,
      file_url: profile.activity_file_url,
    });
    if (own) return own;

    // Backward compatibility: профиль сохранил только название/обложку,
    // а сам зашифрованный файл остался в user_tracks.
    try {
      const { data } = await supabase
        .from("user_tracks")
        .select("title, artist, file_url, audio_path, audio_nonce, created_at")
        .eq("owner_id", profile.id)
        .order("created_at", { ascending: false })
        .limit(50);

      const rows = (data ?? []) as TrackAudioRow[];
      const normalizedTitle = title.trim().toLowerCase();
      const normalizedArtist = artist?.toLowerCase() ?? null;
      const matches = rows.filter(
        (row) => (row.title ?? "").trim().toLowerCase() === normalizedTitle,
      );
      const match = matches.find(
        (row) =>
          !normalizedArtist ||
          (row.artist ?? "").trim().toLowerCase() === normalizedArtist,
      ) ?? matches[0];

      if (match) return resolveStoredTrackAudio(match);
    } catch (err) {
      console.warn("[AUDIO-PROFILE] user_tracks lookup failed:", err);
    }

    return null;
  };

  return {
    id: profileTrackId(profile.id),
    messageId: "activity",
    chatId: chatId || `profile:${profile.id}`,
    kind: "profile",
    title,
    subtitle: artist,
    senderName: profile.display_name ?? null,
    cover: {
      src: profile.activity_cover_url,
      bucket: TRACKS_BUCKET,
      path: profile.activity_cover_path,
      nonce: profile.activity_cover_nonce,
      mime: "image/webp",
    },
    duration: 0,
    profileUserId: profile.id,
    profileChatId: chatId ?? null,
    unavailableMessage: TRACK_UNAVAILABLE,
    load,
  };
}

export function audioTrackId(chatId: string, messageId: string): string {
  return `${chatId}:${messageId}`;
}

const isPendingMessage = (msg: any): boolean =>
  Boolean(msg?._pending) || msg?.status === "pending" || msg?.status === "sending";

/**
 * Собрать трек из сообщения. Возвращает null для всего, что нельзя играть:
 * pending-сообщения, обычные файлы, стикеры и т.п.
 */
export function buildAudioTrack(
  msg: any,
  chatId: string | null | undefined,
  options: AudioTrackOptions = {},
): AudioTrack | null {
  if (!msg || !chatId || isPendingMessage(msg)) return null;

  const messageId = String(msg.id ?? (msg as any).temp_id ?? "");
  if (!messageId) return null;

  const currentUserId = options.currentUserId ?? null;

  if (msg.type === "voice") {
    const meta = (msg as any).voice ?? parseVoiceMeta(msg.content);
    if (!meta?.path || !meta?.nonce) return null;

    // Ключ — вторая сторона DH: свои → meta.to, входящие → sender_id.
    const keyUserId = msg.sender_id === currentUserId
      ? (meta.to ?? currentUserId ?? msg.sender_id ?? "")
      : (msg.sender_id ?? "");
    if (!keyUserId) return null;

    const fallbackTitle = msg.sender_id === currentUserId ? "Вы" : "Голосовое сообщение";
    return {
      id: audioTrackId(chatId, messageId),
      messageId,
      chatId,
      kind: "voice",
      title: options.senderName || fallbackTitle,
      senderName: options.senderName ?? null,
      duration: Number(meta.duration) || Number(msg.media_duration) || 0,
      load: () => loadVoiceUrl(meta, keyUserId, options.groupKeyB64),
    };
  }

  if (msg.type === "file") {
    const meta = parseFileMeta(msg.content);
    if (!meta?.path || !meta.mime?.startsWith("audio/")) return null;

    const keyUserId = keyUserFor(msg, meta.to, currentUserId ?? undefined);
    if (!keyUserId) return null;

    let objectUrl: string | null = null;
    return {
      id: audioTrackId(chatId, messageId),
      messageId,
      chatId,
      kind: "file",
      title: meta.name || "Аудиофайл",
      senderName: options.senderName ?? null,
      duration: 0,
      load: async () => {
        if (objectUrl) return objectUrl;
        // Тот же путь, что и у встроенного плеера: сначала кэш приложения,
        // затем чтение расшифрованных байт в blob: URL.
        const rel = await ensureCachedFile(meta, keyUserId, options.groupKeyB64);
        const bytes = await readFile(rel, { baseDir: BaseDirectory.AppCache });
        objectUrl = URL.createObjectURL(
          new Blob([bytes as unknown as BlobPart], { type: meta.mime || "audio/mpeg" }),
        );
        return objectUrl;
      },
      dispose: () => {
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
      },
    };
  }

  return null;
}

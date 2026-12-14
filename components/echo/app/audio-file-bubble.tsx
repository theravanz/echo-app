"use client";

/**
 * Мини-плеер для файлов с mime `audio/*` прямо в баббле (как mp3 в Telegram).
 *
 * Состояние воспроизведения живёт в глобальном AudioPlayerProvider:
 *  • переход в другой чат не пересоздаёт <audio> и не сбрасывает позицию;
 *  • мини-плеер под шапкой и этот баббл читают один и тот же прогресс;
 *  • очередь consecutive-аудио приходит из ChatArea (getAudioQueue).
 *
 * Ленивая загрузка: сеть/расшифровка — ТОЛЬКО при первом Play
 * (ensureCachedFile → readFile → blob: URL создаёт глобальный провайдер).
 */

import React, { useRef } from "react";
import { cn } from "@/lib/utils";
import type { FileMeta } from "@/lib/files";
import type { ForwardMeta } from "@/lib/forward-meta";
import {
  audioTrackId,
  buildAudioTrack,
  type AudioTrack,
} from "@/lib/audio-tracks";
import { useAudioPlayer } from "./audio-player-provider";
import { ForwardedHeader } from "./forwarded-header";
import {
  TbPlayerPlayFilled as Play,
  TbPlayerPauseFilled as Pause,
} from "react-icons/tb";

const formatBytes = (n: number) =>
  n < 1024 ? `${n} Б` : n < 1048576 ? `${(n / 1024).toFixed(1)} КБ` : `${(n / 1048576).toFixed(1)} МБ`;

/** Позиция/длительность в стиле VoiceBubble ("3:42"); без метаданных — "—:—". */
const formatClock = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—:—";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

export interface AudioFileBubbleProps {
  msg: any;
  meta: FileMeta;
  isMe: boolean;
  /** Групповой ключ (msg_key_0) — для v=3 файлов. */
  groupKeyB64?: string | null;
  chatId: string;
  senderName?: string | null;
  currentUserId?: string | null;
  getAudioQueue?: (messageId: string) => AudioTrack[];
  /** Клик по подписи источника у пересланного аудиофайла. */
  onOpenForward?: (forward: ForwardMeta) => void;
}

export function AudioFileBubble({
  msg,
  meta,
  isMe,
  groupKeyB64,
  chatId,
  senderName,
  currentUserId,
  getAudioQueue,
  onOpenForward,
}: AudioFileBubbleProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const {
    current,
    isPlaying,
    isLoading,
    currentTime,
    duration,
    play,
    toggle: togglePlayback,
    seek: seekPlayback,
  } = useAudioPlayer();

  const messageId = String(msg?.id ?? "");
  const trackId = audioTrackId(chatId, messageId);
  const active = current?.id === trackId;
  const playing = active && isPlaying;
  const loading = active && isLoading;
  const total = active ? duration : 0;
  const progress = active && total > 0
    ? Math.min(1, Math.max(0, currentTime / total))
    : 0;

  function toggle(e: React.MouseEvent) {
    e.stopPropagation();
    if (active) {
      togglePlayback();
      return;
    }
    const track = buildAudioTrack(msg, chatId, {
      currentUserId,
      groupKeyB64,
      senderName,
    });
    if (!track) return;
    play(track, getAudioQueue?.(messageId) ?? []);
  }

  /** Seek клика/тапа по линейному прогресс-бару. */
  function seek(e: React.PointerEvent<HTMLDivElement>) {
    e.stopPropagation();
    const bar = barRef.current;
    if (!bar || !active || total <= 0) return;
    const rect = bar.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    seekPlayback(ratio * total);
  }

  // Свои сообщения — светлый пузырь (primary-foreground), поэтому заливка
  // прогресса тёмная, а у входящих (тёмный пузырь) — светлая/primary.
  const fill = isMe ? "var(--primary-foreground)" : "var(--primary)";
  const track = isMe ? "color-mix(in oklch, var(--primary-foreground) 25%, transparent)" : "rgba(255,255,255,0.25)";

  return (
    <div
      className={cn(
        "flex flex-col rounded-2xl px-3 py-2.5 select-none",
        "w-[min(300px,calc(100vw-110px))] min-w-[220px]",
        isMe
          ? "bg-primary/90 text-primary-foreground"
          : "bg-zinc-800/90 border border-white/10 text-white backdrop-blur-md"
      )}
    >
      {meta.forward && (
        <ForwardedHeader forward={meta.forward} isMe={isMe} onOpen={onOpenForward} />
      )}
      <div className="flex items-center gap-3">
      {/* Круглая кнопка Play/Pause — как у VoiceBubble (единый язык бабблов). */}
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? "Пауза" : "Воспроизвести"}
        className={cn(
          "h-10 w-10 rounded-full flex items-center justify-center shrink-0 transition-all",
          "hover:scale-105 active:scale-95",
          isMe
            ? "bg-primary-foreground text-primary hover:bg-primary-foreground/85"
            : "bg-primary text-primary-foreground shadow-md shadow-primary/30 hover:bg-primary/90",
          loading && "opacity-70"
        )}
      >
        {loading ? (
          <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
            <path className="opacity-90" d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
          </svg>
        ) : playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
      </button>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-semibold truncate">{meta.name}</span>
          <span className="ml-auto text-[11px] font-medium opacity-70 tabular-nums shrink-0">
            {formatClock(total)}
          </span>
        </div>

        {/* Тонкий ЛИНЕЙНЫЙ прогресс (волна — только у голосовых). */}
        <div
          ref={barRef}
          onPointerDown={seek}
          className={cn("relative mt-1.5 h-1 w-full rounded-full", active && "cursor-pointer")}
          style={{ background: track }}
        >
          <div
            className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-150 ease-linear"
            style={{ width: `${Math.round(progress * 100)}%`, background: fill }}
          />
        </div>

        <div className="mt-1 text-[11px] opacity-70 tabular-nums">
          {loading ? "Загрузка…" : formatBytes(meta.size)}
        </div>
      </div>
      </div>
    </div>
  );
}

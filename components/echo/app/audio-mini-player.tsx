"use client";

import { useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  TbPlayerPlayFilled as Play,
  TbPlayerPauseFilled as Pause,
  TbX as CloseIcon,
  TbMicrophone as VoiceIcon,
  TbMusic as MusicIcon,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import {
  requestAudioJump,
  requestAudioProfileJump,
} from "@/lib/audio-tracks";
import { SecureImage } from "./secure-image";
import { useAudioPlayer } from "./audio-player-provider";

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Компактная плавающая капсула под шапкой текущего экрана.
 * Монтируется и в ChatArea, и в ChatSidebar — контекст один, поэтому
 * одновременно виден только один экземпляр (условие рендера снаружи).
 */
export function AudioMiniPlayer() {
  const {
    current,
    isPlaying,
    isLoading,
    currentTime,
    duration,
    playbackRate,
    toggle,
    seek,
    cycleRate,
    close,
  } = useAudioPlayer();

  const barRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const total = duration > 0 ? duration : current?.duration || 0;
  const progress = total > 0 ? Math.min(1, Math.max(0, currentTime / total)) : 0;

  const seekFromPointer = (clientX: number) => {
    const bar = barRef.current;
    if (!bar || total <= 0) return;
    const rect = bar.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    seek(ratio * total);
  };

  return (
    <AnimatePresence initial={false}>
      {current && (
        <motion.div
          key="audio-mini-player"
          initial={{ opacity: 0, y: -8, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -8, scale: 0.985 }}
          transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          style={{ willChange: "transform, opacity" }}
          className="relative z-20 mx-3 mt-1.5 shrink-0 transform-gpu"
        >
          <div
            className={cn(
              "relative flex items-center gap-1.5 overflow-hidden rounded-2xl border border-white/10",
              "bg-zinc-950/70 backdrop-blur-md shadow-lg shadow-black/25",
              "min-h-[40px] pl-1.5 pr-1.5 py-1",
            )}
          >
            {/* Play / Pause */}
            <button
              type="button"
              onClick={toggle}
              aria-label={isPlaying ? "Пауза" : "Воспроизвести"}
              className={cn(
                "grid h-7 w-7 shrink-0 place-items-center rounded-full transition-all",
                "bg-primary text-primary-foreground hover:bg-primary/90 active:scale-95",
              )}
            >
              <AnimatePresence initial={false} mode="wait">
                <motion.span
                  key={isLoading ? "loading" : isPlaying ? "pause" : "play"}
                  initial={{ opacity: 0, scale: 0.78 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.78 }}
                  transition={{ duration: 0.12, ease: "easeOut" }}
                  className="grid place-items-center"
                >
                  {isLoading ? (
                    <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                      <path className="opacity-90" d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                    </svg>
                  ) : isPlaying ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="ml-0.5 h-3.5 w-3.5" />
                  )}
                </motion.span>
              </AnimatePresence>
            </button>

            {/* Центр: название/отправитель + время. Клик — переход к сообщению. */}
            <button
              type="button"
              onClick={() => {
                if (current.kind === "profile" && current.profileUserId) {
                  requestAudioProfileJump({
                    profileUserId: current.profileUserId,
                    chatId: current.profileChatId,
                  });
                  return;
                }
                requestAudioJump({ chatId: current.chatId, messageId: current.messageId });
              }}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1 py-0.5 text-left transition-colors hover:bg-white/[0.04]"
              aria-label={current.kind === "profile" ? "Открыть профиль" : "Перейти к сообщению"}
            >
              <span className="relative grid h-6 w-6 shrink-0 place-items-center overflow-hidden rounded-lg bg-white/[0.06] text-zinc-400">
                {current.kind === "profile" && current.cover ? (
                  <SecureImage
                    src={current.cover.src}
                    bucket={current.cover.bucket}
                    path={current.cover.path}
                    nonce={current.cover.nonce}
                    mime={current.cover.mime}
                    className="h-full w-full object-cover"
                    loading="eager"
                    fallback={<MusicIcon className="h-3.5 w-3.5" />}
                  />
                ) : current.kind === "voice" ? (
                  <VoiceIcon className="h-3.5 w-3.5" />
                ) : (
                  <MusicIcon className="h-3.5 w-3.5" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium leading-4 text-zinc-100">
                  {current.title}
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-[10px] font-medium leading-3 text-zinc-400">
                  {current.subtitle && (
                    <span className="min-w-0 flex-1 truncate">{current.subtitle}</span>
                  )}
                  <span className={cn("tabular-nums", !current.subtitle && "flex-1")}>
                    {formatClock(currentTime)} / {formatClock(total)}
                  </span>
                </span>
              </span>
            </button>

            {/* Скорость: 1× → 1.5× → 2× */}
            <button
              type="button"
              onClick={cycleRate}
              aria-label={`Скорость воспроизведения ${playbackRate}×`}
              className={cn(
                "grid h-6 min-w-[30px] shrink-0 place-items-center rounded-lg px-1.5",
                "bg-white/[0.06] text-[10px] font-bold text-zinc-300 tabular-nums",
                "hover:bg-white/10 hover:text-white active:scale-95 transition-all",
              )}
            >
              {playbackRate}×
            </button>

            {/* Закрыть: стоп + сброс аудио + плавное скрытие */}
            <button
              type="button"
              onClick={close}
              aria-label="Закрыть плеер"
              className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-zinc-400 transition-colors hover:bg-white/10 hover:text-white active:scale-95"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>

            {/* Тонкий интерактивный прогресс вдоль нижней границы. */}
            <div
              ref={barRef}
              role="slider"
              tabIndex={0}
              aria-label="Позиция воспроизведения"
              aria-valuemin={0}
              aria-valuemax={Math.round(total)}
              aria-valuenow={Math.round(currentTime)}
              onPointerDown={(e) => {
                e.stopPropagation();
                draggingRef.current = true;
                e.currentTarget.setPointerCapture?.(e.pointerId);
                seekFromPointer(e.clientX);
              }}
              onPointerMove={(e) => {
                if (!draggingRef.current) return;
                seekFromPointer(e.clientX);
              }}
              onPointerUp={(e) => {
                draggingRef.current = false;
                seekFromPointer(e.clientX);
                e.currentTarget.releasePointerCapture?.(e.pointerId);
              }}
              onPointerCancel={() => { draggingRef.current = false; }}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") seek(currentTime + 5);
                if (e.key === "ArrowLeft") seek(currentTime - 5);
              }}
              className="absolute inset-x-2 bottom-0 h-2 cursor-pointer touch-none"
            >
              <div className="absolute inset-x-0 bottom-0 h-[2px] rounded-full bg-white/15">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-100 ease-linear"
                  style={{ width: `${progress * 100}%` }}
                />
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

"use client";

/**
 * Глобальный аудиоплеер приложения.
 *
 * Живёт выше ChatArea/ChatSidebar, поэтому:
 *  • переключение диалога не пересоздаёт <audio> и не останавливает трек;
 *  • мини-плеер и волна в пузыре читают одно и то же состояние;
 *  • очередь (автопереход) сохраняется после выхода из чата.
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import type { AudioTrack } from "@/lib/audio-tracks";

const PLAYBACK_RATES = [1, 1.5, 2] as const;
type PlaybackRate = (typeof PLAYBACK_RATES)[number];

interface AudioPlayerContextValue {
  current: AudioTrack | null;
  isPlaying: boolean;
  isLoading: boolean;
  currentTime: number;
  duration: number;
  playbackRate: PlaybackRate;
  play: (track: AudioTrack, queue?: AudioTrack[]) => void;
  toggle: () => void;
  seek: (seconds: number) => void;
  cycleRate: () => void;
  close: () => void;
}

const AudioPlayerContext = createContext<AudioPlayerContextValue | null>(null);

export function useAudioPlayer(): AudioPlayerContextValue {
  const value = useContext(AudioPlayerContext);
  if (!value) {
    throw new Error("useAudioPlayer must be used inside <AudioPlayerProvider>");
  }
  return value;
}

export function AudioPlayerProvider({ children }: { children: React.ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const currentRef = useRef<AudioTrack | null>(null);
  const queueRef = useRef<AudioTrack[]>([]);
  const rateRef = useRef<PlaybackRate>(1);
  const durationRef = useRef(0);
  /** Защита от гонки: старый await load() не должен запускать новый трек. */
  const loadTokenRef = useRef(0);
  /** Синхронный флаг загрузки: toggle не должен продолжать старый src. */
  const loadingRef = useRef(false);

  const [current, setCurrent] = useState<AudioTrack | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1);

  useEffect(() => {
    durationRef.current = duration;
  }, [duration]);

  const startTrack = useCallback((track: AudioTrack, queue: AudioTrack[] = []) => {
    const audio = audioRef.current;
    const token = ++loadTokenRef.current;
    const previous = currentRef.current;

    // Сначала пауза, затем освобождаем blob предыдущего файла.
    if (audio) audio.pause();
    if (previous && previous !== track) {
      previous.dispose?.();
    }

    currentRef.current = track;
    queueRef.current = queue;
    loadingRef.current = true;
    setCurrent(track);
    setIsLoading(true);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(track.duration || 0);

    if (audio) {
      // Сбрасываем старый источник, чтобы случайный toggle во время
      // расшифровки нового трека не запустил предыдущее аудио.
      audio.removeAttribute("src");
      audio.load();
      audio.playbackRate = rateRef.current;
    }

    void (async () => {
      try {
        const url = await track.load();
        if (token !== loadTokenRef.current) {
          // Пока шла расшифровка, трек закрыли/сменили — не оставляем blob.
          track.dispose?.();
          return;
        }
        const el = audioRef.current;
        if (!el) {
          loadingRef.current = false;
          return;
        }
        if (!url) {
          loadingRef.current = false;
          setIsLoading(false);
          setIsPlaying(false);
          toast.error(track.unavailableMessage || "Не удалось воспроизвести аудио");
          return;
        }

        el.src = url;
        el.playbackRate = rateRef.current;
        el.currentTime = 0;
        loadingRef.current = false;
        setIsLoading(false);
        // Warm the next queue item while this one plays. The track owns its
        // cache/object URL and will dispose it when it is replaced or closed.
        const nextTrack = queueRef.current[0];
        if (nextTrack) {
          void nextTrack.load().catch((err) => {
            console.debug("[AUDIO-PLAYER] next-track prefetch skipped:", err);
          });
        }
        await el.play();
        if (token !== loadTokenRef.current) return;
        setIsPlaying(true);
      } catch (err) {
        if (token !== loadTokenRef.current) return;
        console.error("[AUDIO-PLAYER] play failed:", err);
        loadingRef.current = false;
        setIsLoading(false);
        setIsPlaying(false);
        toast.error("Не удалось воспроизвести аудио");
      }
    })();
  }, []);

  const play = useCallback((track: AudioTrack, queue: AudioTrack[] = []) => {
    startTrack(track, queue);
  }, [startTrack]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    const track = currentRef.current;
    if (!audio || !track) return;
    // Пока декодируется/скачивается новый трек, старый src уже очищен —
    // продолжать нечего, ждём завершения загрузки.
    if (loadingRef.current) return;

    if (!audio.paused) {
      audio.pause();
      setIsPlaying(false);
      return;
    }

    // Трек уже был загружен и стоит на паузе — просто продолжаем.
    if (audio.src) {
      const total = Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : durationRef.current;
      if (audio.ended || (total > 0 && audio.currentTime >= total - 0.05)) {
        audio.currentTime = 0;
      }
      void audio.play()
        .then(() => setIsPlaying(true))
        .catch((err) => {
          console.error("[AUDIO-PLAYER] resume failed:", err);
          setIsPlaying(false);
        });
      return;
    }

    // Источник ещё не был установлен (например, ошибка загрузки) — пробуем снова.
    startTrack(track, queueRef.current);
  }, [startTrack]);

  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const total = Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : durationRef.current;
    const max = total > 0 ? total : Math.max(0, seconds);
    const target = Math.min(Math.max(0, seconds), max);
    try {
      audio.currentTime = target;
      setCurrentTime(target);
    } catch {
      // Метка ещё не загружена — браузер сам применит позицию после metadata.
    }
  }, []);

  const cycleRate = useCallback(() => {
    const index = PLAYBACK_RATES.indexOf(rateRef.current);
    const next = PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length];
    rateRef.current = next;
    setPlaybackRate(next);
    const audio = audioRef.current;
    if (audio) audio.playbackRate = next;
  }, []);

  const close = useCallback(() => {
    ++loadTokenRef.current;
    loadingRef.current = false;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    currentRef.current?.dispose?.();
    currentRef.current = null;
    queueRef.current = [];
    rateRef.current = 1;
    setCurrent(null);
    setIsPlaying(false);
    setIsLoading(false);
    setCurrentTime(0);
    setDuration(0);
    setPlaybackRate(1);
  }, []);

  const handleEnded = useCallback(() => {
    setIsPlaying(false);
    const audio = audioRef.current;
    const total = audio && Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : durationRef.current;
    setCurrentTime(total);

    const nextQueue = queueRef.current;
    if (nextQueue.length === 0) return;
    const [next, ...rest] = nextQueue;
    queueRef.current = rest;
    startTrack(next, rest);
  }, [startTrack]);

  const value = useMemo<AudioPlayerContextValue>(() => ({
    current,
    isPlaying,
    isLoading,
    currentTime,
    duration,
    playbackRate,
    play,
    toggle,
    seek,
    cycleRate,
    close,
  }), [
    current,
    isPlaying,
    isLoading,
    currentTime,
    duration,
    playbackRate,
    play,
    toggle,
    seek,
    cycleRate,
    close,
  ]);

  return (
    <AudioPlayerContext.Provider value={value}>
      {children}
      <audio
        ref={audioRef}
        hidden
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
          e.currentTarget.playbackRate = rateRef.current;
        }}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime || 0);
        }}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={handleEnded}
        onError={(e) => {
          if (!currentRef.current) return;
          // Очистка src при close() не должна выглядеть как ошибка трека.
          if (!e.currentTarget.getAttribute("src")) return;
          loadingRef.current = false;
          setIsLoading(false);
          setIsPlaying(false);
        }}
      />
    </AudioPlayerContext.Provider>
  );
}

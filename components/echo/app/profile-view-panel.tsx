"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import {
  TbChevronLeft as ChevronLeft,
  TbDotsVertical as MoreVertical,
  TbMessageCircle as MessageCircle,
  TbPhone as Phone,
  TbVideo as Video,
  TbBell as Bell,
  TbBellOff as BellOff,
  TbMusic as Music,
  TbSpeakerphone as Megaphone,
  TbChevronRight as ChevronRight,
  TbQrcode as QrCode,
  TbPhoto as ImageIcon,
  TbPlayerPlay as Play,
  TbPlayerPause as Pause,
  TbX as X,
  TbFlag as Flag,
  TbBan as Ban,
  TbTrash as Trash2,
  TbAt as At,
  TbCalendar as Calendar,
  TbGift as GiftIcon,
  TbShare2,
  TbUserPlus,
  TbUserMinus,
} from "react-icons/tb";
import { cn, safeChar } from "@/lib/utils";
import {
  buildProfileAudioTrack,
  PROFILE_TRACK_HIGHLIGHT_EVENT,
} from "@/lib/audio-tracks";
import { SecureImage } from "./secure-image";
import { SecureAvatar } from "./secure-avatar";
import type { ShieldMediaV2Meta } from "@/lib/media";
import { useAudioPlayer } from "./audio-player-provider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";

/* ============================================================= */
/*  Types                                                          */
/* ============================================================= */

export interface ProfileGift {
  id: string;
  emoji: string;
  name: string;
}

export interface ProfilePublication {
  id: string;
  media_type: "image" | "video";
  thumbnail_url: string | null;
  storage_path?: string | null;
  thumbnail_nonce?: string | null;
  media_mime?: string | null;
}

export interface ProfileStory {
  id: string;
  media_url: string;
  media_type: "image" | "video";
}

export interface ViewedProfile {
  id: string;
  display_name: string;
  username: string;
  avatar_url: string | null;
  avatar_color?: string | null;
  avatar_storage_path?: string | null;
  avatar_nonce?: string | null;
  avatar_mime?: string | null;
  avatar_version?: number | null;
  avatar_media_id?: string | null;
  avatar_key_id?: string | null;
  avatar_format?: number | null;
  avatar_media?: ShieldMediaV2Meta | null;
  bio: string | null;
  background: string | null;
  status_emoji: string | null;
  birth_date?: string | null;
  birth_date_hide_year?: boolean;
  is_online: boolean;
  last_seen_label: string | null;
  activity_type: "music" | "custom" | null;
  activity_title: string | null;
  activity_subtitle: string | null;
  activity_cover_url?: string | null;
  activity_cover_path?: string | null;
  activity_cover_nonce?: string | null;
  /** Зашифрованный аудиофайл трека (новые записи). */
  activity_audio_path?: string | null;
  activity_audio_nonce?: string | null;
  activity_file_url?: string | null;
  channel_name: string | null;
  channel_username: string | null;
  channel_subscribers: number | null;
  gifts: ProfileGift[];
  publications: ProfilePublication[];
  stories?: ProfileStory[];
}

/* ============================================================= */
/*  Constants                                                      */
/* ============================================================= */

const BACKGROUND_PRESETS: Record<string, string> = {
  violet:
    "radial-gradient(circle at 25% 20%,#4a3d8f,transparent 55%),radial-gradient(circle at 75% 70%,#2a2440,transparent 60%),#0d0d14",
  teal: "radial-gradient(circle at 70% 20%,#1a4a4a,transparent 55%),radial-gradient(circle at 20% 80%,#123028,transparent 60%),#0a1614",
  rose: "radial-gradient(circle at 30% 70%,#5a2a3a,transparent 55%),radial-gradient(circle at 80% 20%,#2a1420,transparent 60%),#150a10",
  amber:
    "radial-gradient(circle at 50% 30%,#4a3a1a,transparent 55%),radial-gradient(circle at 20% 80%,#2a2010,transparent 60%),#14100a",
};

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

/* ============================================================= */
/*  Helpers                                                        */
/* ============================================================= */

function resolveBackground(bg: string | null) {
  if (!bg) return BACKGROUND_PRESETS.violet;
  if (bg in BACKGROUND_PRESETS) return BACKGROUND_PRESETS[bg];
  if (bg.startsWith("http")) return `url(${bg}) center/cover`;
  return bg;
}

function formatBirthDateDisplay(dateStr: string | null, hideYear?: boolean): string {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  const day = date.getDate();
  const month = MONTHS[date.getMonth()];
  const year = date.getFullYear();
  if (hideYear) return `${day} ${month}`;
  return `${day} ${month} ${year}`;
}

function calculateAge(birthDate: string): number | null {
  const birth = new Date(birthDate);
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const monthDiff = today.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
    age--;
  }
  return age > 0 ? age : null;
}

function ageWord(age: number): string {
  if (age % 10 === 1 && age % 100 !== 11) return "год";
  if (age % 10 >= 2 && age % 10 <= 4 && (age % 100 < 10 || age % 100 >= 20)) return "года";
  return "лет";
}

/* ============================================================= */
/*  Main Component                                                 */
/* ============================================================= */

export function ProfileViewPanel({
  profile,
  onClose,
  onMuteToggle,
  onBlock,
  onReport,
  onClearHistory,
  onCall,
  onVideoCall,
  isMuted,
  isContact,
  contactBusy,
  onToggleContact,
  chatId,
  isOwn = false,
  variant = "column",
}: {
  profile: ViewedProfile;
  onClose: () => void;
  /** column — обычная колонка 360–400px; wide — fill-режим с центрированием. */
  variant?: "column" | "wide";
  /** Это собственный профиль (владельцу можно расшифровать свой legacy v1). */
  isOwn?: boolean;
  /** Чат, из которого открыт профиль: нужен для возврата из мини-плеера. */
  chatId?: string | null;
  onMuteToggle?: () => void;
  onBlock?: () => void;
  onReport?: () => void;
  onClearHistory?: () => void;
  onCall?: () => void;
  onVideoCall?: () => void;
  isMuted?: boolean;
  isContact?: boolean;
  contactBusy?: boolean;
  onToggleContact?: () => void;
}) {
  const [avatarLevel, setAvatarLevel] = useState<0 | 1 | 2>(0);
  const isMobile = typeof window !== "undefined" && "ontouchstart" in window;

  const hasStories = (profile.stories?.length ?? 0) > 0;
  const hasActivity = !!profile.activity_title;
  const age = profile.birth_date && !profile.birth_date_hide_year ? calculateAge(profile.birth_date) : null;

  // ─── «Сейчас играет»: трек профиля живёт в глобальном мини-плеере ───
  const {
    current,
    isPlaying,
    isLoading,
    currentTime,
    duration,
    play,
    toggle,
  } = useAudioPlayer();
  const profileTrack = useMemo(
    () => buildProfileAudioTrack(profile, chatId),
    [profile, chatId],
  );
  const isCurrentTrack = Boolean(profileTrack && current?.id === profileTrack.id);
  const isTrackPlaying = isCurrentTrack && isPlaying;
  const isTrackLoading = isCurrentTrack && isLoading;
  const trackTotal = isCurrentTrack && duration > 0
    ? duration
    : profileTrack?.duration || 0;
  const trackProgress = isCurrentTrack && trackTotal > 0
    ? Math.min(1, Math.max(0, currentTime / trackTotal))
    : 0;
  const [trackHighlighted, setTrackHighlighted] = useState(false);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const onHighlight = (event: Event) => {
      const detail = (event as CustomEvent<{ profileUserId?: string }>).detail;
      if (detail?.profileUserId !== profile.id) return;
      setTrackHighlighted(true);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setTrackHighlighted(false), 1400);
    };
    window.addEventListener(PROFILE_TRACK_HIGHLIGHT_EVENT, onHighlight as EventListener);
    return () => {
      window.removeEventListener(PROFILE_TRACK_HIGHLIGHT_EVENT, onHighlight as EventListener);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, [profile.id]);

  const handleTrackClick = () => {
    if (profile.activity_type !== "music") return;
    if (!profileTrack) {
      toast.error("Аудиофайл трека недоступен");
      return;
    }
    // Тот же трек — Play/Pause; другой трек/голосовое — стоп и запуск.
    if (isCurrentTrack) toggle();
    else play(profileTrack);
  };

  return (
    <div className="flex w-full min-w-0 flex-col h-full bg-background text-foreground overflow-hidden">
      <div className="flex w-full min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
        <div className={cn("w-full min-w-0", variant === "wide" && "mx-auto max-w-[560px]")}>
        {/* Banner + avatar */}
        <div
          className={cn(
            "relative overflow-hidden transition-[height] duration-500 ease-out",
            avatarLevel > 0 ? "h-[280px]" : "h-[190px]"
          )}
        >
          <div className="absolute inset-0" style={{ background: resolveBackground(profile.background) }} />
          <div className="absolute inset-0 bg-gradient-to-b from-transparent via-transparent to-[#0a0a0d]" />

          <motion.button
            whileTap={{ scale: 0.9 }}
            onClick={onClose}
            className="absolute top-4 left-4 z-10 w-9 h-9 rounded-full bg-black/40 backdrop-blur-sm flex items-center justify-center"
          >
            <ChevronLeft className="w-4 h-4" />
          </motion.button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="absolute top-4 right-4 z-10 w-9 h-9 rounded-full bg-black/40 backdrop-blur-sm flex items-center justify-center"
              >
                <MoreVertical className="w-4 h-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56 rounded-2xl border-white/10 bg-background/95 backdrop-blur-3xl p-2">
              <DropdownMenuItem onClick={onMuteToggle} className="rounded-xl gap-3 py-2.5 cursor-pointer">
                {isMuted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
                {isMuted ? "Включить уведомления" : "Отключить уведомления"}
              </DropdownMenuItem>
              {onToggleContact && (
                <DropdownMenuItem
                  onClick={onToggleContact}
                  disabled={contactBusy}
                  className="rounded-xl gap-3 py-2.5 cursor-pointer"
                >
                  {isContact ? <TbUserMinus className="w-4 h-4" /> : <TbUserPlus className="w-4 h-4" />}
                  {isContact ? "Удалить из контактов" : "Сохранить контакт"}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={onClearHistory} className="rounded-xl gap-3 py-2.5 cursor-pointer">
                <Trash2 className="w-4 h-4" />
                Очистить историю переписки
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-white/5" />
              <DropdownMenuItem onClick={onReport} className="rounded-xl gap-3 py-2.5 cursor-pointer text-amber-400">
                <Flag className="w-4 h-4" />
                Пожаловаться
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onBlock} className="rounded-xl gap-3 py-2.5 cursor-pointer text-destructive">
                <Ban className="w-4 h-4" />
                Заблокировать
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Avatar — level 0 (normal) */}
          <AnimatePresence>
            {avatarLevel === 0 && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className="absolute left-1/2 -translate-x-1/2 bottom-6 z-[5] flex flex-col items-center"
              >
                <div className="rounded-full p-[3px]" style={{ background: hasStories ? "conic-gradient(from 0deg, var(--primary), #7dd3fc, var(--primary))" : "transparent" }}>
                  <motion.button
                    whileTap={{ scale: 0.95 }}
                    onClick={() => {
                      if (isMobile) setAvatarLevel(1);
                      else setAvatarLevel(2);
                    }}
                    className="group relative w-[92px] h-[92px] rounded-full overflow-hidden bg-muted border-4 border-[#0a0a0d] flex items-center justify-center font-bold text-4xl text-primary"
                  >
                    <SecureAvatar src={profile.avatar_url} bucket="avatars" path={profile.avatar_storage_path} nonce={profile.avatar_nonce} mime={profile.avatar_mime} media={profile.avatar_media} allowLegacyV1={isOwn} className="w-full h-full object-cover" fallback={safeChar(profile.display_name || profile.username)} />
                    <div className="absolute inset-0 bg-background/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                      <TbShare2 className="w-5 h-5" />
                    </div>
                  </motion.button>
                </div>

                {/* Ник по центру под аватаром */}
                <div className="mt-3 text-center px-4 max-w-full">
                  <div className="text-[20px] font-bold flex items-center justify-center gap-1.5">
                    <span className="truncate">{profile.display_name}</span>
                    {profile.status_emoji && <span className="text-base leading-none shrink-0">{profile.status_emoji}</span>}
                  </div>
                  <div className="text-[13px] text-muted-foreground mt-1">
                    {profile.is_online ? "в сети" : profile.last_seen_label || "не в сети"}
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Avatar overlay — level 1 (banner fill, mobile) */}
          <AnimatePresence>
            {avatarLevel === 1 && (
              <motion.div
                initial={{ y: "100%", opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={{ y: "100%", opacity: 0 }}
                transition={{ type: "spring", damping: 30, stiffness: 280 }}
                drag="y"
                dragConstraints={{ top: 0 }}
                dragElastic={0.1}
                onDragEnd={(_, info) => {
                  if (info.offset.y < -150 || info.velocity.y < -500) setAvatarLevel(2);
                  else if (info.offset.y > 80) setAvatarLevel(0);
                }}
                className="absolute inset-0 z-40 bg-background"
              >
                <div className="absolute inset-0">
                  <SecureAvatar src={profile.avatar_url} bucket="avatars" path={profile.avatar_storage_path} nonce={profile.avatar_nonce} mime={profile.avatar_mime} media={profile.avatar_media} allowLegacyV1={isOwn} className="w-full h-full object-cover" fallback={<div className="w-full h-full bg-muted flex items-center justify-center text-6xl font-bold text-primary">{safeChar(profile.display_name || profile.username)}</div>} />
                </div>
                {/* Блюр-градиент снизу */}
                <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-[#0a0a0d] via-[#0a0a0d]/60 to-transparent backdrop-blur-sm" />
                {/* Ник и статус слева */}
                <motion.div
                  initial={{ x: "-50%", opacity: 0, scale: 0.9 }}
                  animate={{ x: 0, opacity: 1, scale: 1 }}
                  transition={{ delay: 0.15, type: "spring", stiffness: 300, damping: 30 }}
                  className="absolute bottom-6 left-5 right-5 flex items-end justify-between"
                >
                  <div className="min-w-0">
                    <div className="text-[22px] font-bold flex items-center gap-1.5">
                      <span className="truncate">{profile.display_name}</span>
                      {profile.status_emoji && <span className="text-lg shrink-0">{profile.status_emoji}</span>}
                    </div>
                    <div className="text-[13px] text-foreground/80 mt-1">
                      {profile.is_online ? "в сети" : profile.last_seen_label || "не в сети"}
                    </div>
                  </div>
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    onClick={() => setAvatarLevel(0)}
                    className="w-10 h-10 rounded-full bg-background/50 backdrop-blur flex items-center justify-center"
                  >
                    <X className="w-4 h-4" />
                  </motion.button>
                </motion.div>
                <div className="absolute top-4 left-1/2 -translate-x-1/2 text-[11px] text-muted-foreground">
                  свайп вверх — на весь экран
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Avatar fullscreen — level 2 (gallery) */}
          <AnimatePresence>
            {avatarLevel === 2 && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.25 }}
                className="fixed inset-0 z-[60] bg-black flex items-center justify-center"
              >
                <motion.div
                  initial={{ scale: 0.9 }}
                  animate={{ scale: 1 }}
                  exit={{ scale: 0.9 }}
                  transition={{ type: "spring", damping: 25 }}
                  className="relative w-full h-full"
                >
                  <SecureAvatar src={profile.avatar_url} bucket="avatars" path={profile.avatar_storage_path} nonce={profile.avatar_nonce} mime={profile.avatar_mime} media={profile.avatar_media} allowLegacyV1={isOwn} className="w-full h-full object-contain" fallback={<div className="w-full h-full bg-muted flex items-center justify-center text-8xl font-bold text-primary">{safeChar(profile.display_name || profile.username)}</div>} />
                  <div className="absolute top-0 inset-x-0 p-4 flex items-center justify-between bg-gradient-to-b from-black/70 to-transparent">
                    <motion.button
                      whileTap={{ scale: 0.9 }}
                      onClick={() => setAvatarLevel(0)}
                      className="w-10 h-10 rounded-full bg-muted-foreground/20 backdrop-blur flex items-center justify-center"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </motion.button>
                    <div className="text-center">
                      <div className="text-sm font-semibold">{profile.display_name}</div>
                      <div className="text-[11px] text-muted-foreground/50">@{profile.username}</div>
                    </div>
                    <div className="w-10" />
                  </div>
                  <div className="absolute bottom-0 inset-x-0 p-4 flex items-center justify-center gap-4 bg-gradient-to-t from-black/70 to-transparent">
                    <button className="w-12 h-12 rounded-full bg-muted-foreground/20 backdrop-blur flex items-center justify-center">
                      <TbShare2 className="w-5 h-5" />
                    </button>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Quick actions */}
        <div className="flex px-2 pt-5 pb-2">
          {[
            { icon: MessageCircle, label: "Чат", disabled: false },
            { icon: Phone, label: "Звонок", onClick: onCall, disabled: false },
            { icon: Video, label: "Видео", onClick: onVideoCall, disabled: false },
            { icon: isMuted ? BellOff : Bell, label: isMuted ? "Включить" : "Звук", onClick: onMuteToggle, disabled: false },
            ...(onToggleContact
              ? [{
                  icon: isContact ? TbUserMinus : TbUserPlus,
                  label: isContact ? "Убрать" : "Контакт",
                  onClick: onToggleContact,
                  disabled: Boolean(contactBusy),
                }]
              : []),
          ].map((a, i) => (
            <button key={i} onClick={a.onClick} disabled={a.disabled} className="flex-1 flex flex-col items-center gap-1.5 disabled:opacity-50">
              <a.icon className="w-[22px] h-[22px]" />
              <span className="text-[11px] text-foreground/80 font-semibold">{a.label}</span>
            </button>
          ))}
        </div>

        {/* Activity / «Сейчас играет»: плашка связана с глобальным плеером. */}
        {hasActivity && (
          <div
            className={cn(
              "group relative mx-5 mt-5 overflow-hidden rounded-[20px] bg-gradient-to-br from-[#4a3d1a] to-[#2e2510]",
              "transition-shadow duration-300",
              trackHighlighted && "ring-2 ring-amber-200/80 shadow-lg shadow-amber-500/20",
            )}
          >
            <button
              type="button"
              onClick={handleTrackClick}
              aria-disabled={profile.activity_type !== "music"}
              aria-label={
                profile.activity_type === "music"
                  ? isTrackPlaying
                    ? "Пауза"
                    : "Воспроизвести трек из профиля"
                  : undefined
              }
              className={cn(
                "relative flex w-full items-center gap-3 p-3.5 pb-[15px] text-left",
                profile.activity_type === "music" ? "cursor-pointer" : "cursor-default",
              )}
            >
              <span className="relative grid h-[42px] w-[42px] shrink-0 place-items-center overflow-hidden rounded-xl bg-black/20">
                <SecureImage
                  src={profile.activity_cover_url}
                  bucket="tracks"
                  path={profile.activity_cover_path}
                  nonce={profile.activity_cover_nonce}
                  mime="image/webp"
                  className="h-full w-full object-cover"
                  fallback={<Music className="w-[18px] h-[18px] text-amber-200" />}
                />
                {profile.activity_type === "music" && (
                  <span
                    className={cn(
                      "pointer-events-none absolute inset-0 grid place-items-center rounded-xl bg-black/45 text-amber-50",
                      "transition-opacity duration-200",
                      isTrackPlaying && !isTrackLoading
                        ? "opacity-0 group-hover:opacity-100"
                        : "opacity-100",
                    )}
                  >
                    {isTrackLoading ? (
                      <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                        <path className="opacity-90" d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                      </svg>
                    ) : isTrackPlaying ? (
                      <Pause className="h-4 w-4" />
                    ) : (
                      <Play className="ml-0.5 h-4 w-4" />
                    )}
                  </span>
                )}
              </span>

              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-bold text-amber-100">
                  {profile.activity_title}
                </span>
                {profile.activity_subtitle && (
                  <span className="block truncate text-[11px] text-amber-300/60">
                    {profile.activity_subtitle}
                  </span>
                )}
              </span>

              {profile.activity_type === "music" && (
                <span className="flex h-4 shrink-0 items-end gap-[2px]" aria-hidden>
                  {[0, 1, 2].map((i) => (
                    <motion.span
                      key={i}
                      className="h-full w-[3px] origin-bottom rounded-sm bg-amber-200"
                      animate={
                        isTrackPlaying
                          ? { scaleY: [0.3, 1, 0.45, 0.85, 0.3] }
                          : { scaleY: [0.75, 0.45, 0.65][i] }
                      }
                      transition={
                        isTrackPlaying
                          ? {
                              duration: 0.9 + i * 0.12,
                              repeat: Infinity,
                              ease: "easeInOut",
                              delay: i * 0.1,
                            }
                          : { duration: 0.2, ease: "easeOut" }
                      }
                    />
                  ))}
                </span>
              )}

              {/* Тонкий прогресс внизу карточки — только для активного трека. */}
              {isCurrentTrack && trackTotal > 0 && (
                <span className="absolute inset-x-0 bottom-0 h-[2px] bg-black/25">
                  <span
                    className="block h-full bg-amber-200/80 transition-[width] duration-100 ease-linear"
                    style={{ width: `${trackProgress * 100}%` }}
                  />
                </span>
              )}
            </button>
          </div>
        )}

        {/* Channel */}
        {profile.channel_name && (
          <div className="mx-5 mt-3 rounded-[20px] p-3.5 flex items-center gap-3 bg-gradient-to-br from-[#123028] to-[#0d1f1a]">
            <div className="w-[42px] h-[42px] rounded-xl bg-black/20 flex items-center justify-center shrink-0">
              <Megaphone className="w-[18px] h-[18px] text-emerald-300" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-[11px] font-semibold text-emerald-300/80">Канал автора</div>
              <div className="text-sm font-bold text-emerald-100 truncate">{profile.channel_name}</div>
              {profile.channel_subscribers != null && (
                <div className="text-[11px] text-emerald-300/60">
                  {profile.channel_subscribers.toLocaleString("ru-RU")} подписчиков
                </div>
              )}
            </div>
            <ChevronRight className="w-4 h-4 text-emerald-300/60 shrink-0" />
          </div>
        )}

        {/* Unified info card */}
        <div className="mx-5 mt-5 rounded-[20px] bg-muted overflow-hidden divide-y divide-border">
          {/* Username row */}
          <div className="flex items-center justify-between p-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-[34px] h-[34px] rounded-[11px] bg-muted flex items-center justify-center shrink-0">
                <At className="w-4 h-4 text-primary" />
              </div>
              <div className="min-w-0">
                <div className="text-[15px] font-bold truncate">@{profile.username}</div>
                <div className="text-xs text-muted-foreground mt-0.5">Имя пользователя</div>
              </div>
            </div>
            <div className="w-[34px] h-[34px] rounded-[11px] bg-muted flex items-center justify-center shrink-0">
              <QrCode className="w-4 h-4 text-primary" />
            </div>
          </div>

          {/* Bio row */}
          {profile.bio && (
            <div className="p-4">
              <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-2">О себе</div>
              <p className="text-[13px] text-foreground/80 leading-relaxed break-words whitespace-pre-wrap">{profile.bio}</p>
            </div>
          )}

          {/* Birth date row */}
          {profile.birth_date && (
            <div className="flex items-center gap-3 p-4">
              <div className="w-[34px] h-[34px] rounded-[11px] bg-muted flex items-center justify-center shrink-0">
                <Calendar className="w-4 h-4 text-primary" />
              </div>
              <div className="flex-1">
                <div className="text-[15px] font-bold">
                  {formatBirthDateDisplay(profile.birth_date, profile.birth_date_hide_year)}
                  {age && <span className="text-muted-foreground font-normal"> ({age} {ageWord(age)})</span>}
                </div>
                <div className="text-xs text-muted-foreground mt-0.5">Дата рождения</div>
              </div>
            </div>
          )}
        </div>

        {/* Gifts */}
        {profile.gifts.length > 0 && (
          <>
            <div className="flex items-center gap-2 px-5 pt-6 pb-2 text-[13px] font-bold text-muted-foreground">
              <GiftIcon className="w-3.5 h-3.5" /> Подарки
            </div>
            <div className="flex gap-2.5 px-5 pb-1 overflow-x-auto scrollbar-hide">
              {profile.gifts.map((g) => (
                <div
                  key={g.id}
                  title={g.name}
                  className="shrink-0 w-14 h-14 rounded-2xl bg-background flex items-center justify-center text-2xl"
                >
                  {g.emoji}
                </div>
              ))}
            </div>
          </>
        )}

        {/* Publications */}
        <div className="flex items-center justify-between px-5 pt-6 pb-2">
          <span className="text-[13px] font-bold text-muted-foreground">Публикации</span>
          {profile.publications.length > 0 && <span className="text-xs text-muted-foreground/70">Все</span>}
        </div>

        {profile.publications.length === 0 ? (
          <div className="px-5 pb-6">
            <div className="rounded-[20px] bg-background border border-dashed border-border p-6 flex flex-col items-center justify-center text-center">
              <div className="w-14 h-14 rounded-2xl bg-background flex items-center justify-center mb-3">
                <ImageIcon className="w-6 h-6 text-muted-foreground/60" />
              </div>
              <div className="text-sm font-semibold text-foreground/80 mb-1">Пользователь ещё ничего не публиковал</div>
              <div className="text-xs text-muted-foreground max-w-[220px]">Здесь будут фотографии и видео</div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-2 px-5 pb-6">
            {profile.publications.map((p) => (
              <div
                key={p.id}
                className="aspect-square rounded-2xl bg-muted overflow-hidden relative"
              >
                {p.thumbnail_url || p.thumbnail_nonce ? (
                  <SecureImage src={p.thumbnail_url} bucket="publications" path={p.storage_path} nonce={p.thumbnail_nonce} mime={p.media_mime} className="w-full h-full object-cover" fallback={<div className="w-full h-full flex items-center justify-center"><ImageIcon className="w-5 h-5 text-muted-foreground/60" /></div>} />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <ImageIcon className="w-5 h-5 text-muted-foreground/60" />
                  </div>
                )}
                {p.media_type === "video" && (
                  <Play className="w-4 h-4 text-foreground absolute bottom-2 right-2 drop-shadow" />
                )}
              </div>
            ))}
          </div>
        )}

        <div className="h-6" />
        </div>
      </div>
    </div>
  );
}
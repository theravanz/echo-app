"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  TbChevronLeft as ChevronLeft,
  TbBell as Bell,
  TbBellOff as BellOff,
  TbSpeakerphone as Megaphone,
} from "react-icons/tb";
import { cn, safeChar } from "@/lib/utils";
import { channelAvatarUrl, type Channel } from "@/lib/channel-api";

export interface ChannelProfilePanelProps {
  channel: Channel;
  isSubscribed: boolean;
  isMuted: boolean;
  onClose: () => void;
  onSubscribe: (channelId: string) => Promise<void>;
  onUnsubscribe: (channelId: string) => Promise<void>;
  onToggleMute: (channelId: string, muted: boolean) => Promise<void>;
}

/**
 * Минимальный профиль публичного канала для общего правого слота.
 * Использует только данные `Channel` и действия подписки/уведомлений.
 */
export function ChannelProfilePanel({
  channel,
  isSubscribed,
  isMuted,
  onClose,
  onSubscribe,
  onUnsubscribe,
  onToggleMute,
}: ChannelProfilePanelProps) {
  const [busy, setBusy] = useState<"subscribe" | "mute" | null>(null);
  const avatarUrl = channelAvatarUrl(channel);

  const handleSubscribeToggle = async () => {
    if (busy) return;
    setBusy("subscribe");
    try {
      if (isSubscribed) await onUnsubscribe(channel.id);
      else await onSubscribe(channel.id);
    } catch (e: any) {
      toast.error(e?.message || "Не удалось изменить подписку");
    } finally {
      setBusy(null);
    }
  };

  const handleMuteToggle = async () => {
    if (busy || !isSubscribed) return;
    setBusy("mute");
    try {
      await onToggleMute(channel.id, !isMuted);
    } catch (e: any) {
      toast.error(e?.message || "Не удалось изменить уведомления");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <div className="relative shrink-0">
        <div className="h-28 w-full bg-gradient-to-br from-primary/30 via-background to-background" />
        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть профиль канала"
          className="absolute left-4 top-4 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-black/40 backdrop-blur-sm transition-colors hover:bg-black/55"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
        <div className="px-5 pb-6">
          <div className="-mt-10 flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-2xl border-4 border-background bg-primary/15 text-2xl font-bold text-primary">
            {avatarUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatarUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              safeChar(channel.name || channel.username || "C")
            )}
          </div>

          <h2 className="mt-3 truncate text-xl font-bold tracking-tight">
            {channel.name}
          </h2>
          <p className="mt-0.5 truncate text-sm text-muted-foreground">
            @{channel.username}
          </p>

          {channel.description && (
            <p className="mt-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/85">
              {channel.description}
            </p>
          )}

          <div className="mt-4 flex items-center gap-3 rounded-2xl border border-white/5 bg-white/[0.03] px-4 py-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Megaphone className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-bold">
                {channel.subscribers_count.toLocaleString("ru-RU")} подписчиков
              </div>
              <div className="truncate text-xs text-muted-foreground">
                {channel.posts_count.toLocaleString("ru-RU")} публикаций
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleSubscribeToggle()}
              className={cn(
                "w-full rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors disabled:opacity-60",
                isSubscribed
                  ? "border border-white/10 bg-white/5 text-foreground hover:bg-white/10"
                  : "bg-primary text-primary-foreground hover:bg-primary/90",
              )}
            >
              {isSubscribed ? "Отписаться" : "Подписаться"}
            </button>

            {isSubscribed && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleMuteToggle()}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 text-sm font-semibold text-foreground transition-colors hover:bg-white/10 disabled:opacity-60"
              >
                {isMuted ? (
                  <BellOff className="h-4 w-4" />
                ) : (
                  <Bell className="h-4 w-4" />
                )}
                {isMuted ? "Включить уведомления" : "Выключить уведомления"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

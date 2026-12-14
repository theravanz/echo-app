"use client";

import { cn } from "@/lib/utils";
import {
  TbShare3 as ShareIcon,
  TbSpeakerphone as ChannelIcon,
  TbUser as UserIcon,
} from "react-icons/tb";
import type { ForwardMeta } from "@/lib/forward-meta";

/**
 * Подпись «Переслано от …» внутри пузыря.
 *
 * Источник — мета-конверт из E2EE-plaintext (lib/forward-meta.ts) либо
 * поле `forward` в мете медиа (файл/голосовое). Имя канала/человека
 * кликабельно: открывает канал или профиль, как ник отправителя в группе.
 */
export function ForwardedHeader({
  forward,
  isMe,
  onOpen,
}: {
  forward: ForwardMeta;
  isMe: boolean;
  onOpen?: (forward: ForwardMeta) => void;
}) {
  const SourceIcon = forward.kind === "channel" ? ChannelIcon : UserIcon;

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpen?.(forward);
      }}
      className={cn(
        "mb-2 flex w-full max-w-full items-center gap-1.5 rounded-lg border-l-2 px-2.5 py-1.5 text-left text-[12px] backdrop-blur-sm transition-colors",
        isMe
          ? "bg-black/15 border-primary-foreground/50 hover:bg-black/25"
          : "bg-black/20 border-primary/60 hover:bg-black/30",
      )}
      title={forward.username ? `@${forward.username}` : forward.name}
    >
      <ShareIcon className="h-3.5 w-3.5 shrink-0 opacity-70" />
      <span className={cn("shrink-0", isMe ? "text-primary-foreground/70" : "text-zinc-400")}>
        Переслано от
      </span>
      <SourceIcon className="h-3.5 w-3.5 shrink-0 opacity-80" />
      <span
        className={cn(
          "truncate font-semibold",
          isMe ? "text-primary-foreground" : "text-primary",
          forward.username && "hover:underline",
        )}
      >
        {forward.name}
      </span>
    </button>
  );
}

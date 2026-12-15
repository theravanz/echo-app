"use client";

import { Fragment, type ReactNode } from "react";
import {
  TbSend as Send,
  TbEye as Eye,
  TbDotsVertical as More,
  TbEyeOff as EyeOff,
} from "react-icons/tb";
import { cn, safeChar } from "@/lib/utils";
import {
  channelAvatarUrl,
  channelMediaUrl,
  type Channel,
  type ChannelMedia,
  type ChannelPost,
} from "@/lib/channel-api";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * Безопасный рендер текста публичного поста.
 *
 * Никакой HTML-инъекции: контент выводится как текстовые узлы, а ссылки
 * получают `rel="noopener noreferrer nofollow"`. Строки и переносы
 * сохраняются через `whitespace-pre-wrap`.
 */
function renderSafeText(content: string): ReactNode {
  if (!content) return null;
  const parts = content.split(/(https?:\/\/[^\s]+)/g);
  return parts.map((part, index) => {
    if (index % 2 === 1) {
      return (
        <a
          key={`link-${index}`}
          href={part}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="text-primary underline underline-offset-2 break-all hover:opacity-80"
        >
          {part}
        </a>
      );
    }
    return <Fragment key={`text-${index}`}>{part}</Fragment>;
  });
}

function MediaItem({ media }: { media: ChannelMedia }) {
  const url = channelMediaUrl(media);
  if (!url) return null;

  if (media.mime?.startsWith("image/")) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="block overflow-hidden rounded-xl">
        <img
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          className="max-h-[420px] w-full object-cover"
        />
      </a>
    );
  }

  if (media.mime?.startsWith("video/")) {
    return (
      <video
        src={url}
        controls
        preload="metadata"
        playsInline
        className="max-h-[420px] w-full rounded-xl bg-black"
      />
    );
  }

  if (media.mime?.startsWith("audio/")) {
    return <audio src={url} controls preload="metadata" className="w-full" />;
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="text-sm text-primary underline underline-offset-2 break-all"
    >
      {media.path}
    </a>
  );
}

export interface ChannelPostCardProps {
  post: ChannelPost;
  channel: Channel;
  onForward?: (post: ChannelPost) => void;
  /** Open the public channel screen (feed card header/avatar click). */
  onOpenChannel?: (channel: Channel) => void;
  /** Hide/not interested action shown in the post menu. */
  onHide?: (post: ChannelPost) => void;
  hideBusy?: boolean;
  className?: string;
}

export function ChannelPostCard({
  post,
  channel,
  onForward,
  onOpenChannel,
  onHide,
  hideBusy = false,
  className,
}: ChannelPostCardProps) {
  const when = post.created_at ? new Date(post.created_at) : null;
  const dateLabel = when && !Number.isNaN(when.getTime())
    ? when.toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
    : "";
  const avatarUrl = channelAvatarUrl(channel);

  return (
    <article
      data-channel-seq={post.seq_id}
      data-channel-post-id={post.id}
      className={cn(
        "rounded-2xl border border-white/5 bg-card/60 px-4 py-3 shadow-sm transition-colors",
        post._pending && "opacity-70",
        className,
      )}
    >
      <div className="mb-2 flex items-start gap-2.5">
        <button
          type="button"
          onClick={onOpenChannel ? () => onOpenChannel(channel) : undefined}
          disabled={!onOpenChannel}
          aria-label={onOpenChannel ? `Открыть канал ${channel.name}` : undefined}
          className={cn(
            "group flex min-w-0 flex-1 items-center gap-2.5 rounded-xl text-left outline-none transition-colors",
            onOpenChannel
              ? "cursor-pointer hover:bg-white/[0.03] focus-visible:ring-2 focus-visible:ring-primary/40"
              : "cursor-default",
          )}
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/15 text-xs font-bold text-primary ring-1 ring-white/5">
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt=""
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover"
              />
            ) : (
              safeChar(channel.name || channel.username || "E")
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-foreground transition-colors group-hover:text-primary">
                {channel.name}
              </span>
              {channel.username && (
                <span className="hidden truncate text-[11px] text-muted-foreground sm:inline">
                  @{channel.username}
                </span>
              )}
            </span>
            <span className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
              {dateLabel && <span>{dateLabel}</span>}
              {post._pending && <span className="text-primary">· отправка…</span>}
              {post.is_edited && <span>· изменён</span>}
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {post.views_count > 0 && (
            <span className="inline-flex items-center gap-1 px-1 text-[11px] text-muted-foreground">
              <Eye className="h-3.5 w-3.5" />
              {post.views_count.toLocaleString("ru-RU")}
            </span>
          )}
          {onHide && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Меню поста"
                  disabled={hideBusy}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-white/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-40"
                >
                  <More className="h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-48 rounded-xl border-border bg-background/95 p-1 backdrop-blur-2xl"
              >
                <DropdownMenuItem
                  disabled={hideBusy}
                  onSelect={(event) => {
                    event.preventDefault();
                    onHide(post);
                  }}
                  className="cursor-pointer gap-2 rounded-lg px-2.5 py-2 text-sm text-foreground/90 focus:bg-white/5 focus:text-foreground"
                >
                  <EyeOff className="h-4 w-4 text-muted-foreground" />
                  Скрыть / Не интересно
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {post.content && (
        <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
          {renderSafeText(post.content)}
        </div>
      )}

      {(post.media?.length ?? 0) > 0 && (
        <div className="mt-3 grid gap-2">
          {post.media!.map((media, index) => (
            <MediaItem key={`${media.path}-${index}`} media={media} />
          ))}
        </div>
      )}

      {post.link_preview && (
        <div className="mt-3 rounded-xl border border-white/5 bg-white/5 p-3 text-xs text-muted-foreground">
          {String((post.link_preview as any).title || (post.link_preview as any).url || "")}
        </div>
      )}

      <div className="mt-3 flex items-center gap-3 text-[11px] text-muted-foreground">
        <span>#{post.seq_id}</span>
        {onForward && !post._pending && (
          <button
            type="button"
            onClick={() => onForward(post)}
            className="ml-auto inline-flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-white/5 hover:text-foreground"
          >
            <Send className="h-3.5 w-3.5" />
            Переслать
          </button>
        )}
      </div>
    </article>
  );
}

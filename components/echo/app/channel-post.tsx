"use client";

import { Fragment, type ReactNode } from "react";
import { TbSend as Send, TbEye as Eye } from "react-icons/tb";
import { cn } from "@/lib/utils";
import {
  channelMediaUrl,
  type Channel,
  type ChannelMedia,
  type ChannelPost,
} from "@/lib/channel-api";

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
  className?: string;
}

export function ChannelPostCard({ post, channel, onForward, className }: ChannelPostCardProps) {
  const when = post.created_at ? new Date(post.created_at) : null;
  const dateLabel = when && !Number.isNaN(when.getTime())
    ? when.toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
    : "";

  return (
    <article
      data-channel-seq={post.seq_id}
      data-channel-post-id={post.id}
      className={cn(
        "rounded-2xl border border-white/5 bg-card/60 px-4 py-3 shadow-sm",
        post._pending && "opacity-70",
        className,
      )}
    >
      <div className="mb-2 flex items-center gap-2 text-[11px] text-muted-foreground">
        <span className="font-semibold text-foreground/80">{channel.name}</span>
        {dateLabel && <span>· {dateLabel}</span>}
        {post._pending && <span className="text-primary">· отправка…</span>}
        {post.is_edited && <span>· изменён</span>}
        {post.views_count > 0 && (
          <span className="ml-auto inline-flex items-center gap-1">
            <Eye className="h-3.5 w-3.5" />
            {post.views_count.toLocaleString("ru-RU")}
          </span>
        )}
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

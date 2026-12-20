"use client";

import { TbLoader2, TbPhoto, TbPlayerPlay, TbRefresh } from "react-icons/tb";
import { channelMediaUrl } from "@/lib/channel-api";
import type { GalleryMediaEntry } from "../lib/channel-profile-utils";

interface MediaTabProps {
  media: GalleryMediaEntry[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
}

export function MediaTab({
  media,
  loading,
  loadingMore,
  error,
  hasMore,
  onLoadMore,
  onRetry,
}: MediaTabProps) {
  if (loading && media.length === 0) {
    return (
      <div className="flex items-center justify-center py-10 text-muted-foreground">
        <TbLoader2 size={22} className="animate-spin" />
      </div>
    );
  }

  if (error && media.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2.5 py-10 text-center">
        <p className="text-[13px] text-muted-foreground">{error}</p>
        {onRetry && (
          <button
            type="button"
            onClick={() => void onRetry()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-white/5 px-3 py-1.5 text-[12px] font-medium text-muted-foreground transition hover:bg-white/10 hover:text-foreground"
          >
            <TbRefresh size={14} /> Повторить
          </button>
        )}
      </div>
    );
  }

  if (media.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center text-muted-foreground/60">
        <TbPhoto size={34} className="opacity-40" />
        <p className="text-[13px]">В канале пока нет медиа</p>
      </div>
    );
  }

  return (
    <div>
      <div className="grid grid-cols-3 gap-1.5">
        {media.map((entry, index) => {
          const url = channelMediaUrl(entry.media);
          const mime = String(entry.media.mime ?? "").toLowerCase();
          const isVideo = mime.startsWith("video/");
          const key = `${entry.post.id || entry.post.seq_id}-${entry.media.path || index}`;

          const tile = (
            <div className="relative aspect-square overflow-hidden rounded-xl bg-muted">
              {url ? (
                isVideo ? (
                  <>
                    <video
                      src={url}
                      preload="metadata"
                      muted
                      playsInline
                      className="h-full w-full object-cover"
                    />
                    <span className="pointer-events-none absolute inset-0 grid place-items-center bg-black/20">
                      <span className="grid h-8 w-8 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm">
                        <TbPlayerPlay size={14} />
                      </span>
                    </span>
                  </>
                ) : (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={url}
                    alt=""
                    loading="lazy"
                    className="h-full w-full object-cover transition duration-200 hover:scale-[1.03]"
                  />
                )
              ) : (
                <span className="grid h-full w-full place-items-center text-muted-foreground/50">
                  {isVideo ? <TbPlayerPlay size={20} /> : <TbPhoto size={20} />}
                </span>
              )}
            </div>
          );

          return url ? (
            <a
              key={key}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Открыть медиа"
              className="block rounded-xl outline-none ring-primary/60 focus-visible:ring-2"
            >
              {tile}
            </a>
          ) : (
            <div key={key}>{tile}</div>
          );
        })}
      </div>

      {error && (
        <p className="mt-3 text-center text-[12px] text-muted-foreground">{error}</p>
      )}

      {hasMore && (
        <button
          type="button"
          disabled={loadingMore}
          onClick={() => void onLoadMore()}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-muted py-2.5 text-[12px] font-semibold text-muted-foreground transition hover:bg-white/10 hover:text-foreground disabled:opacity-60"
        >
          {loadingMore && <TbLoader2 size={14} className="animate-spin" />}
          {loadingMore ? "Загрузка…" : "Показать ещё"}
        </button>
      )}
    </div>
  );
}

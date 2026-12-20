"use client";

import { TbExternalLink, TbLink, TbLoader2, TbRefresh } from "react-icons/tb";
import { hostOf, type GalleryLinkEntry } from "../lib/channel-profile-utils";

interface LinksTabProps {
  links: GalleryLinkEntry[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
}

export function LinksTab({
  links,
  loading,
  loadingMore,
  error,
  hasMore,
  onLoadMore,
  onRetry,
}: LinksTabProps) {
  if (loading && links.length === 0) {
    return (
      <div className="flex items-center justify-center py-10 text-muted-foreground">
        <TbLoader2 size={22} className="animate-spin" />
      </div>
    );
  }

  if (error && links.length === 0) {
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

  if (links.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center text-muted-foreground/60">
        <TbLink size={34} className="opacity-40" />
        <p className="text-[13px]">В канале пока нет ссылок</p>
      </div>
    );
  }

  return (
    <div>
      <div className="divide-y divide-white/5 overflow-hidden rounded-[20px] bg-muted">
        {links.map((link, index) => {
          const host = hostOf(link.url);
          return (
            <a
              key={`${link.url}-${index}`}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03]"
            >
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/5 text-foreground/90">
                <TbLink size={18} />
              </span>
              <span className="min-w-0 flex-1">
                {link.title && (
                  <span className="block truncate text-[14px] font-semibold">{link.title}</span>
                )}
                <span className="block truncate text-[12px] font-medium text-foreground/80">
                  {host || link.url}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                  {link.url}
                </span>
              </span>
              <TbExternalLink size={15} className="shrink-0 text-muted-foreground/60" />
            </a>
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

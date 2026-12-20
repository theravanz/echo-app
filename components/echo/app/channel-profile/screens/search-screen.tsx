"use client";

/**
 * Поиск по публикациям канала (MVP: среди уже загруженных постов).
 * Отдельных серверных запросов не делает — данные приходят из
 * useChannelGallery (до 5 страниц по 100 постов).
 */
import { useMemo, useState } from "react";
import {
  TbLoader2,
  TbRefresh,
  TbSearch,
} from "react-icons/tb";
import type { ChannelPost } from "@/lib/channel-api";
import { ScreenShell } from "../screen-shell";
import { formatShortDate } from "../lib/channel-profile-utils";

interface SearchScreenProps {
  posts: ChannelPost[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void | Promise<void>;
  onRefresh: () => void | Promise<void>;
  onBack: () => void;
}

export function SearchScreen({
  posts,
  loading,
  loadingMore,
  error,
  hasMore,
  onLoadMore,
  onRefresh,
  onBack,
}: SearchScreenProps) {
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();

  const results = useMemo(() => {
    if (!normalized) return [];
    return [...posts]
      .filter((post) => {
        if (post.deleted_at) return false;
        return typeof post.content === "string" && post.content.toLowerCase().includes(normalized);
      })
      .sort((a, b) => (Number(b.seq_id) || 0) - (Number(a.seq_id) || 0));
  }, [posts, normalized]);

  return (
    <ScreenShell title="Поиск" onBack={onBack}>
      <div className="px-5 pb-4 pt-2">
        <div className="relative">
          <TbSearch
            size={16}
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground/70"
          />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск по публикациям"
            className="w-full rounded-2xl bg-muted py-2.5 pl-10 pr-4 text-[14px] outline-none placeholder:text-muted-foreground/60"
          />
        </div>
      </div>

      {loading && posts.length === 0 && (
        <div className="flex items-center justify-center py-12 text-muted-foreground">
          <TbLoader2 size={22} className="animate-spin" />
        </div>
      )}

      {!loading && error && posts.length === 0 && (
        <div className="flex flex-col items-center gap-2.5 px-5 py-10 text-center">
          <p className="text-[13px] text-muted-foreground">{error}</p>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-white/5 px-3 py-1.5 text-[12px] font-medium text-muted-foreground transition hover:bg-white/10 hover:text-foreground"
          >
            <TbRefresh size={14} /> Повторить
          </button>
        </div>
      )}

      {!loading && !error && !normalized && (
        <p className="px-5 py-10 text-center text-[13px] text-muted-foreground">
          Введите запрос, чтобы найти публикации канала
        </p>
      )}

      {!loading && !error && normalized && results.length === 0 && (
        <p className="px-5 py-10 text-center text-[13px] text-muted-foreground">
          Ничего не найдено
        </p>
      )}

      {results.length > 0 && (
        <div className="space-y-2 px-5 pb-2">
          {results.map((post) => {
            const mediaCount = post.media?.length ?? 0;
            const date = formatShortDate(post.created_at);
            return (
              <div
                key={post.id || `seq-${post.seq_id}`}
                className="rounded-[20px] bg-muted p-4"
              >
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                  {post.content}
                </p>
                <div className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  {date && <span>{date}</span>}
                  {date && mediaCount > 0 && <span>·</span>}
                  {mediaCount > 0 && <span>{mediaCount} медиа</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {hasMore && (
        <div className="px-5 pb-4 pt-2">
          <button
            type="button"
            disabled={loadingMore}
            onClick={() => void onLoadMore()}
            className="flex w-full items-center justify-center gap-2 rounded-2xl bg-muted py-2.5 text-[12px] font-semibold text-muted-foreground transition hover:bg-white/10 hover:text-foreground disabled:opacity-60"
          >
            {loadingMore && <TbLoader2 size={14} className="animate-spin" />}
            {loadingMore ? "Загрузка…" : "Показать ещё"}
          </button>
        </div>
      )}
    </ScreenShell>
  );
}

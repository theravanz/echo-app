"use client";

import {
  TbExternalLink,
  TbFile,
  TbFileMusic,
  TbLoader2,
  TbRefresh,
} from "react-icons/tb";
import { channelMediaUrl } from "@/lib/channel-api";
import { fileLabel, type GalleryFileEntry } from "../lib/channel-profile-utils";

interface FilesTabProps {
  files: GalleryFileEntry[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  onLoadMore: () => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
}

export function FilesTab({
  files,
  loading,
  loadingMore,
  error,
  hasMore,
  onLoadMore,
  onRetry,
}: FilesTabProps) {
  if (loading && files.length === 0) {
    return (
      <div className="flex items-center justify-center py-10 text-muted-foreground">
        <TbLoader2 size={22} className="animate-spin" />
      </div>
    );
  }

  if (error && files.length === 0) {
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

  if (files.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center text-muted-foreground/60">
        <TbFile size={34} className="opacity-40" />
        <p className="text-[13px]">В канале пока нет файлов</p>
      </div>
    );
  }

  return (
    <div>
      <div className="divide-y divide-white/5 overflow-hidden rounded-[20px] bg-muted">
        {files.map((entry, index) => {
          const url = channelMediaUrl(entry.media);
          const mime = String(entry.media.mime ?? "").toLowerCase();
          const isAudio = mime.startsWith("audio/");
          const label = fileLabel(entry.media.mime, entry.media.path);
          const key = `${entry.post.id || entry.post.seq_id}-${entry.media.path || index}`;
          const rowClass =
            "flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03]";

          const content = (
            <>
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/5 text-foreground/90">
                {isAudio ? <TbFileMusic size={18} /> : <TbFile size={18} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-semibold">{label}</span>
                <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                  {entry.media.mime || "Файл"}
                </span>
              </span>
              {url && <TbExternalLink size={15} className="shrink-0 text-muted-foreground/60" />}
            </>
          );

          return url ? (
            <a
              key={key}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className={rowClass}
            >
              {content}
            </a>
          ) : (
            <div key={key} className={rowClass}>
              {content}
            </div>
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

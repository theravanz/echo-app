"use client";

import type { EditedMediaItem } from "./image-edit";

export type DraftSource = "gallery" | "camera" | "file" | "drop" | "paste" | "dialog";

export interface DraftMedia {
  draftId: string;
  source: DraftSource;
  /** id из list_recent_media (если из галереи). */
  assetId?: string;
  kind: "image" | "video";
  /** Исходник до редактора (для image) / оригинал (video). */
  file: File;
  /** URL.createObjectURL(file) — отзывается при удалении черновика. */
  previewUrl: string;
  width: number;
  height: number;
  durationMs?: number;
  fileName: string;
  mime: string;
  sizeBytes: number;
  /** Результат MediaPreviewModal, перекрывает file при отправке. */
  edited?: EditedMediaItem;
  caption?: string;
  /** Не удалось декодировать (экзотический/битый формат) — только «как файл». */
  editable?: boolean;
}

export const MAX_MEDIA_BATCH = 10;

export function isImageMime(mime: string | null | undefined): boolean {
  return Boolean(mime && mime.toLowerCase().startsWith("image/"));
}

export function isVideoMime(mime: string | null | undefined): boolean {
  return Boolean(mime && mime.toLowerCase().startsWith("video/"));
}

export function makeDraftId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* ignore */
  }
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createDraftFromFile(
  file: File,
  source: DraftSource = "file",
  extra: Partial<Pick<DraftMedia, "assetId" | "width" | "height" | "durationMs" | "kind" | "editable">> = {},
): DraftMedia {
  const mime = file.type || "application/octet-stream";
  return {
    draftId: makeDraftId(),
    source,
    assetId: extra.assetId,
    kind: extra.kind ?? (isVideoMime(mime) ? "video" : "image"),
    file,
    previewUrl: typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? URL.createObjectURL(file)
      : "",
    width: Math.max(0, Math.round(extra.width ?? 0)),
    height: Math.max(0, Math.round(extra.height ?? 0)),
    durationMs: extra.durationMs,
    fileName: file.name || (isVideoMime(mime) ? "video" : "image"),
    mime,
    sizeBytes: file.size,
    editable: extra.editable,
  };
}

export function revokeDraftPreview(draft: Pick<DraftMedia, "previewUrl"> | null | undefined): void {
  const url = draft?.previewUrl;
  if (!url || !url.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* ignore */
  }
}

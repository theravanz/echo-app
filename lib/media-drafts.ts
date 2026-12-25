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

/** Единая таблица расширений → MIME (drag&drop, диалоги, paste, классификация). */
export const FILE_MIME_BY_EXT: Record<string, string> = {
  // изображения
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  // видео
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  "3gp": "video/3gpp",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  // документы / аудио / прочее (для прежнего сценария отправки файлов)
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain",
  md: "text/markdown",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
};

export function inferMimeFromName(name: string | null | undefined): string {
  if (!name) return "";
  const clean = name.split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return "";
  const ext = clean.slice(dot + 1).toLowerCase();
  return FILE_MIME_BY_EXT[ext] ?? "";
}

export function isImageMime(mime: string | null | undefined): boolean {
  return Boolean(mime && mime.toLowerCase().startsWith("image/"));
}

export function isVideoMime(mime: string | null | undefined): boolean {
  return Boolean(mime && mime.toLowerCase().startsWith("video/"));
}

export function isMediaMime(mime: string | null | undefined): boolean {
  return isImageMime(mime) || isVideoMime(mime);
}

/** MIME файла: объявленный, а при пустом — по расширению (drop из Photos.app и т.п.). */
export function resolveFileMime(file: Pick<File, "name" | "type">): string {
  const declared = (file.type || "").trim().toLowerCase();
  if (declared) return declared;
  return inferMimeFromName(file.name);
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
  const mime = resolveFileMime(file) || "application/octet-stream";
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

export interface MediaFilePartition {
  media: File[];
  other: File[];
}

/** Разделить входящие файлы на медиа (image/video) и всё остальное, сохранив порядок. */
export function partitionMediaFiles(files: File[]): MediaFilePartition {
  const media: File[] = [];
  const other: File[] = [];
  for (const file of files) {
    if (isMediaMime(resolveFileMime(file))) media.push(file);
    else other.push(file);
  }
  return { media, other };
}

export interface AppendDraftsResult {
  drafts: DraftMedia[];
  added: DraftMedia[];
  /** Не влезли в лимит MAX_MEDIA_BATCH (нужно отозвать previewUrl). */
  rejected: DraftMedia[];
  /** Дубликаты по assetId (нужно отозвать previewUrl). */
  skipped: DraftMedia[];
}

/**
 * Добавить черновики в конец списка (порядок = порядок выбора),
 * с дедупликацией по assetId и лимитом MAX_MEDIA_BATCH.
 * Чистая функция: входной массив не мутируется.
 */
export function appendDrafts(
  prev: DraftMedia[],
  incoming: DraftMedia[],
  max: number = MAX_MEDIA_BATCH,
): AppendDraftsResult {
  const limit = Number.isFinite(max) && max >= 0 ? Math.floor(max) : MAX_MEDIA_BATCH;
  const drafts = [...prev];
  const added: DraftMedia[] = [];
  const rejected: DraftMedia[] = [];
  const skipped: DraftMedia[] = [];
  const assetIds = new Set<string>();
  for (const d of drafts) {
    if (d.assetId) assetIds.add(d.assetId);
  }
  for (const d of incoming) {
    if (d.assetId && assetIds.has(d.assetId)) {
      skipped.push(d);
      continue;
    }
    if (drafts.length >= limit) {
      rejected.push(d);
      continue;
    }
    drafts.push(d);
    added.push(d);
    if (d.assetId) assetIds.add(d.assetId);
  }
  return { drafts, added, rejected, skipped };
}

export function removeDraftById(
  prev: DraftMedia[],
  draftId: string,
): { drafts: DraftMedia[]; removed: DraftMedia | null } {
  const idx = prev.findIndex((d) => d.draftId === draftId);
  if (idx < 0) return { drafts: prev, removed: null };
  const removed = prev[idx];
  const drafts = [...prev.slice(0, idx), ...prev.slice(idx + 1)];
  return { drafts, removed };
}

/** 1-based номер выбранного черновика (кружок 1, 2, 3…); 0 — не найден. */
export function getSelectionNumber(drafts: DraftMedia[], draftId: string): number {
  const idx = drafts.findIndex((d) => d.draftId === draftId);
  return idx < 0 ? 0 : idx + 1;
}

/** Черновики, которые реально уйдут в отправку: порядок сохраняется, исключённые пропускаются. */
export function getSendQueue<T extends { draftId: string }>(
  drafts: readonly T[],
  excludedIds: ReadonlySet<string>,
): T[] {
  if (excludedIds.size === 0) return [...drafts];
  return drafts.filter((d) => !excludedIds.has(d.draftId));
}

/** 1-based номер кадра в очереди отправки; 0 — кадр исключён или не найден. */
export function getQueueNumber(
  drafts: readonly { draftId: string }[],
  excludedIds: ReadonlySet<string>,
  draftId: string,
): number {
  let number = 0;
  for (const d of drafts) {
    if (excludedIds.has(d.draftId)) continue;
    number += 1;
    if (d.draftId === draftId) return number;
  }
  return 0;
}

export type SelectionRangeMode = "select" | "deselect";

/**
 * Применить выделение/снятие выделения к непрерывному диапазону индексов
 * [min(startIndex, endIndex)..max(startIndex, endIndex)] упорядоченного списка.
 * Новые id дописываются в порядке обхода диапазона (номера 1,2,3 = indexOf + 1),
 * без ограничения по количеству. При отсутствии изменений возвращает исходный массив.
 */
export function applyRangeSelection(
  selectedIds: readonly string[],
  orderedIds: readonly string[],
  startIndex: number,
  endIndex: number,
  mode: SelectionRangeMode,
): string[] {
  if (!orderedIds.length || !Number.isFinite(startIndex) || !Number.isFinite(endIndex)) {
    return selectedIds as string[];
  }
  const last = orderedIds.length - 1;
  const from = Math.max(0, Math.min(last, Math.floor(Math.min(startIndex, endIndex))));
  const to = Math.max(0, Math.min(last, Math.floor(Math.max(startIndex, endIndex))));
  if (mode === "select") {
    const have = new Set(selectedIds);
    const next = [...selectedIds];
    for (let i = from; i <= to; i++) {
      const id = orderedIds[i];
      if (!have.has(id)) {
        have.add(id);
        next.push(id);
      }
    }
    return next.length === selectedIds.length ? (selectedIds as string[]) : next;
  }
  const range = new Set<string>();
  for (let i = from; i <= to; i++) range.add(orderedIds[i]);
  const next = selectedIds.filter((id) => !range.has(id));
  return next.length === selectedIds.length ? (selectedIds as string[]) : next;
}

/** Уникальные id в исходном порядке выбора. */
export function normalizeSelectionIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

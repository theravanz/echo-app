"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  MAX_MEDIA_BATCH,
  appendDrafts,
  createDraftFromFile,
  isVideoMime,
  normalizeSelectionIds,
  partitionMediaFiles,
  removeDraftById,
  resolveFileMime,
  revokeDraftPreview,
  type DraftMedia,
  type DraftSource,
} from "@/lib/media-drafts";
import { canDecodeImage, measureVideoFile } from "@/lib/image-edit-canvas";
import {
  getFallbackMediaFile,
  getGalleryProviderForAsset,
  materializeAssetFile,
  normalizeGalleryError,
} from "@/lib/gallery";

type DraftExtra = Partial<
  Pick<DraftMedia, "assetId" | "width" | "height" | "durationMs" | "kind" | "editable">
>;

async function measureImageDimensions(file: File): Promise<{ width: number; height: number }> {
  let width = 0;
  let height = 0;
  try {
    if (typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions);
      width = bmp.width;
      height = bmp.height;
      bmp.close?.();
    }
  } catch {
    /* fallback ниже */
  }
  if (!width || !height) {
    try {
      const url = URL.createObjectURL(file);
      try {
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => {});
        width = img.naturalWidth || 0;
        height = img.naturalHeight || 0;
      } finally {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
  return { width, height };
}

/** Декодировать метаданные файла и собрать DraftMedia (без добавления в стор). */
export async function prepareDraftFromFile(
  file: File,
  source: DraftSource,
  extra: DraftExtra = {},
): Promise<DraftMedia> {
  const resolvedMime = resolveFileMime(file);
  let normalizedFile = file;
  if (!file.type && resolvedMime) {
    try {
      normalizedFile = new File([file], file.name || (isVideoMime(resolvedMime) ? "video" : "image"), {
        type: resolvedMime,
        lastModified: file.lastModified,
      });
    } catch {
      normalizedFile = file;
    }
  }
  const kind: DraftMedia["kind"] = extra.kind ?? (isVideoMime(resolvedMime) ? "video" : "image");
  let width = Math.max(0, Math.round(extra.width ?? 0));
  let height = Math.max(0, Math.round(extra.height ?? 0));
  let durationMs = extra.durationMs;
  let editable = extra.editable;

  if (kind === "video") {
    if (!width || !height || !durationMs) {
      try {
        const measured = await measureVideoFile(normalizedFile);
        width = width || measured.width;
        height = height || measured.height;
        durationMs = durationMs || measured.durationMs;
      } catch {
        /* размеры неизвестны — отправим как есть */
      }
    }
  } else {
    if (!width || !height) {
      const measured = await measureImageDimensions(normalizedFile);
      width = width || measured.width;
      height = height || measured.height;
    }
    if (editable === undefined) {
      editable = await canDecodeImage(normalizedFile);
    }
  }

  return createDraftFromFile(normalizedFile, source, {
    ...extra,
    kind,
    width,
    height,
    durationMs,
    editable,
  });
}

export interface AddFromFilesResult {
  added: DraftMedia[];
  other: File[];
  rejected: number;
}

export interface AddFromAssetsResult {
  added: DraftMedia[];
  rejected: number;
  failed: number;
}

export interface UseMediaDraftsResult {
  drafts: DraftMedia[];
  selectedIds: string[];
  selectionOrder: string[];
  addFromFiles: (files: File[], source: DraftSource, max?: number) => Promise<AddFromFilesResult>;
  addFromAssetIds: (ids: string[], source?: DraftSource) => Promise<AddFromAssetsResult>;
  removeDraft: (draftId: string) => void;
  clear: () => void;
}

/**
 * Единый стор черновиков вложений: шторка, меню, drag&drop, Cmd+V и
 * MediaPreviewModal работают с одним списком (порядок выбора = порядок отправки).
 */
export function useMediaDrafts(max: number = MAX_MEDIA_BATCH): UseMediaDraftsResult {
  const [drafts, setDrafts] = useState<DraftMedia[]>([]);
  const draftsRef = useRef<DraftMedia[]>([]);

  const commit = useCallback((next: DraftMedia[]) => {
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  const clear = useCallback(() => {
    for (const d of draftsRef.current) revokeDraftPreview(d);
    commit([]);
  }, [commit]);

  const removeDraft = useCallback(
    (draftId: string) => {
      const res = removeDraftById(draftsRef.current, draftId);
      if (!res.removed) return;
      revokeDraftPreview(res.removed);
      commit(res.drafts);
    },
    [commit],
  );

  const addFromFiles = useCallback(
    async (files: File[], source: DraftSource, limit: number = max): Promise<AddFromFilesResult> => {
      if (!files.length) return { added: [], other: [], rejected: 0 };
      const { media, other } = partitionMediaFiles(files);
      if (!media.length) return { added: [], other, rejected: 0 };

      const available = Math.max(0, limit - draftsRef.current.length);
      const candidates = media.slice(0, available);
      const overflow = media.length - candidates.length;

      const prepared = await Promise.all(
        candidates.map(async (file) => {
          try {
            return await prepareDraftFromFile(file, source);
          } catch (err) {
            console.error("[MEDIA-DRAFTS] prepare failed:", err);
            return null;
          }
        }),
      );
      const ready = prepared.filter((d): d is DraftMedia => Boolean(d));

      const res = appendDrafts(draftsRef.current, ready, limit);
      for (const d of res.rejected) revokeDraftPreview(d);
      for (const d of res.skipped) revokeDraftPreview(d);
      if (res.added.length) commit(res.drafts);

      const rejected = overflow + res.rejected.length;
      if (rejected > 0) {
        toast(`Можно выбрать до ${limit} файлов`);
      }
      return { added: res.added, other, rejected };
    },
    [commit, max],
  );

  const addFromAssetIds = useCallback(
    async (ids: string[], source: DraftSource = "gallery"): Promise<AddFromAssetsResult> => {
      const order = normalizeSelectionIds(ids);
      if (!order.length) return { added: [], rejected: 0, failed: 0 };

      const prepared: DraftMedia[] = [];
      let rejected = 0;
      let failed = 0;
      let limitWarned = false;

      for (const id of order) {
        if (draftsRef.current.some((d) => d.assetId === id) || prepared.some((d) => d.assetId === id)) {
          continue;
        }
        if (draftsRef.current.length + prepared.length >= max) {
          rejected += 1;
          if (!limitWarned) {
            limitWarned = true;
            toast(`Можно выбрать до ${max} файлов`);
          }
          continue;
        }
        try {
          const provider = getGalleryProviderForAsset(id);
          const content = await provider.readMediaAsset(id);
          const fallbackFile =
            provider.kind === "fallback" ? getFallbackMediaFile(id) : undefined;
          const file = await materializeAssetFile(content, fallbackFile);
          const draft = await prepareDraftFromFile(file, source, {
            assetId: id,
            kind: content.asset.mediaType,
            width: content.asset.width,
            height: content.asset.height,
            durationMs: content.asset.durationMs ?? undefined,
          });
          prepared.push(draft);
        } catch (err) {
          failed += 1;
          const ge = normalizeGalleryError(err);
          const cause =
            err instanceof Error && err.cause
              ? err.cause instanceof Error
                ? err.cause.message
                : String(err.cause)
              : undefined;
          console.error("[MEDIA-DRAFTS] read asset failed:", {
            id,
            code: ge.code,
            message: ge.message,
            cause,
          });
        }
      }

      if (failed > 0) {
        toast.error("Не удалось открыть выбранный файл");
      }

      const res = appendDrafts(draftsRef.current, prepared, max);
      for (const d of res.rejected) revokeDraftPreview(d);
      for (const d of res.skipped) revokeDraftPreview(d);
      if (res.added.length) commit(res.drafts);
      rejected += res.rejected.length;

      return { added: res.added, rejected, failed };
    },
    [commit, max],
  );

  useEffect(
    () => () => {
      for (const d of draftsRef.current) revokeDraftPreview(d);
      draftsRef.current = [];
    },
    [],
  );

  const selectionOrder = drafts.map((d) => d.draftId);

  return {
    drafts,
    selectedIds: selectionOrder,
    selectionOrder,
    addFromFiles,
    addFromAssetIds,
    removeDraft,
    clear,
  };
}

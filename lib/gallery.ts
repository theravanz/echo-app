"use client";

import { invoke } from "@tauri-apps/api/core";
import { BaseDirectory, readFile, remove } from "@tauri-apps/plugin-fs";
import { inferMimeFromName, makeDraftId, resolveFileMime } from "./media-drafts";

export type MediaKind = "image" | "video";
export type GalleryPermission = "granted" | "limited" | "denied" | "restricted" | "prompt";

export interface MediaAsset {
  id: string;
  mediaType: MediaKind;
  width: number;
  height: number;
  durationMs: number | null;
  thumbnailUrl: string;
  createdAt: number;
}

export interface MediaPage {
  items: MediaAsset[];
  nextOffset: number | null;
  hasMore: boolean;
  permission: GalleryPermission;
}

export interface MediaAssetContent {
  asset: MediaAsset;
  mime: string;
  fileName: string;
  size: number;
  dataBase64: string | null;
  cachedPath: string | null;
}

export type GalleryErrorCode =
  | "permission_denied"
  | "permission_restricted"
  | "not_found"
  | "too_large"
  | "invalid_argument"
  | "unsupported"
  | "bridge_timeout"
  | "native_error";

export class GalleryError extends Error {
  readonly code: GalleryErrorCode;
  constructor(code: GalleryErrorCode, message: string) {
    super(message);
    this.name = "GalleryError";
    this.code = code;
  }
}

const ERROR_CODES: ReadonlySet<string> = new Set([
  "permission_denied",
  "permission_restricted",
  "not_found",
  "too_large",
  "invalid_argument",
  "unsupported",
  "bridge_timeout",
  "native_error",
]);

/** Нормализовать любую ошибку (строка/JSON/объект/Error) в GalleryError. */
export function normalizeGalleryError(err: unknown): GalleryError {
  if (err instanceof GalleryError) return err;
  let code: GalleryErrorCode = "native_error";
  let message = "Ошибка галереи";

  const apply = (obj: Record<string, unknown>) => {
    const rawCode = obj.code;
    if (typeof rawCode === "string" && ERROR_CODES.has(rawCode)) {
      code = rawCode as GalleryErrorCode;
    }
    const rawMessage = obj.message;
    if (typeof rawMessage === "string" && rawMessage.trim()) message = rawMessage.trim();
  };

  if (typeof err === "string") {
    const text = err.trim();
    const jsonStart = text.indexOf("{");
    if (jsonStart >= 0) {
      try {
        const parsed = JSON.parse(text.slice(jsonStart)) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") apply(parsed);
        else message = text || message;
      } catch {
        if (text) message = text;
      }
    } else if (text) {
      message = text;
    }
  } else if (err && typeof err === "object") {
    apply(err as Record<string, unknown>);
    const errMessage = (err as { message?: unknown }).message;
    if (message === "Ошибка галереи" && typeof errMessage === "string" && errMessage.trim()) {
      message = errMessage.trim();
    }
  }
  // OTA-сценарий: фронтенд новее нативного бинарника (команда не
  // зарегистрирована) → трактуем как unsupported, чтобы UI откатился на
  // fallback-провайдер, а не показывал ошибку.
  if (code === "native_error" && /command\s+.*not\s+found|not\s+found.*command/i.test(message)) {
    code = "unsupported";
  }
  return new GalleryError(code, message);
}

/** Человекочитаемое сообщение для тостов/ошибок UI по коду GalleryError. */
export function galleryErrorUiMessage(err: unknown): string {
  const ge = normalizeGalleryError(err);
  switch (ge.code) {
    case "permission_denied":
    case "permission_restricted":
      return "Нет доступа к галерее";
    case "not_found":
      return "Файл не найден в галерее";
    case "too_large":
      return "Файл слишком большой";
    case "invalid_argument":
      return "Некорректный файл";
    case "unsupported":
      return "Галерея устройства недоступна";
    case "bridge_timeout":
      return "Галерея не ответила, попробуйте ещё раз";
    default:
      return "Не удалось открыть галерею";
  }
}

/** 1×1 серый PNG (#27272a); совпадает с EchoMediaStore.PLACEHOLDER_THUMBNAIL на Android. */
export const GALLERY_PLACEHOLDER_THUMBNAIL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQV9cCAADxAHkS5TrzAAAAAElFTkSuQmCC";

export function isPlaceholderThumbnail(url: string | null | undefined): boolean {
  return !url || url === GALLERY_PLACEHOLDER_THUMBNAIL;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function isMobileRuntimePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (ua.includes("Android")) return true;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return ua.includes("Macintosh") && (navigator.maxTouchPoints ?? 0) > 1;
}

// ─── Нативные команды (контракт этапов 3–4) ─────────────────────────────

export async function listRecentMedia(limit = 30, offset = 0): Promise<MediaPage> {
  if (!isTauriRuntime() || !isMobileRuntimePlatform()) {
    throw new GalleryError("unsupported", "Галерея устройства недоступна на этой платформе");
  }
  try {
    return await invoke<MediaPage>("list_recent_media", { limit, offset });
  } catch (err) {
    throw normalizeGalleryError(err);
  }
}

export async function readMediaAsset(id: string): Promise<MediaAssetContent> {
  if (!isTauriRuntime() || !isMobileRuntimePlatform()) {
    throw new GalleryError("unsupported", "Галерея устройства недоступна на этой платформе");
  }
  try {
    const content = await invoke<MediaAssetContent>("read_media_asset", { id });
    // Выбранный оригинал прочитан: первая страница перечитается при следующем
    // открытии шторки (кэш TTL 20 с больше не нужен).
    invalidateGalleryCache();
    return content;
  } catch (err) {
    throw normalizeGalleryError(err);
  }
}

export async function requestMediaPermission(): Promise<GalleryPermission> {
  if (!isTauriRuntime() || !isMobileRuntimePlatform()) {
    throw new GalleryError("unsupported", "Галерея устройства недоступна на этой платформе");
  }
  try {
    return await invoke<GalleryPermission>("request_media_permission");
  } catch (err) {
    throw normalizeGalleryError(err);
  }
}

export interface GalleryProvider {
  kind: "native" | "fallback";
  listRecentMedia(limit: number, offset: number): Promise<MediaPage>;
  readMediaAsset(id: string): Promise<MediaAssetContent>;
  requestMediaPermission?: () => Promise<GalleryPermission>;
}

export const nativeGalleryProvider: GalleryProvider = {
  kind: "native",
  listRecentMedia: (limit, offset) => listRecentMedia(limit, offset),
  readMediaAsset: (id) => readMediaAsset(id),
  requestMediaPermission: () => requestMediaPermission(),
};

// ─── Fallback-провайдер (desktop/web и сборки без нативного моста) ───────
// Контракт list_recent_media/read_media_asset сохранён: пользователь выбирает
// файлы через CTA, они попадают в локальный «последние медиа» список, а
// read_media_asset отдаёт File из памяти.

const fallbackEntries = new Map<
  string,
  { asset: MediaAsset; file: File; thumbUrl: string }
>();

async function measureImage(file: File): Promise<{ width: number; height: number }> {
  try {
    if (typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions);
      const size = { width: bmp.width, height: bmp.height };
      bmp.close?.();
      if (size.width > 0 && size.height > 0) return size;
    }
  } catch {
    /* fallback ниже */
  }
  if (typeof document === "undefined") return { width: 1, height: 1 };
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {});
    return {
      width: img.naturalWidth || 1,
      height: img.naturalHeight || 1,
    };
  } catch {
    return { width: 1, height: 1 };
  } finally {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
}

async function measureVideo(file: File): Promise<{ width: number; height: number; durationMs: number }> {
  if (typeof document === "undefined") return { width: 1, height: 1, durationMs: 0 };
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve) => {
      const video = document.createElement("video");
      video.preload = "metadata";
      video.muted = true;
      let done = false;
      const finish = (res: { width: number; height: number; durationMs: number }) => {
        if (done) return;
        done = true;
        resolve(res);
      };
      video.onloadedmetadata = () => {
        finish({
          width: video.videoWidth || 1,
          height: video.videoHeight || 1,
          durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0,
        });
      };
      video.onerror = () => finish({ width: 1, height: 1, durationMs: 0 });
      video.src = url;
      setTimeout(() => finish({ width: 1, height: 1, durationMs: 0 }), 4000);
    });
  } finally {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
}

/** Добавить выбранные пользователем файлы в локальную fallback-«галерею». */
export async function addFallbackGalleryFiles(files: File[]): Promise<MediaAsset[]> {
  const out: MediaAsset[] = [];
  const baseTime = Date.now();
  let seq = 0;
  for (const file of files) {
    const mime = resolveFileMime(file);
    const isVideo = mime.startsWith("video/");
    const isImage = mime.startsWith("image/");
    if (!isVideo && !isImage) continue;
    const kind: MediaKind = isVideo ? "video" : "image";
    let width = 1;
    let height = 1;
    let durationMs: number | null = null;
    if (isVideo) {
      const m = await measureVideo(file);
      width = Math.max(1, Math.round(m.width));
      height = Math.max(1, Math.round(m.height));
      durationMs = Math.max(0, Math.round(m.durationMs));
    } else {
      const m = await measureImage(file);
      width = Math.max(1, Math.round(m.width));
      height = Math.max(1, Math.round(m.height));
    }
    const id = `local:${kind}:${makeDraftId()}`;
    const thumbUrl = isImage
      ? typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : GALLERY_PLACEHOLDER_THUMBNAIL
      : GALLERY_PLACEHOLDER_THUMBNAIL;
    const asset: MediaAsset = {
      id,
      mediaType: kind,
      width,
      height,
      durationMs,
      thumbnailUrl: thumbUrl,
      createdAt: baseTime + seq++,
    };
    fallbackEntries.set(id, { asset, file, thumbUrl });
    out.push(asset);
  }
  invalidateGalleryCache();
  return out;
}

/** Файл fallback-ассета (используется хуком черновиков вместо base64/кэша). */
export function getFallbackMediaFile(id: string): File | undefined {
  return fallbackEntries.get(id)?.file;
}

export const fallbackGalleryProvider: GalleryProvider = {
  kind: "fallback",
  async listRecentMedia(limit, offset) {
    const all = [...fallbackEntries.values()]
      .map((e) => e.asset)
      .sort((a, b) => b.createdAt - a.createdAt);
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit) || 30));
    const safeOffset = Math.max(0, Math.round(offset) || 0);
    const slice = all.slice(safeOffset, safeOffset + safeLimit);
    const next = safeOffset + slice.length;
    const hasMore = next < all.length;
    return {
      items: slice,
      nextOffset: hasMore ? next : null,
      hasMore,
      permission: "granted",
    };
  },
  async readMediaAsset(id) {
    const entry = fallbackEntries.get(id);
    if (!entry) throw new GalleryError("not_found", "Файл не найден");
    return {
      asset: entry.asset,
      mime: resolveFileMime(entry.file) || (entry.asset.mediaType === "video" ? "video/mp4" : "image/jpeg"),
      fileName: entry.file.name || (entry.asset.mediaType === "video" ? "video" : "image"),
      size: entry.file.size,
      dataBase64: null,
      cachedPath: null,
    };
  },
  async requestMediaPermission() {
    return "granted";
  },
};

/** Сбросить локальные fallback-ассеты и отозвать их blob-превью. */
export function clearFallbackGallery(): void {
  for (const entry of fallbackEntries.values()) {
    if (entry.thumbUrl.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(entry.thumbUrl);
      } catch {
        /* ignore */
      }
    }
  }
  fallbackEntries.clear();
  invalidateGalleryCache();
}

/**
 * Нативный провайдер галереи включается в Tauri-рантайме:
 *   • Android (этап 3) — MediaStore через JNI;
 *   • iOS (этап 4) — PhotoKit через C-ABI (`EchoMediaGallery.swift`).
 *
 * iPadOS 13+ в WKWebView отдаёт UA как у macOS («Macintosh»), поэтому
 * тач-«мак» (`maxTouchPoints > 1`) считаем iOS — как в `openPlatform()`
 * из `lib/files.ts` и `isMobileRuntimePlatform()`. Desktop/web остаются на
 * fallback-провайдере (`list_recent_media` там возвращает `unsupported`).
 */
export function isAndroidNativeGalleryRuntime(): boolean {
  return (
    isTauriRuntime() &&
    typeof navigator !== "undefined" &&
    /Android/i.test(navigator.userAgent || "")
  );
}

export function isIOSNativeGalleryRuntime(): boolean {
  if (!isTauriRuntime() || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return ua.includes("Macintosh") && (navigator.maxTouchPoints ?? 0) > 1;
}

export function isNativeGalleryRuntime(): boolean {
  return isAndroidNativeGalleryRuntime() || isIOSNativeGalleryRuntime();
}

export function getGalleryProvider(): GalleryProvider {
  if (isNativeGalleryRuntime()) {
    return nativeGalleryProvider;
  }
  return fallbackGalleryProvider;
}

/**
 * Провайдер для чтения уже показанного ассета. Fallback-ассеты имеют
 * префикс `local:` и всегда живут в памяти fallback-провайдера — в том числе
 * когда Android-фронтенд новее бинарника (OTA) и галерея откатилась на
 * fallback после `unsupported` от нативной команды.
 */
export function getGalleryProviderForAsset(id: string): GalleryProvider {
  if (id.startsWith("local:")) return fallbackGalleryProvider;
  return getGalleryProvider();
}

// ─── Кэш первой страницы (TTL 20 c) ──────────────────────────────────────

const FIRST_PAGE_TTL_MS = 20_000;
let firstPageCache: { key: string; at: number; page: MediaPage } | null = null;

export function invalidateGalleryCache(): void {
  firstPageCache = null;
}

export async function listRecentMediaCached(
  provider: GalleryProvider,
  limit: number,
  offset: number,
  bypassCache = false,
): Promise<MediaPage> {
  if (
    !bypassCache &&
    offset === 0 &&
    firstPageCache &&
    firstPageCache.key === provider.kind &&
    Date.now() - firstPageCache.at < FIRST_PAGE_TTL_MS
  ) {
    return firstPageCache.page;
  }
  const page = await provider.listRecentMedia(limit, offset);
  if (offset === 0) {
    firstPageCache = { key: provider.kind, at: Date.now(), page };
  }
  return page;
}

// ─── Материализация MediaAssetContent → File ─────────────────────────────

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function materializeAssetFile(
  content: MediaAssetContent,
  fallbackFile?: File,
): Promise<File> {
  if (fallbackFile) return fallbackFile;
  const mime = content.mime || (content.asset.mediaType === "video" ? "video/mp4" : "image/jpeg");
  const name = content.fileName || (content.asset.mediaType === "video" ? "video.mp4" : "image.jpg");
  if (content.dataBase64) {
    const bytes = base64ToBytes(content.dataBase64);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return new File([buffer], name, { type: mime });
  }
  if (content.cachedPath) {
    const bytes = await readFile(content.cachedPath, { baseDir: BaseDirectory.AppCache });
    try {
      await remove(content.cachedPath, { baseDir: BaseDirectory.AppCache });
    } catch {
      /* кэш мог быть уже удалён */
    }
    return new File([bytes], name, { type: mime });
  }
  throw new GalleryError("not_found", "Не удалось прочитать выбранный файл");
}

export function galleryMimeOrFallback(name: string, mime: string): string {
  return (mime || "").trim() || inferMimeFromName(name) || "application/octet-stream";
}

/**
 * Чистая математика мини-редактора (без DOM) — покрывается node-тестами.
 *
 * Пайплайн: decode → rotate → crop → draw/blur → resize → encode → verify.
 * Здесь только расчёты размеров/координат/длительностей и типы контракта.
 */

export type ImageQuality = "sd" | "hd" | "original";

export interface Size {
  w: number;
  h: number;
}

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StrokePoint {
  x: number;
  y: number;
}

export type EditOp =
  | {
      kind: "draw";
      points: StrokePoint[];
      color: string;
      widthNorm: number;
    }
  | {
      kind: "blur";
      points: StrokePoint[];
      radiusNorm: number;
    };

export interface EditState {
  crop: NormalizedRect | null;
  rotation: 0 | 90 | 180 | 270;
  ops: EditOp[];
}

export interface EditedMediaItem {
  draftId: string;
  /** Готовые байты к шифрованию. */
  blob: Blob;
  file_name: string;
  mime: string;
  size: number;
  /** ТОЧНЫЕ финальные пиксели (после ресайза/верификации). */
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  kind: "image" | "video";
  durationMs?: number;
  /** Применялись ли crop/rotate/draw/blur/encode. */
  edited: boolean;
  quality: ImageQuality;
  /** Тумблер «Сжать». */
  compression: boolean;
  /** Отправка как документа («Отправить как файл») — не ImageBubble. */
  asDocument?: boolean;
  /** Не фатальное предупреждение (GIF-анимация, уменьшение для canvas и т.п.). */
  warning?: string;
}

export const IMAGE_QUALITY_TARGETS: Record<Exclude<ImageQuality, "original">, number> = {
  sd: 1600,
  hd: 2560,
};

/** Жёсткий предел длинной стороны для original-рендера (и память, и canvas). */
export const MAX_ORIGINAL_SIDE = 4096;
/** Пиксельные лимиты входа/канваса (iOS WKWebView ≈ 16.7 Мп). */
export const MAX_INPUT_SIDE = 8192;
export const MAX_INPUT_PIXELS = 24_000_000;
export const MAX_CANVAS_PIXELS = 16_000_000;
/** Лимит зашифрованного файла (совпадает с MAX_FILE_BYTES в lib/files.ts). */
export const MAX_EXPORT_BYTES = 10 * 1024 * 1024;

export const EXPORT_ENCODE_QUALITY: Record<ImageQuality, number> = {
  sd: 0.82,
  hd: 0.86,
  original: 0.92,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function validSize(size: Size): Size {
  const w = Math.max(1, Math.round(finiteOr(size?.w, 1)));
  const h = Math.max(1, Math.round(finiteOr(size?.h, 1)));
  return { w, h };
}

/** Вписать размер в квадрат maxSide, не апскейля (пропорции сохраняются). */
export function fitWithin(src: Size, maxSide: number): Size {
  const { w, h } = validSize(src);
  if (!Number.isFinite(maxSide) || maxSide <= 0) return { w, h };
  const longest = Math.max(w, h);
  const scale = Math.min(1, maxSide / longest);
  if (scale >= 1) return { w, h };
  return {
    w: Math.max(1, Math.round(w * scale)),
    h: Math.max(1, Math.round(h * scale)),
  };
}

/**
 * Финальные размеры после ресайза.
 *  - compression=false или quality='original' → без апскейла, но с потолком
 *    MAX_ORIGINAL_SIDE для canvas-рендера;
 *  - sd/hd → длинная сторона 1600/2560, никогда не апскейлим.
 */
export function computeOutputSize(
  src: Size,
  quality: ImageQuality,
  compression = true,
): Size {
  const { w, h } = validSize(src);
  if (!compression || quality === "original") {
    return fitWithin({ w, h }, MAX_ORIGINAL_SIDE);
  }
  const target = IMAGE_QUALITY_TARGETS[quality] ?? IMAGE_QUALITY_TARGETS.hd;
  const longest = Math.max(w, h);
  const scale = Math.min(1, target / longest);
  if (scale >= 1) return { w, h };
  return {
    w: Math.max(1, Math.round(w * scale)),
    h: Math.max(1, Math.round(h * scale)),
  };
}

/** Размеры после поворота на угол, кратный 90°. */
export function applyRotation(w: number, h: number, deg: number): Size {
  const width = Math.max(1, Math.round(finiteOr(w, 1)));
  const height = Math.max(1, Math.round(finiteOr(h, 1)));
  const norm = ((Math.round(finiteOr(deg, 0)) % 360) + 360) % 360;
  if (norm === 90 || norm === 270) return { w: height, h: width };
  return { w: width, h: height };
}

export function normalizeRotation(deg: number): 0 | 90 | 180 | 270 {
  const norm = ((Math.round(finiteOr(deg, 0)) % 360) + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

/**
 * Нормализация кропа в координатах 0..1:
 *  - x/y/w/h приводятся в [0,1], отрицательные/NaN сбрасываются;
 *  - прямоугольник сдвигается внутрь [0,1], если вылезает за границу;
 *  - minSide (нормализованный, опционально) гарантирует минимальную сторону.
 */
export function normalizeCrop(
  rect: Partial<NormalizedRect> | null | undefined,
  minSide = 0,
): NormalizedRect {
  const min = clamp(finiteOr(minSide, 0), 0, 1);
  let x = clamp(finiteOr(rect?.x, 0), 0, 1);
  let y = clamp(finiteOr(rect?.y, 0), 0, 1);
  let w = clamp(finiteOr(rect?.w, 1), 0, 1);
  let h = clamp(finiteOr(rect?.h, 1), 0, 1);
  if (w < min) w = min;
  if (h < min) h = min;
  if (w <= 0) w = Math.max(min, 1e-6);
  if (h <= 0) h = Math.max(min, 1e-6);
  if (x + w > 1) x = Math.max(0, 1 - w);
  if (y + h > 1) y = Math.max(0, 1 - h);
  return { x, y, w, h };
}

/** Нормализованный кроп → пиксельный прямоугольник для drawImage. */
export function cropToPixels(
  rect: NormalizedRect | null | undefined,
  baseW: number,
  baseH: number,
  minPx = 32,
): { x: number; y: number; w: number; h: number } {
  const bw = Math.max(1, Math.round(finiteOr(baseW, 1)));
  const bh = Math.max(1, Math.round(finiteOr(baseH, 1)));
  if (!rect) return { x: 0, y: 0, w: bw, h: bh };
  const n = normalizeCrop(rect);
  let w = Math.max(1, Math.round(n.w * bw));
  let h = Math.max(1, Math.round(n.h * bh));
  const minW = Math.min(bw, Math.max(1, Math.round(minPx)));
  const minH = Math.min(bh, Math.max(1, Math.round(minPx)));
  if (w < minW) w = minW;
  if (h < minH) h = minH;
  let x = Math.round(n.x * bw);
  let y = Math.round(n.y * bh);
  x = clamp(x, 0, Math.max(0, bw - w));
  y = clamp(y, 0, Math.max(0, bh - h));
  return { x, y, w, h };
}

/** Длительность видео: m:ss, а для ≥ 1 часа — h:mm:ss. */
export function formatDurationMs(ms: number): string {
  const totalSec = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
  return `${m}:${pad(s)}`;
}

/** Шаги снижения размера, если энкод всё ещё больше лимита. */
export type DowngradeStep =
  | { kind: "quality"; quality: "sd" }
  | { kind: "encode-quality"; encodeQuality: number }
  | { kind: "max-side"; maxSide: number };

export const DOWNGRADE_STEPS: readonly DowngradeStep[] = [
  { kind: "quality", quality: "sd" },
  { kind: "encode-quality", encodeQuality: 0.8 },
  { kind: "encode-quality", encodeQuality: 0.72 },
  { kind: "encode-quality", encodeQuality: 0.64 },
  { kind: "max-side", maxSide: 1280 },
];

/**
 * Следующий шаг даунгрейда при превышении MAX_EXPORT_BYTES.
 * `attempt` — номер попытки (0-based). null → шагов больше нет / размер ок.
 */
export function nextDowngradeStep(size: number, attempt = 0): DowngradeStep | null {
  if (!Number.isFinite(size) || size <= MAX_EXPORT_BYTES) return null;
  if (!Number.isInteger(attempt) || attempt < 0) return null;
  if (attempt >= DOWNGRADE_STEPS.length) return null;
  return DOWNGRADE_STEPS[attempt];
}

/** Безопасное имя файла для экспорта: исходный базис + актуальное расширение. */
export function exportFileName(originalName: string, mime: string): string {
  const clean = (originalName || "image").replace(/[\\/:*?"<>|]/g, "_").trim() || "image";
  const mimeExt =
    mime === "image/webp" ? "webp"
      : mime === "image/png" ? "png"
        : mime === "image/gif" ? "gif"
          : "jpg";
  if (/\.[a-z0-9]{2,5}$/i.test(clean)) {
    return clean.replace(/\.[a-z0-9]{2,5}$/i, `.${mimeExt}`);
  }
  return `${clean}.${mimeExt}`;
}

export function hasEdits(state: EditState | null | undefined): boolean {
  if (!state) return false;
  return (
    state.rotation !== 0 ||
    Boolean(state.crop) ||
    (Array.isArray(state.ops) && state.ops.length > 0)
  );
}

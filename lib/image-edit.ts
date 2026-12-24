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
      id: string;
      kind: "draw";
      points: StrokePoint[];
      color: string;
      widthNorm: number;
      /** Прозрачность 0..1 (по умолчанию 1). */
      opacity?: number;
    }
  | {
      id: string;
      kind: "blur";
      points: StrokePoint[];
      /** Объединённые подряд blur-штрихи (каждый — отдельная полилиния без соединительной линии). */
      strokes?: StrokePoint[][];
      radiusNorm: number;
    }
  | {
      id: string;
      kind: "text";
      text: string;
      /** Центр/якорь надписи в нормализованных координатах повёрнутого изображения. */
      x: number;
      y: number;
      color: string;
      fontSizeNorm: number;
      /** Прозрачность 0..1 (по умолчанию 1). */
      opacity?: number;
      background?: "none" | "soft" | "solid";
    };

export type EditRotation = 0 | 90 | 180 | 270;

export const EDIT_STATE_VERSION = 2 as const;

export interface EditState {
  version: 2;
  crop: NormalizedRect | null;
  rotation: EditRotation;
  ops: EditOp[];
}

export function createEmptyEditState(): EditState {
  return { version: EDIT_STATE_VERSION, crop: null, rotation: 0, ops: [] };
}

let editOpCounter = 0;

/** Уникальный id операции (для ключей и эфемерного выделения). */
export function makeEditOpId(): string {
  editOpCounter += 1;
  return `op-${Date.now().toString(36)}-${editOpCounter.toString(36)}`;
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

/* ─────────────────────────── Кисть и геометрия stage ─────────────────────────── */

/** Минимальное расстояние между точками штриха в нормализованных координатах. */
export const MIN_STROKE_POINT_DISTANCE = 0.0015;

export function normalizeStrokePoint(point: Partial<StrokePoint> | null | undefined): StrokePoint {
  return {
    x: clamp(finiteOr(point?.x, 0), 0, 1),
    y: clamp(finiteOr(point?.y, 0), 0, 1),
  };
}

export function strokePointDistance(a: StrokePoint, b: StrokePoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function shouldKeepStrokePoint(
  previous: StrokePoint,
  next: StrokePoint,
  minDistance = MIN_STROKE_POINT_DISTANCE,
): boolean {
  return strokePointDistance(previous, next) >= Math.max(0, finiteOr(minDistance, 0));
}

/**
 * Добавляет точку к штриху, если она достаточно далека от последней.
 * Мутирует массив (используется в pointermove-ref), но не усещает его.
 */
export function appendStrokePoint(
  points: StrokePoint[],
  point: Partial<StrokePoint> | null | undefined,
  minDistance = MIN_STROKE_POINT_DISTANCE,
): boolean {
  const p = normalizeStrokePoint(point);
  if (points.length > 0 && !shouldKeepStrokePoint(points[points.length - 1], p, minDistance)) {
    return false;
  }
  points.push(p);
  return true;
}

export interface StageRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Прямоугольник повёрнутого изображения, вписанного в бокс stage.
 * Координаты — в CSS-пикселях контейнера stage. Все оверлеи используют именно
 * этот прямоугольник, поэтому координаты 0..1 совпадают с экспортом.
 */
export function computeStageRect(
  box: Size,
  image: Size,
  rotation: EditRotation = 0,
  maxUpscale = 4,
): StageRect {
  const bw = Math.max(0, finiteOr(box?.w, 0));
  const bh = Math.max(0, finiteOr(box?.h, 0));
  if (bw <= 0 || bh <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  const src = validSize(image);
  const rotated = applyRotation(src.w, src.h, rotation);
  const cap = Number.isFinite(maxUpscale) && maxUpscale > 0 ? maxUpscale : 4;
  const scale = Math.min(bw / rotated.w, bh / rotated.h, cap);
  const w = Math.max(1, rotated.w * scale);
  const h = Math.max(1, rotated.h * scale);
  return { x: (bw - w) / 2, y: (bh - h) / 2, w, h };
}

/** Перевод координат клиента в нормализованные 0..1 внутри прямоугольника stage. */
export function clientToNormalized(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): StrokePoint | null {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: clamp((clientX - rect.left) / rect.width, 0, 1),
    y: clamp((clientY - rect.top) / rect.height, 0, 1),
  };
}

/** Размеры canvas-превью: повёрнутое изображение, вписанное в maxSide без апскейла. */
export function previewSize(image: Size, rotation: EditRotation = 0, maxSide = 1600): Size {
  const src = validSize(image);
  const rotated = applyRotation(src.w, src.h, rotation);
  return fitWithin(rotated, maxSide);
}

/**
 * Параметры гладкого StackBlur-ядра (без ctx.filter):
 *  - исходник уменьшается всего в ~3–4 раза до рабочей длинной стороны 280–360px
 *    (сохраняет плавность форм, без квадратной сетки интерполяции);
 *  - радиус StackBlur 18..24 пропорционально рабочему размеру.
 */
export const BLUR_MIN_WORK_SIDE = 280;
export const BLUR_MAX_WORK_SIDE = 360;
export const BLUR_WORK_DIVISOR = 3;
export const BLUR_STACK_RADIUS_MIN = 18;
export const BLUR_STACK_RADIUS_MAX = 24;

export function blurTargetLongSide(longSide: number): number {
  const longest = Math.max(1, Math.round(finiteOr(longSide, 1)));
  if (longest <= BLUR_MAX_WORK_SIDE) return longest;
  const target = Math.round(longest / BLUR_WORK_DIVISOR);
  return clamp(target, BLUR_MIN_WORK_SIDE, BLUR_MAX_WORK_SIDE);
}

/** Размер рабочей копии для StackBlur (пропорции сохраняются). */
export function blurTargetSize(size: Size): Size {
  const src = validSize(size);
  const longest = Math.max(src.w, src.h);
  const targetLong = blurTargetLongSide(longest);
  if (targetLong >= longest) return src;
  const scale = targetLong / longest;
  return {
    w: Math.max(1, Math.round(src.w * scale)),
    h: Math.max(1, Math.round(src.h * scale)),
  };
}

/** Радиус StackBlur 18..24 пропорционально рабочему размеру (280..360px). */
export function blurStackRadius(longSide: number): number {
  const longest = Math.max(1, finiteOr(longSide, 1));
  const t = clamp((longest - BLUR_MIN_WORK_SIDE) / (BLUR_MAX_WORK_SIDE - BLUR_MIN_WORK_SIDE), 0, 1);
  return Math.round(BLUR_STACK_RADIUS_MIN + t * (BLUR_STACK_RADIUS_MAX - BLUR_STACK_RADIUS_MIN));
}

/* ─────────────────────────── История blur-операций ─────────────────────────── */

/** Все подштрихи blur-операции (объединённые ops хранят несколько полилиний). */
export function getBlurStrokes(
  op: Extract<EditOp, { kind: "blur" }>,
): StrokePoint[][] {
  if (Array.isArray(op.strokes) && op.strokes.length > 0) {
    return op.strokes.filter((stroke) => Array.isArray(stroke) && stroke.length > 0);
  }
  return Array.isArray(op.points) && op.points.length > 0 ? [op.points] : [];
}

export function hasOpGeometry(op: EditOp): boolean {
  if (op.kind === "blur") return getBlurStrokes(op).length > 0;
  if (op.kind === "text") return typeof op.text === "string" && op.text.trim().length > 0;
  return Array.isArray(op.points) && op.points.length > 0;
}

/**
 * Добавляет операцию в историю. Подряд идущие blur-штрихи одного радиуса
 * (до следующего draw) объединяются в одну операцию с отдельными подштрихами,
 * поэтому повторные проходы не тратят шаг Undo. Соединительная линия между
 * разными штрихами не появляется.
 */
export function appendEditOp(ops: EditOp[], op: EditOp): EditOp[] {
  const last = ops[ops.length - 1];
  if (
    op.kind === "blur" &&
    last &&
    last.kind === "blur" &&
    Math.abs(last.radiusNorm - op.radiusNorm) < 1e-9
  ) {
    const prevStrokes = getBlurStrokes(last);
    const newStrokes = getBlurStrokes(op);
    if (prevStrokes.length > 0 && newStrokes.length > 0) {
      const merged: Extract<EditOp, { kind: "blur" }> = {
        ...last,
        strokes: [...prevStrokes, ...newStrokes],
      };
      return [...ops.slice(0, -1), merged];
    }
  }
  return [...ops, op];
}

function pointToSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 0) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/**
 * Все ли точки нового blur-штриха уже покрыты существующей маской blur
 * (только blur-ops после последнего draw; тело маски — radiusNorm).
 * Используется, чтобы не создавать холостой шаг Undo.
 */
export function isBlurStrokeCovered(
  ops: EditOp[],
  points: StrokePoint[],
  radiusNorm: number,
  aspect = 1,
  tolerance = 1e-6,
): boolean {
  if (!Array.isArray(points) || points.length === 0) return false;
  const aspectY = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const existing: Array<Extract<EditOp, { kind: "blur" }>> = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.kind === "draw") break;
    if (op.kind === "blur" && getBlurStrokes(op).length > 0) existing.push(op);
  }
  if (existing.length === 0) return false;

  for (const p of points) {
    const px = p.x;
    const py = p.y * aspectY;
    let covered = false;
    for (const op of existing) {
      if (op.radiusNorm + tolerance < radiusNorm) continue;
      for (const stroke of getBlurStrokes(op)) {
        let dist: number;
        if (stroke.length === 1) {
          dist = Math.hypot(px - stroke[0].x, py - stroke[0].y * aspectY);
        } else {
          dist = Infinity;
          for (let i = 1; i < stroke.length; i++) {
            const a = stroke[i - 1];
            const b = stroke[i];
            const d = pointToSegmentDistance(
              px,
              py,
              a.x,
              a.y * aspectY,
              b.x,
              b.y * aspectY,
            );
            if (d < dist) dist = d;
          }
        }
        if (dist + radiusNorm <= op.radiusNorm + tolerance) {
          covered = true;
          break;
        }
      }
      if (covered) break;
    }
    if (!covered) return false;
  }
  return true;
}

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

export type TextBackground = "none" | "soft" | "solid";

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
      background?: TextBackground;
      /** Максимальная ширина блока 0..1 (доля ширины изображения), по ней переносится текст. */
      maxWidthNorm?: number;
    };

export type TextEditOp = Extract<EditOp, { kind: "text" }>;
export type TextOpPatch = Partial<
  Pick<
    TextEditOp,
    "text" | "x" | "y" | "color" | "fontSizeNorm" | "opacity" | "background" | "maxWidthNorm"
  >
>;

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

/* ─────────────────────────── Текст поверх фото ─────────────────────────── */

export const TEXT_MAX_LENGTH = 300;
/** Общий предохранитель: максимум текстовых блоков на один кадр. */
export const TEXT_MAX_OPS = 20;
/** Единый font-stack для canvas-превью, экспорта и DOM-оверлея ввода. */
export const TEXT_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
export const TEXT_FONT_WEIGHT = 600;
export const TEXT_LINE_HEIGHT = 1.2;
/** Отступы подложки в долях размера шрифта. */
export const TEXT_PADDING_X = 0.35;
export const TEXT_PADDING_Y = 0.22;
export const TEXT_DEFAULT_FONT_SIZE_NORM = 0.09;
export const TEXT_MIN_FONT_SIZE_NORM = 0.02;
export const TEXT_MAX_FONT_SIZE_NORM = 0.5;
export const TEXT_DEFAULT_MAX_WIDTH_NORM = 0.86;
export const TEXT_DEFAULT_TEXT = "Текст";
export const TEXT_BACKGROUND_VALUES: readonly TextBackground[] = ["none", "soft", "solid"];

/** Обрезает текст блока до лимита, не разрывая суррогатные пары/эмодзи. */
export function clampTextValue(value: unknown): string {
  const source = typeof value === "string" ? value : "";
  const codePoints = Array.from(source);
  return codePoints.length > TEXT_MAX_LENGTH
    ? codePoints.slice(0, TEXT_MAX_LENGTH).join("")
    : source;
}

export function normalizeTextFontSize(value: unknown): number {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? value
      : TEXT_DEFAULT_FONT_SIZE_NORM;
  return clamp(n, TEXT_MIN_FONT_SIZE_NORM, TEXT_MAX_FONT_SIZE_NORM);
}

export function normalizeTextBackground(value: unknown): TextBackground {
  return value === "none" || value === "soft" || value === "solid" ? value : "none";
}

export function normalizeTextMaxWidth(value: unknown): number {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? value
      : TEXT_DEFAULT_MAX_WIDTH_NORM;
  return clamp(n, 0.1, 1);
}

export function textFontCss(fontSizePx: number, weight = TEXT_FONT_WEIGHT): string {
  return `${weight} ${Math.max(1, finiteOr(fontSizePx, 1))}px ${TEXT_FONT_STACK}`;
}

export interface CreateTextOpInput {
  id: string;
  x: number;
  y: number;
  text?: string;
  color: string;
  fontSizeNorm?: number;
  opacity?: number;
  background?: TextBackground;
  maxWidthNorm?: number;
}

/** Создаёт валидную text-операцию с дефолтами и зажимом координат/размера. */
export function createTextEditOp(input: CreateTextOpInput): TextEditOp {
  const op: TextEditOp = {
    id: input.id,
    kind: "text",
    text: clampTextValue(input.text ?? TEXT_DEFAULT_TEXT),
    x: clamp(finiteOr(input.x, 0.5), 0, 1),
    y: clamp(finiteOr(input.y, 0.5), 0, 1),
    color: typeof input.color === "string" && input.color ? input.color : "#ffffff",
    fontSizeNorm: normalizeTextFontSize(input.fontSizeNorm),
    background: normalizeTextBackground(input.background),
  };
  if (typeof input.opacity === "number" && Number.isFinite(input.opacity)) {
    op.opacity = clamp(input.opacity, 0, 1);
  }
  if (typeof input.maxWidthNorm === "number" && Number.isFinite(input.maxWidthNorm)) {
    op.maxWidthNorm = normalizeTextMaxWidth(input.maxWidthNorm);
  }
  return op;
}

/** Патч текстовой операции по id; возвращает исходный массив, если ничего не изменилось. */
export function updateTextOp(ops: EditOp[], id: string, patch: TextOpPatch): EditOp[] {
  let changed = false;
  const next = ops.map((op) => {
    if (op.id !== id || op.kind !== "text") return op;
    const updated: TextEditOp = { ...op };
    if (patch.text !== undefined) updated.text = clampTextValue(patch.text);
    if (patch.x !== undefined) updated.x = clamp(finiteOr(patch.x, op.x), 0, 1);
    if (patch.y !== undefined) updated.y = clamp(finiteOr(patch.y, op.y), 0, 1);
    if (patch.color !== undefined && typeof patch.color === "string" && patch.color) {
      updated.color = patch.color;
    }
    if (patch.fontSizeNorm !== undefined) {
      updated.fontSizeNorm = normalizeTextFontSize(patch.fontSizeNorm);
    }
    if (patch.opacity !== undefined) {
      updated.opacity = clamp(finiteOr(patch.opacity, op.opacity ?? 1), 0, 1);
    }
    if (patch.background !== undefined) {
      updated.background = normalizeTextBackground(patch.background);
    }
    if (patch.maxWidthNorm !== undefined) {
      updated.maxWidthNorm = normalizeTextMaxWidth(patch.maxWidthNorm);
    }
    if (
      updated.text !== op.text ||
      updated.x !== op.x ||
      updated.y !== op.y ||
      updated.color !== op.color ||
      updated.fontSizeNorm !== op.fontSizeNorm ||
      updated.opacity !== op.opacity ||
      updated.background !== op.background ||
      updated.maxWidthNorm !== op.maxWidthNorm
    ) {
      changed = true;
      return updated;
    }
    return op;
  });
  return changed ? next : ops;
}

export function removeEditOp(ops: EditOp[], id: string): EditOp[] {
  const next = ops.filter((op) => op.id !== id);
  return next.length === ops.length ? ops : next;
}

export function countTextOps(ops: EditOp[]): number {
  let count = 0;
  for (const op of ops) {
    if (op.kind === "text") count += 1;
  }
  return count;
}

export function canAddTextOp(ops: EditOp[]): boolean {
  return countTextOps(ops) < TEXT_MAX_OPS;
}

export interface TextLineMetrics {
  text: string;
  width: number;
}

/**
 * Раскладка строк: явные \n сохраняются, длинные строки переносятся по словам
 * в пределах maxWidthPx; слово шире лимита режется по символам.
 * Один и тот же алгоритм используется в canvas-рендере и DOM-оверлее.
 */
export function wrapTextLines(
  text: string,
  maxWidthPx: number,
  measure: (line: string) => number,
): TextLineMetrics[] {
  const source = typeof text === "string" ? text : "";
  const safeMeasure = (value: string): number => {
    try {
      const width = Number(measure(value));
      return Number.isFinite(width) && width > 0 ? width : 0;
    } catch {
      return 0;
    }
  };
  const limit =
    Number.isFinite(maxWidthPx) && maxWidthPx > 0 ? maxWidthPx : Infinity;
  const lines: TextLineMetrics[] = [];
  const pushLine = (value: string) => {
    lines.push({ text: value, width: safeMeasure(value) });
  };

  for (const paragraph of source.split(/\r?\n/)) {
    if (paragraph.trim().length === 0) {
      pushLine("");
      continue;
    }
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (limit === Infinity || safeMeasure(candidate) <= limit) {
        current = candidate;
        continue;
      }
      if (current) {
        pushLine(current);
        current = "";
      }
      if (safeMeasure(word) <= limit) {
        current = word;
        continue;
      }
      // Слишком длинное слово — режем по символам (с учётом суррогатных пар).
      let chunk = "";
      for (const ch of Array.from(word)) {
        const next = chunk + ch;
        if (chunk && safeMeasure(next) > limit) {
          pushLine(chunk);
          chunk = ch;
        } else {
          chunk = next;
        }
      }
      current = chunk;
    }
    if (current) pushLine(current);
  }

  if (lines.length === 0) lines.push({ text: "", width: 0 });
  return lines;
}

export interface TextBlockLayout {
  lines: TextLineMetrics[];
  fontSizePx: number;
  lineHeightPx: number;
  padXPx: number;
  padYPx: number;
  radiusPx: number;
  maxWidthPx: number;
  textWidth: number;
  textHeight: number;
  centerX: number;
  centerY: number;
  /** Прямоугольник глифов без отступов подложки. */
  textBox: { x: number; y: number; w: number; h: number };
  /** Прямоугольник подложки (глифы + padding). */
  box: { x: number; y: number; w: number; h: number };
  /** Минимальная область для DOM-textarea/рамки выделения (не уже 2em). */
  inputBox: { x: number; y: number; w: number; h: number };
}

/**
 * Единая геометрия текстового блока в пикселях canvas/DOM:
 * центр в (x,y), масштаб шрифта от ширины, line-height 1.2,
 * padding и радиус подложки пропорциональны размеру шрифта.
 */
export function computeTextLayout(
  op: Pick<TextEditOp, "text" | "x" | "y" | "fontSizeNorm"> &
    Partial<Pick<TextEditOp, "background" | "maxWidthNorm">>,
  width: number,
  height: number,
  measure: (line: string) => number,
): TextBlockLayout {
  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  const fontSizePx = Math.max(1, normalizeTextFontSize(op.fontSizeNorm) * w);
  const lineHeightPx = fontSizePx * TEXT_LINE_HEIGHT;
  const padXPx = fontSizePx * TEXT_PADDING_X;
  const padYPx = fontSizePx * TEXT_PADDING_Y;
  const maxWidthPx = Math.max(fontSizePx, normalizeTextMaxWidth(op.maxWidthNorm) * w);
  const measured = (line: string): number => {
    try {
      const value = Number(measure(line));
      if (Number.isFinite(value) && value >= 0) return value;
    } catch {
      /* fallback ниже */
    }
    return line.length * fontSizePx * 0.6;
  };
  const lines = wrapTextLines(clampTextValue(op.text), maxWidthPx, measured);
  const textWidth = lines.reduce((max, line) => Math.max(max, line.width), 0);
  const textHeight = Math.max(1, lines.length) * lineHeightPx;
  const centerX = clamp(finiteOr(op.x, 0.5), 0, 1) * w;
  const centerY = clamp(finiteOr(op.y, 0.5), 0, 1) * h;
  const background = normalizeTextBackground(op.background);
  const radiusPx = fontSizePx * (background === "solid" ? 0.22 : 0.3);
  const inputTextWidth = Math.max(textWidth, fontSizePx * 2);
  return {
    lines,
    fontSizePx,
    lineHeightPx,
    padXPx,
    padYPx,
    radiusPx,
    maxWidthPx,
    textWidth,
    textHeight,
    centerX,
    centerY,
    textBox: {
      x: centerX - textWidth / 2,
      y: centerY - textHeight / 2,
      w: textWidth,
      h: textHeight,
    },
    box: {
      x: centerX - textWidth / 2 - padXPx,
      y: centerY - textHeight / 2 - padYPx,
      w: textWidth + padXPx * 2,
      h: textHeight + padYPx * 2,
    },
    inputBox: {
      x: centerX - inputTextWidth / 2 - padXPx,
      y: centerY - textHeight / 2 - padYPx,
      w: inputTextWidth + padXPx * 2,
      h: textHeight + padYPx * 2,
    },
  };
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

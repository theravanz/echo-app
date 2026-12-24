"use client";

import {
  applyRotation,
  blurStackRadius,
  blurTargetSize,
  getBlurStrokes,
  hasOpGeometry,
  normalizeRotation,
  type EditOp,
  type EditRotation,
  type EditState,
  type StrokePoint,
} from "./image-edit.ts";
import { stackBlurRGBA } from "./stack-blur.ts";

const MAX_BLUR_MASK_SIDE = 1024;

export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas недоступен");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

/** Ступенчатое изменение размера (уменьшение вдвое + финальный шаг). */
export function resizeCanvas(src: HTMLCanvasElement, outW: number, outH: number): HTMLCanvasElement {
  const targetW = Math.max(1, Math.round(outW));
  const targetH = Math.max(1, Math.round(outH));
  let w = src.width;
  let h = src.height;
  let cur = src;
  while (w / 2 >= targetW && h / 2 >= targetH && (w > targetW || h > targetH)) {
    const nw = Math.max(targetW, Math.round(w / 2));
    const nh = Math.max(targetH, Math.round(h / 2));
    if (nw === w && nh === h) break;
    const step = makeCanvas(nw, nh);
    ctx2d(step).drawImage(cur, 0, 0, w, h, 0, 0, nw, nh);
    cur = step;
    w = nw;
    h = nh;
  }
  if (w === targetW && h === targetH) return cur;
  const out = makeCanvas(targetW, targetH);
  ctx2d(out).drawImage(cur, 0, 0, w, h, 0, 0, targetW, targetH);
  return out;
}

/** Рисует исходник с поворотом на 0/90/180/270 в canvas нужного размера. */
export function drawRotatedCanvas(
  src: CanvasImageSource,
  w: number,
  h: number,
  deg: EditRotation,
): HTMLCanvasElement {
  const rotation = normalizeRotation(deg);
  const out = applyRotation(w, h, rotation);
  const canvas = makeCanvas(out.w, out.h);
  const ctx = ctx2d(canvas);
  if (rotation === 0) {
    ctx.drawImage(src, 0, 0, out.w, out.h);
    return canvas;
  }
  ctx.save();
  ctx.translate(out.w / 2, out.h / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(src, -w / 2, -h / 2, w, h);
  ctx.restore();
  return canvas;
}

/**
 * Гладкое мгновенное размытие «как в Telegram» без ctx.filter / backdrop-filter:
 *  - downscale всего в 3–4 раза (рабочая длинная сторона 280–360px),
 *  - StackBlur по ImageData с радиусом 18..24 (без квадратной сетки),
 *  - upscale обратно с imageSmoothingQuality = "high".
 * Одна и та же функция используется в live-превью, превью редактора и экспорте.
 */
export function buildBlurCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const target = blurTargetSize({ w: src.width, h: src.height });
  const work = makeCanvas(target.w, target.h);
  const wctx = ctx2d(work);
  wctx.imageSmoothingEnabled = true;
  wctx.imageSmoothingQuality = "high";
  wctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, work.width, work.height);

  try {
    const imageData = wctx.getImageData(0, 0, work.width, work.height);
    stackBlurRGBA(
      imageData.data,
      work.width,
      work.height,
      blurStackRadius(Math.max(work.width, work.height)),
    );
    wctx.putImageData(imageData, 0, 0);
  } catch {
    // Tainted canvas: безопасный fallback на сглаженный downscale/upscale.
    const small = resizeCanvas(work, Math.max(1, Math.round(work.width / 3)), Math.max(1, Math.round(work.height / 3)));
    wctx.clearRect(0, 0, work.width, work.height);
    wctx.drawImage(small, 0, 0, small.width, small.height, 0, 0, work.width, work.height);
  }

  const out = makeCanvas(src.width, src.height);
  const octx = ctx2d(out);
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = "high";
  octx.drawImage(work, 0, 0, work.width, work.height, 0, 0, out.width, out.height);
  return out;
}

function normalizeMaskStrokes(
  pointsOrStrokes: StrokePoint[] | StrokePoint[][],
): StrokePoint[][] {
  if (!pointsOrStrokes || pointsOrStrokes.length === 0) return [];
  if (Array.isArray(pointsOrStrokes[0])) {
    return (pointsOrStrokes as StrokePoint[][]).filter(
      (stroke) => Array.isArray(stroke) && stroke.length > 0,
    );
  }
  return [pointsOrStrokes as StrokePoint[]];
}

function traceMaskStroke(
  ctx: CanvasRenderingContext2D,
  stroke: StrokePoint[],
  mw: number,
  mh: number,
  radius: number,
): void {
  if (stroke.length === 1) {
    ctx.beginPath();
    ctx.arc(stroke[0].x * mw, stroke[0].y * mh, radius, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(stroke[0].x * mw, stroke[0].y * mh);
  for (let i = 1; i < stroke.length; i++) {
    ctx.lineTo(stroke[i].x * mw, stroke[i].y * mh);
  }
  ctx.stroke();
}

/**
 * Маска штриха размытия: тело 100% непрозрачное (globalAlpha = 1, чёрный),
 * а по краю — мягкая растушёвка через shadowBlur того же чёрного цвета
 * (ctx.filter не используется — совместимо с Safari/WKWebView).
 */
export function buildBlurMask(
  width: number,
  height: number,
  pointsOrStrokes: StrokePoint[] | StrokePoint[][],
  radiusPx: number,
): HTMLCanvasElement {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const scale = Math.min(1, MAX_BLUR_MASK_SIDE / Math.max(w, h));
  const mw = Math.max(1, Math.round(w * scale));
  const mh = Math.max(1, Math.round(h * scale));
  const mask = makeCanvas(mw, mh);
  const ctx = ctx2d(mask);
  const strokes = normalizeMaskStrokes(pointsOrStrokes);
  if (strokes.length === 0) return mask;
  const radius = Math.max(0.5, radiusPx * scale);
  const softEdge = Math.max(2, radius * 0.45);

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = radius * 2;

  // Проход 1: мягкий ореол по краю + тело.
  ctx.shadowColor = "#000000";
  ctx.shadowBlur = softEdge;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  for (const stroke of strokes) traceMaskStroke(ctx, stroke, mw, mh, radius);

  // Проход 2: тело штриха гарантированно 100% непрозрачное (без тени).
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  for (const stroke of strokes) traceMaskStroke(ctx, stroke, mw, mh, radius);
  ctx.restore();
  return mask;
}

/** Прозрачность операции (0..1) → globalAlpha для canvas. */
export function opacityToGlobalAlpha(opacity?: number | null): number {
  if (typeof opacity !== "number" || !Number.isFinite(opacity)) return 1;
  return Math.min(1, Math.max(0, opacity));
}

const TEXT_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const TEXT_LINE_HEIGHT = 1.2;
const TEXT_PADDING_X = 0.35;
const TEXT_PADDING_Y = 0.22;

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
  ctx.fill();
}

/**
 * Текстовый блок: тот же расчёт метрик в превью и экспорте.
 * Прозрачность (op.opacity) умножается на alpha подложки и глифов.
 */
export function drawTextOp(
  ctx: CanvasRenderingContext2D,
  op: Extract<EditOp, { kind: "text" }>,
  width: number,
  height: number,
): void {
  const text = typeof op.text === "string" ? op.text : "";
  if (text.trim().length === 0) return;
  const lines = text.split(/\r?\n/);
  const fontSize = Math.max(1, (Number.isFinite(op.fontSizeNorm) ? op.fontSizeNorm : 0.08) * width);
  const lineHeight = fontSize * TEXT_LINE_HEIGHT;
  const cx = (Number.isFinite(op.x) ? op.x : 0.5) * width;
  const cy = (Number.isFinite(op.y) ? op.y : 0.5) * height;
  const alpha = opacityToGlobalAlpha(op.opacity);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = `600 ${fontSize}px ${TEXT_FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const widths = lines.map((line) => {
    try {
      if (typeof ctx.measureText === "function") return ctx.measureText(line).width;
    } catch {
      /* ignore */
    }
    return line.length * fontSize * 0.6;
  });
  const maxWidth = Math.max(0, ...widths);
  const blockHeight = lines.length * lineHeight;
  const background = op.background ?? "none";

  if (background !== "none") {
    const padX = fontSize * TEXT_PADDING_X;
    const padY = fontSize * TEXT_PADDING_Y;
    const radius = background === "solid" ? fontSize * 0.22 : fontSize * 0.3;
    const bgAlpha = background === "solid" ? 0.9 : 0.55;
    ctx.fillStyle = `rgba(0, 0, 0, ${bgAlpha})`;
    fillRoundedRect(
      ctx,
      cx - maxWidth / 2 - padX,
      cy - blockHeight / 2 - padY,
      maxWidth + padX * 2,
      blockHeight + padY * 2,
      radius,
    );
  }

  ctx.fillStyle = op.color || "#ffffff";
  const startY = cy - blockHeight / 2 + lineHeight / 2;
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], cx, startY + i * lineHeight);
  }
  ctx.restore();
}

export function drawDrawOp(
  ctx: CanvasRenderingContext2D,
  op: Extract<EditOp, { kind: "draw" }>,
  width: number,
  height: number,
): void {
  const pts = op.points;
  if (!pts || pts.length === 0) return;
  const color = op.color || "#ff3b30";
  const lineWidth = Math.max(1, op.widthNorm * width);
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = opacityToGlobalAlpha(op.opacity);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = lineWidth;
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x * width, pts[0].y * height, lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(pts[0].x * width, pts[0].y * height);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x * width, pts[i].y * height);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Проявляет пиксели из готового blurredSnapshot строго через непрозрачную маску
 * (source-over + destination-in). Сам blurredSnapshot не мутируется, поэтому
 * повторные мазки по тому же месту дают абсолютно тот же результат.
 */
export function applyBlurOp(
  target: HTMLCanvasElement,
  op: Extract<EditOp, { kind: "blur" }>,
  blurredSnapshot?: HTMLCanvasElement,
): void {
  const strokes = getBlurStrokes(op);
  if (strokes.length === 0) return;
  const w = target.width;
  const h = target.height;
  const radiusPx = Math.max(1, op.radiusNorm * w);
  const blurred = blurredSnapshot ?? buildBlurCanvas(target);
  const mask = buildBlurMask(w, h, strokes, radiusPx);

  const layer = makeCanvas(w, h);
  const lctx = ctx2d(layer);
  lctx.drawImage(blurred, 0, 0, blurred.width, blurred.height, 0, 0, w, h);
  lctx.globalCompositeOperation = "destination-in";
  lctx.drawImage(mask, 0, 0, mask.width, mask.height, 0, 0, w, h);
  lctx.globalCompositeOperation = "source-over";

  const tctx = ctx2d(target);
  tctx.save();
  tctx.globalCompositeOperation = "source-over";
  tctx.drawImage(layer, 0, 0);
  tctx.restore();
}

/**
 * Последовательно применяет ops к canvas. Blur не накопительный:
 * держим отдельный blurSource (база + draw-операции, без blur) и один
 * кешированный blurredSnapshot; draw после blur инвалидирует кеш, поэтому
 * blur после рисования размывает актуальный снимок, а повторные blur-мазки
 * лишь повторно проявляют те же пиксели.
 */
function applyOpsToCanvas(
  out: HTMLCanvasElement,
  ops: EditOp[],
): HTMLCanvasElement {
  let blurSource: HTMLCanvasElement | null = null;
  let blurredCache: HTMLCanvasElement | null = null;
  const outCtx = ctx2d(out);

  for (const op of ops) {
    if (!hasOpGeometry(op)) continue;
    if (op.kind === "draw") {
      drawDrawOp(outCtx, op, out.width, out.height);
      if (blurSource) {
        drawDrawOp(ctx2d(blurSource), op, blurSource.width, blurSource.height);
      }
      blurredCache = null;
    } else if (op.kind === "text") {
      drawTextOp(outCtx, op, out.width, out.height);
      if (blurSource) {
        drawTextOp(ctx2d(blurSource), op, blurSource.width, blurSource.height);
      }
      blurredCache = null;
    } else if (op.kind === "blur") {
      if (!blurSource) {
        blurSource = makeCanvas(out.width, out.height);
        ctx2d(blurSource).drawImage(out, 0, 0);
      }
      if (!blurredCache) blurredCache = buildBlurCanvas(blurSource);
      applyBlurOp(out, op, blurredCache);
    }
  }

  return blurSource ?? out;
}

/** Копия base с последовательно применёнными ops (draw/blur) в порядке добавления. */
export function renderOpsOnCanvas(base: HTMLCanvasElement, ops: EditOp[]): HTMLCanvasElement {
  const hasOps = Array.isArray(ops) && ops.some(hasOpGeometry);
  if (!hasOps) return base;
  const out = makeCanvas(base.width, base.height);
  ctx2d(out).drawImage(base, 0, 0);
  applyOpsToCanvas(out, ops);
  return out;
}

/**
 * Единое ядро превью: изображение после поворота → ops в порядке добавления.
 * Возвращает также blurSource (текущее состояние без blur-эффекта) — из него
 * live-кисть берёт тот же blurredSnapshot, что и финальный экспорт.
 * Кроп в превью накладывается отдельным оверлеем, а в экспорте применяется
 * ПОСЛЕ ops — поэтому координаты 0..1 совпадают.
 */
export function renderEditState(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  state: Pick<EditState, "rotation" | "ops">,
  outW: number,
  outH: number,
): { canvas: HTMLCanvasElement; blurSource: HTMLCanvasElement } {
  const rotation = normalizeRotation(state.rotation);
  const out = makeCanvas(outW, outH);
  const ctx = ctx2d(out);
  if (rotation === 0) {
    ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, out.width, out.height);
  } else {
    ctx.save();
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.drawImage(source, -srcW / 2, -srcH / 2, srcW, srcH);
    ctx.restore();
  }
  const blurSource = applyOpsToCanvas(out, state.ops);
  return { canvas: out, blurSource };
}

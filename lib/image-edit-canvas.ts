"use client";

import {
  applyRotation,
  computeOutputSize,
  cropToPixels,
  EXPORT_ENCODE_QUALITY,
  exportFileName,
  fitWithin,
  hasEdits,
  MAX_EXPORT_BYTES,
  MAX_INPUT_PIXELS,
  MAX_INPUT_SIDE,
  MAX_ORIGINAL_SIDE,
  nextDowngradeStep,
  normalizeCrop,
  normalizeRotation,
  type EditState,
  type EditedMediaItem,
  type ImageQuality,
} from "./image-edit";

export interface RenderImageOptions {
  draftId?: string;
  fileName?: string;
  compression?: boolean;
  quality?: ImageQuality;
  mime?: string;
}

type DecodedSource = {
  drawable: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
  warning?: string;
};

let webpSupport: boolean | null = null;

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), type, quality);
    } catch {
      resolve(null);
    }
  });
}

async function supportsWebp(): Promise<boolean> {
  if (webpSupport !== null) return webpSupport;
  try {
    const c = document.createElement("canvas");
    c.width = 2;
    c.height = 2;
    const b = await canvasToBlob(c, "image/webp", 0.8);
    webpSupport = Boolean(b && b.type === "image/webp");
  } catch {
    webpSupport = false;
  }
  return webpSupport;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

function ctx2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas недоступен");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

async function decodeImage(file: Blob): Promise<DecodedSource> {
  // 1) createImageBitmap с учётом EXIF orientation.
  try {
    if (typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions);
      let drawable: CanvasImageSource = bmp;
      let width = bmp.width;
      let height = bmp.height;
      let toClose: ImageBitmap | null = bmp;
      let warning: string | undefined;
      const longest = Math.max(width, height);
      if (longest > MAX_INPUT_SIDE || width * height > MAX_INPUT_PIXELS) {
        // Предскейл до входа в лимиты (iOS WKWebView).
        let scale = Math.min(MAX_INPUT_SIDE / longest, Math.sqrt(MAX_INPUT_PIXELS / (width * height)));
        scale = Math.min(scale, 1);
        const rw = Math.max(1, Math.round(width * scale));
        const rh = Math.max(1, Math.round(height * scale));
        try {
          const resized = await createImageBitmap(bmp, {
            resizeWidth: rw,
            resizeHeight: rh,
            resizeQuality: "high",
          });
          bmp.close?.();
          drawable = resized;
          width = resized.width;
          height = resized.height;
          toClose = resized;
          warning = "Фото уменьшено для редактирования";
        } catch {
          /* оставим исходный bitmap */
        }
      }
      return {
        drawable,
        width,
        height,
        warning,
        close: () => {
          try {
            toClose?.close?.();
          } catch {
            /* ignore */
          }
        },
      };
    }
  } catch {
    /* fallback ниже */
  }

  // 2) Fallback: HTMLImageElement + objectURL.
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    if (typeof img.decode === "function") {
      await img.decode();
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("decode failed"));
      });
    }
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error("decode failed");
    return {
      drawable: img,
      width,
      height,
      close: () => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      },
    };
  } catch (e) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

function drawRotated(src: CanvasImageSource, w: number, h: number, deg: 0 | 90 | 180 | 270): HTMLCanvasElement {
  const out = applyRotation(w, h, deg);
  const canvas = makeCanvas(out.w, out.h);
  const ctx = ctx2d(canvas);
  if (deg === 0) {
    ctx.drawImage(src, 0, 0, out.w, out.h);
    return canvas;
  }
  ctx.translate(out.w / 2, out.h / 2);
  ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(src, -w / 2, -h / 2, w, h);
  return canvas;
}

function applyCropAndOps(
  base: HTMLCanvasElement,
  state: EditState,
): { canvas: HTMLCanvasElement; width: number; height: number } {
  let canvas = base;
  let width = base.width;
  let height = base.height;

  if (state.crop) {
    const n = normalizeCrop(state.crop);
    const px = cropToPixels(n, width, height, 32);
    const cropped = makeCanvas(px.w, px.h);
    ctx2d(cropped).drawImage(canvas, px.x, px.y, px.w, px.h, 0, 0, px.w, px.h);
    canvas = cropped;
    width = px.w;
    height = px.h;
  }

  if (state.ops.length > 0) {
    const snapshot = makeCanvas(width, height);
    ctx2d(snapshot).drawImage(canvas, 0, 0);
    const out = makeCanvas(width, height);
    const ctx = ctx2d(out);
    ctx.drawImage(canvas, 0, 0);

    for (const op of state.ops) {
      if (!op.points || op.points.length === 0) continue;
      if (op.kind === "draw") {
        ctx.save();
        ctx.globalCompositeOperation = "source-over";
        ctx.strokeStyle = op.color || "#ff3b30";
        ctx.fillStyle = op.color || "#ff3b30";
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(1, op.widthNorm * width);
        const pts = op.points.map((p) => ({ x: p.x * width, y: p.y * height }));
        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0].x, pts[0].y, ctx.lineWidth / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length - 1; i++) {
            const mx = (pts[i].x + pts[i + 1].x) / 2;
            const my = (pts[i].y + pts[i + 1].y) / 2;
            ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
          }
          const last = pts[pts.length - 1];
          ctx.lineTo(last.x, last.y);
          ctx.stroke();
        }
        ctx.restore();
      } else if (op.kind === "blur") {
        const radius = Math.max(1, op.radiusNorm * width);
        const filterPx = Math.max(2, radius * 0.45);
        for (const p of op.points) {
          const cx = p.x * width;
          const cy = p.y * height;
          ctx.save();
          ctx.beginPath();
          ctx.arc(cx, cy, radius, 0, Math.PI * 2);
          ctx.clip();
          ctx.filter = `blur(${filterPx}px)`;
          // Рисуем из неизменённого снимка — без «каши» от повторного блюра.
          ctx.drawImage(
            snapshot,
            Math.max(0, cx - radius - filterPx * 2),
            Math.max(0, cy - radius - filterPx * 2),
            Math.min(width, radius * 2 + filterPx * 4),
            Math.min(height, radius * 2 + filterPx * 4),
            Math.max(0, cx - radius - filterPx * 2),
            Math.max(0, cy - radius - filterPx * 2),
            Math.min(width, radius * 2 + filterPx * 4),
            Math.min(height, radius * 2 + filterPx * 4),
          );
          ctx.restore();
        }
      }
    }
    canvas = out;
  }

  return { canvas, width, height };
}

function resizeCanvas(src: HTMLCanvasElement, outW: number, outH: number): HTMLCanvasElement {
  let w = src.width;
  let h = src.height;
  let cur = src;
  // Ступенчатое уменьшение вдвое для уменьшения алиасинга.
  while (w / 2 >= outW && h / 2 >= outH && (w > outW || h > outH)) {
    const nw = Math.max(outW, Math.round(w / 2));
    const nh = Math.max(outH, Math.round(h / 2));
    if (nw === w && nh === h) break;
    const step = makeCanvas(nw, nh);
    ctx2d(step).drawImage(cur, 0, 0, w, h, 0, 0, nw, nh);
    cur = step;
    w = nw;
    h = nh;
  }
  if (w === outW && h === outH) return cur;
  const out = makeCanvas(outW, outH);
  ctx2d(out).drawImage(cur, 0, 0, w, h, 0, 0, outW, outH);
  return out;
}

async function verifyDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  try {
    if (typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(blob);
      const res = { width: bmp.width, height: bmp.height };
      bmp.close?.();
      return res;
    }
  } catch {
    /* fallback */
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("verify failed"));
    });
    return { width: img.naturalWidth, height: img.naturalHeight };
  } finally {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Полный canvas-пайплайн: decode → rotate → crop → draw/blur → resize →
 * encode → verify. Возвращает EditedMediaItem с ТОЧНЫМИ финальными пикселями.
 */
export async function renderEditedImage(
  file: File,
  state: EditState,
  opts: RenderImageOptions = {},
): Promise<EditedMediaItem> {
  const compression = opts.compression !== false;
  const quality: ImageQuality = compression ? (opts.quality ?? "hd") : "original";
  const fileName = opts.fileName || file.name || "image";
  const draftId = opts.draftId || `draft-${Date.now()}`;
  const edits = hasEdits(state);
  const isGif = file.type === "image/gif";
  const warnings: string[] = [];

  const decoded = await decodeImage(file);
  if (decoded.warning) warnings.push(decoded.warning);
  const originalWidth = decoded.width;
  const originalHeight = decoded.height;

  try {
    // GIF без правок — оригинал байт-в-байт (анимация сохраняется).
    if (isGif && !edits && !compression) {
      return {
        draftId,
        blob: file,
        file_name: fileName,
        mime: file.type || "image/gif",
        size: file.size,
        width: originalWidth,
        height: originalHeight,
        originalWidth,
        originalHeight,
        kind: "image",
        edited: false,
        quality: "original",
        compression: false,
      };
    }
    if (isGif && edits) warnings.push("Анимация GIF не сохранится");

    // Правок нет и сжатие выключено → исходные байты как есть.
    if (!edits && !compression) {
      return {
        draftId,
        blob: file,
        file_name: fileName,
        mime: file.type || "image/jpeg",
        size: file.size,
        width: originalWidth,
        height: originalHeight,
        originalWidth,
        originalHeight,
        kind: "image",
        edited: false,
        quality: "original",
        compression: false,
        warning: warnings.join("; ") || undefined,
      };
    }

    // 1) Поворот.
    const rotation = normalizeRotation(state.rotation);
    const rotated = drawRotated(decoded.drawable, decoded.width, decoded.height, rotation);
    // 2) Кроп + 3) рисование/блюр.
    const edited = applyCropAndOps(rotated, state);
    const workW = edited.width;
    const workH = edited.height;

    const webp = await supportsWebp();
    let outMime = webp ? "image/webp" : (file.type === "image/png" ? "image/png" : "image/jpeg");
    if (!webp && file.type === "image/png") outMime = "image/png";

    let attemptQuality: ImageQuality = quality;
    let encodeQuality = EXPORT_ENCODE_QUALITY[quality] ?? 0.86;
    let maxSideOverride: number | null = null;
    let blob: Blob | null = null;
    let dims = { width: workW, height: workH };

    const renderAndEncode = async (): Promise<{ blob: Blob; width: number; height: number } | null> => {
      const baseSize = { w: workW, h: workH };
      let target = computeOutputSize(baseSize, attemptQuality, compression);
      const limit = maxSideOverride ?? (attemptQuality === "original" || !compression ? MAX_ORIGINAL_SIDE : undefined);
      if (limit && Math.max(target.w, target.h) > limit) {
        target = fitWithin(target, limit);
      }
      const resized = resizeCanvas(edited.canvas, target.w, target.h);
      if (outMime === "image/jpeg") {
        // JPEG не хранит альфу — заливаем тёмной подложкой.
        const flat = makeCanvas(target.w, target.h);
        const fctx = ctx2d(flat);
        fctx.fillStyle = "#0b0b0d";
        fctx.fillRect(0, 0, target.w, target.h);
        fctx.drawImage(resized, 0, 0);
        const b = await canvasToBlob(flat, outMime, encodeQuality);
        return b ? { blob: b, width: target.w, height: target.h } : null;
      }
      const b = await canvasToBlob(resized, outMime, encodeQuality);
      return b ? { blob: b, width: target.w, height: target.h } : null;
    };

    let encoded = await renderAndEncode();
    if (!encoded) {
      // canvas.toBlob вернул null — уменьшаем разрешение и повторяем один раз.
      maxSideOverride = Math.min(MAX_ORIGINAL_SIDE, 2048);
      if (outMime === "image/webp") {
        outMime = "image/jpeg";
      }
      encoded = await renderAndEncode();
    }
    if (!encoded) throw new Error("Не удалось закодировать изображение");
    blob = encoded.blob;
    dims = { width: encoded.width, height: encoded.height };

    // Контроль размера: до 4 шагов даунгрейда.
    for (let attempt = 0; blob.size > MAX_EXPORT_BYTES; attempt++) {
      const step = nextDowngradeStep(blob.size, attempt);
      if (!step) break;
      if (step.kind === "quality") {
        attemptQuality = step.quality;
        encodeQuality = EXPORT_ENCODE_QUALITY.sd;
      } else if (step.kind === "encode-quality") {
        encodeQuality = step.encodeQuality;
      } else if (step.kind === "max-side") {
        maxSideOverride = step.maxSide;
      }
      const retry = await renderAndEncode();
      if (!retry) break;
      blob = retry.blob;
      dims = { width: retry.width, height: retry.height };
    }
    if (!blob || blob.size > MAX_EXPORT_BYTES) {
      throw new Error("Файл слишком большой");
    }

    // Verify: реальные размеры декодированного результата.
    let verified = { width: dims.width, height: dims.height };
    try {
      verified = await verifyDimensions(blob);
    } catch {
      /* оставляем расчётные */
    }

    const finalMime = blob.type || outMime;
    return {
      draftId,
      blob,
      file_name: exportFileName(fileName, finalMime),
      mime: finalMime,
      size: blob.size,
      width: verified.width,
      height: verified.height,
      originalWidth,
      originalHeight,
      kind: "image",
      edited: edits || compression || finalMime !== file.type,
      quality: attemptQuality,
      compression,
      warning: warnings.join("; ") || undefined,
    };
  } finally {
    decoded.close();
  }
}

/** Измерить видео (для FileMeta width/height/durationMs) через <video>. */
export async function measureVideoFile(file: File): Promise<{
  width: number;
  height: number;
  durationMs: number;
}> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("Не удалось прочитать видео"));
    });
    return {
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0,
    };
  } finally {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
}

/** Можно ли редактировать изображение (пробное декодирование). */
export async function canDecodeImage(file: File): Promise<boolean> {
  try {
    const d = await decodeImage(file);
    d.close();
    return true;
  } catch {
    return false;
  }
}

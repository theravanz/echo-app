import test from "node:test";
import assert from "node:assert/strict";
import {
  appendEditOp,
  appendStrokePoint,
  applyRotation,
  blurStackRadius,
  blurTargetLongSide,
  blurTargetSize,
  clientToNormalized,
  computeOutputSize,
  computeStageRect,
  createEmptyEditState,
  cropToPixels,
  exportFileName,
  fitWithin,
  formatDurationMs,
  getBlurStrokes,
  isBlurStrokeCovered,
  makeEditOpId,
  nextDowngradeStep,
  normalizeCrop,
  previewSize,
  shouldKeepStrokePoint,
  MAX_EXPORT_BYTES,
  MAX_ORIGINAL_SIDE,
  MIN_STROKE_POINT_DISTANCE,
} from "../lib/image-edit.ts";
import { stackBlurRGBA } from "../lib/stack-blur.ts";

test("SD: 4000×3000 → 1600×1200", () => {
  assert.deepEqual(computeOutputSize({ w: 4000, h: 3000 }, "sd", true), { w: 1600, h: 1200 });
});

test("HD: 4000×3000 → 2560×1920", () => {
  assert.deepEqual(computeOutputSize({ w: 4000, h: 3000 }, "hd", true), { w: 2560, h: 1920 });
});

test("HD не апскейлит 1200×900", () => {
  assert.deepEqual(computeOutputSize({ w: 1200, h: 900 }, "hd", true), { w: 1200, h: 900 });
});

test("SD 9:19 1080×2280 → 758×1600", () => {
  assert.deepEqual(computeOutputSize({ w: 1080, h: 2280 }, "sd", true), { w: 758, h: 1600 });
});

test("1:1 SD/HD", () => {
  assert.deepEqual(computeOutputSize({ w: 3000, h: 3000 }, "sd", true), { w: 1600, h: 1600 });
  assert.deepEqual(computeOutputSize({ w: 3000, h: 3000 }, "hd", true), { w: 2560, h: 2560 });
});

test("original и compression=false — без ресайза, потолок 4096", () => {
  assert.deepEqual(computeOutputSize({ w: 2000, h: 1000 }, "original", true), { w: 2000, h: 1000 });
  assert.deepEqual(computeOutputSize({ w: 2000, h: 1000 }, "hd", false), { w: 2000, h: 1000 });
  assert.deepEqual(computeOutputSize({ w: 8000, h: 4000 }, "original", true), {
    w: MAX_ORIGINAL_SIDE,
    h: 2048,
  });
});

test("fitWithin сохраняет пропорции и не апскейлит", () => {
  assert.deepEqual(fitWithin({ w: 4000, h: 3000 }, 1600), { w: 1600, h: 1200 });
  assert.deepEqual(fitWithin({ w: 800, h: 600 }, 1600), { w: 800, h: 600 });
});

test("applyRotation 90/270 меняет стороны", () => {
  assert.deepEqual(applyRotation(400, 300, 90), { w: 300, h: 400 });
  assert.deepEqual(applyRotation(400, 300, 270), { w: 300, h: 400 });
  assert.deepEqual(applyRotation(400, 300, 180), { w: 400, h: 300 });
  assert.deepEqual(applyRotation(400, 300, 0), { w: 400, h: 300 });
  assert.deepEqual(applyRotation(400, 300, -90), { w: 300, h: 400 });
});

test("normalizeCrop зажимает в 0..1 и гарантирует minSide", () => {
  assert.deepEqual(normalizeCrop({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 }), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  assert.deepEqual(normalizeCrop({ x: -1, y: -1, w: 0.25, h: 0.5 }), { x: 0, y: 0, w: 0.25, h: 0.5 });
  const min = normalizeCrop({ x: 0.5, y: 0.5, w: 0.01, h: 0.01 }, 0.1);
  assert.deepEqual(min, { x: 0.5, y: 0.5, w: 0.1, h: 0.1 });
  assert.deepEqual(normalizeCrop(null), { x: 0, y: 0, w: 1, h: 1 });
});

test("cropToPixels округляет и учитывает минимальную сторону 32px", () => {
  assert.deepEqual(cropToPixels({ x: 0.25, y: 0.5, w: 0.5, h: 0.5 }, 400, 300), {
    x: 100, y: 150, w: 200, h: 150,
  });
  const tiny = cropToPixels({ x: 0.5, y: 0.5, w: 0.01, h: 0.01 }, 400, 300);
  assert.equal(tiny.w, 32);
  assert.equal(tiny.h, 32);
  assert.ok(tiny.x + tiny.w <= 400);
  assert.ok(tiny.y + tiny.h <= 300);
});

test("formatDurationMs", () => {
  assert.equal(formatDurationMs(0), "0:00");
  assert.equal(formatDurationMs(65_000), "1:05");
  assert.equal(formatDurationMs(3_600_000 + 62_000), "1:01:02");
  assert.equal(formatDurationMs(9_999), "0:09");
});

test("nextDowngradeStep: шаги даунгрейда по размеру", () => {
  assert.equal(nextDowngradeStep(MAX_EXPORT_BYTES), null);
  const steps = [];
  for (let i = 0; i < 10; i++) {
    const s = nextDowngradeStep(MAX_EXPORT_BYTES + 1, i);
    if (!s) break;
    steps.push(s);
  }
  assert.equal(steps.length, 5);
  assert.deepEqual(steps[0], { kind: "quality", quality: "sd" });
  assert.deepEqual(steps[1], { kind: "encode-quality", encodeQuality: 0.8 });
  assert.deepEqual(steps[4], { kind: "max-side", maxSide: 1280 });
});

test("exportFileName меняет расширение", () => {
  assert.equal(exportFileName("IMG_123.png", "image/webp"), "IMG_123.webp");
  assert.equal(exportFileName("photo", "image/jpeg"), "photo.jpg");
});

test("EditState v2: пустое состояние и уникальные id операций", () => {
  assert.deepEqual(createEmptyEditState(), { version: 2, crop: null, rotation: 0, ops: [] });
  const a = makeEditOpId();
  const b = makeEditOpId();
  assert.ok(a && b && a !== b);
});

test("computeStageRect: повёрнутое изображение вписано и отцентрировано", () => {
  assert.deepEqual(computeStageRect({ w: 800, h: 800 }, { w: 400, h: 300 }, 0), {
    x: 0, y: 100, w: 800, h: 600,
  });
  assert.deepEqual(computeStageRect({ w: 800, h: 800 }, { w: 400, h: 300 }, 90), {
    x: 100, y: 0, w: 600, h: 800,
  });
  assert.deepEqual(computeStageRect({ w: 800, h: 800 }, { w: 400, h: 300 }, 270), {
    x: 100, y: 0, w: 600, h: 800,
  });
  assert.deepEqual(computeStageRect({ w: 800, h: 800 }, { w: 400, h: 300 }, 180), {
    x: 0, y: 100, w: 800, h: 600,
  });
  assert.deepEqual(computeStageRect({ w: 0, h: 500 }, { w: 400, h: 300 }, 0), {
    x: 0, y: 0, w: 0, h: 0,
  });
});

test("computeStageRect ограничивает апскейл и центрирует маленькое изображение", () => {
  assert.deepEqual(computeStageRect({ w: 1000, h: 1000 }, { w: 100, h: 100 }, 0), {
    x: 300, y: 300, w: 400, h: 400,
  });
});

test("clientToNormalized переводит client → 0..1 с зажимом", () => {
  const rect = { left: 10, top: 20, width: 100, height: 50 };
  assert.deepEqual(clientToNormalized(60, 45, rect), { x: 0.5, y: 0.5 });
  assert.deepEqual(clientToNormalized(-100, 500, rect), { x: 0, y: 1 });
  assert.equal(clientToNormalized(0, 0, { left: 0, top: 0, width: 0, height: 10 }), null);
});

test("previewSize учитывает поворот и не апскейлит", () => {
  assert.deepEqual(previewSize({ w: 4000, h: 3000 }, 90, 1600), { w: 1200, h: 1600 });
  assert.deepEqual(previewSize({ w: 4000, h: 3000 }, 0, 1600), { w: 1600, h: 1200 });
  assert.deepEqual(previewSize({ w: 800, h: 600 }, 270, 1600), { w: 600, h: 800 });
});

test("порядок экспорта rotate → ops → crop: кроп задан в координатах повёрнутого изображения", () => {
  const rotated = applyRotation(400, 300, 90);
  assert.deepEqual(rotated, { w: 300, h: 400 });
  assert.deepEqual(cropToPixels({ x: 0.5, y: 0.25, w: 0.5, h: 0.5 }, rotated.w, rotated.h), {
    x: 150, y: 100, w: 150, h: 200,
  });
});

test("appendStrokePoint: порог дистанции и нормализация координат", () => {
  const pts = [];
  assert.equal(appendStrokePoint(pts, { x: 0.5, y: 0.5 }), true);
  assert.equal(appendStrokePoint(pts, { x: 0.5005, y: 0.5 }), false);
  assert.equal(appendStrokePoint(pts, { x: 0.51, y: 0.5 }), true);
  assert.equal(appendStrokePoint(pts, { x: -1, y: 2 }), true);
  assert.equal(pts.length, 3);
  assert.deepEqual(pts[2], { x: 0, y: 1 });
  assert.equal(MIN_STROKE_POINT_DISTANCE, 0.0015);
  assert.equal(shouldKeepStrokePoint({ x: 0, y: 0 }, { x: 0.001, y: 0 }), false);
  assert.equal(shouldKeepStrokePoint({ x: 0, y: 0 }, { x: 0.002, y: 0 }), true);
});

test("appendStrokePoint сохраняет длинный штрих > 2000 точек без усечения", () => {
  const pts = [];
  for (let i = 0; i < 2500; i++) {
    const p = i % 2 === 0 ? { x: 0.2, y: 0.5 } : { x: 0.8, y: 0.5 };
    assert.equal(appendStrokePoint(pts, p), true);
  }
  assert.equal(pts.length, 2500);
  assert.deepEqual(pts[0], { x: 0.2, y: 0.5 });
  assert.deepEqual(pts[2499], { x: 0.8, y: 0.5 });
});

test("blurTargetLongSide/Size: рабочая копия 280–360px (~3–4× downscale)", () => {
  assert.equal(blurTargetLongSide(4000), 360);
  assert.equal(blurTargetLongSide(1600), 360);
  assert.equal(blurTargetLongSide(1000), 333);
  assert.equal(blurTargetLongSide(720), 280);
  assert.equal(blurTargetLongSide(400), 280);
  assert.equal(blurTargetLongSide(300), 300);
  assert.equal(blurTargetLongSide(10), 10);
  assert.deepEqual(blurTargetSize({ w: 4000, h: 3000 }), { w: 360, h: 270 });
  assert.deepEqual(blurTargetSize({ w: 400, h: 300 }), { w: 280, h: 210 });
  assert.deepEqual(blurTargetSize({ w: 300, h: 200 }), { w: 300, h: 200 });
});

test("blurStackRadius: 18..24 пропорционально рабочему размеру", () => {
  assert.equal(blurStackRadius(280), 18);
  assert.equal(blurStackRadius(300), 20);
  assert.equal(blurStackRadius(320), 21);
  assert.equal(blurStackRadius(360), 24);
  assert.equal(blurStackRadius(100), 18);
});

test("stackBlurRGBA: однородный цвет и альфа-канал сохраняются", () => {
  const w = 16;
  const h = 12;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = 100;
    data[i * 4 + 1] = 150;
    data[i * 4 + 2] = 200;
    data[i * 4 + 3] = 180;
  }
  stackBlurRGBA(data, w, h, 5);
  for (let i = 0; i < w * h; i++) {
    assert.equal(data[i * 4], 100);
    assert.equal(data[i * 4 + 1], 150);
    assert.equal(data[i * 4 + 2], 200);
    assert.equal(data[i * 4 + 3], 180);
  }
});

test("stackBlurRGBA: сглаживает резкую границу без изменения краёв", () => {
  const w = 64;
  const h = 8;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = x < 32 ? 0 : 255;
      const i = (y * w + x) * 4;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  stackBlurRGBA(data, w, h, 6);
  assert.equal(data[0], 0);
  assert.equal(data[(w - 1) * 4], 255);
  assert.equal(data[3], 255);
  const boundary = data[31 * 4];
  assert.ok(boundary > 0 && boundary < 255);
  for (let x = 25; x < 38; x++) {
    assert.ok(data[x * 4] <= data[(x + 1) * 4], `monotonic at ${x}`);
  }
  // Вертикальная однородность сохраняется.
  assert.equal(data[(0 * w + 31) * 4], data[((h - 1) * w + 31) * 4]);
});

test("appendEditOp объединяет подряд blur-штрихи в одну операцию с подштрихами", () => {
  const b1 = { id: "b1", kind: "blur", points: [{ x: 0.2, y: 0.2 }, { x: 0.3, y: 0.2 }], radiusNorm: 0.05 };
  const b2 = { id: "b2", kind: "blur", points: [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.5 }], radiusNorm: 0.05 };
  let ops = appendEditOp([], b1);
  ops = appendEditOp(ops, b2);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, "blur");
  assert.deepEqual(getBlurStrokes(ops[0]), [b1.points, b2.points]);

  const bigger = { id: "b3", kind: "blur", points: [{ x: 0.1, y: 0.1 }], radiusNorm: 0.08 };
  ops = appendEditOp(ops, bigger);
  assert.equal(ops.length, 2);

  const draw = { id: "d1", kind: "draw", points: [{ x: 0.1, y: 0.1 }], color: "#fff", widthNorm: 0.02 };
  const afterDraw = { id: "b4", kind: "blur", points: [{ x: 0.7, y: 0.7 }], radiusNorm: 0.08 };
  ops = appendEditOp(ops, draw);
  ops = appendEditOp(ops, afterDraw);
  assert.equal(ops.length, 4);
});

test("isBlurStrokeCovered: skip только полностью покрытых blur-точек без draw между ними", () => {
  const existing = {
    id: "b1",
    kind: "blur",
    points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }],
    radiusNorm: 0.05,
  };
  assert.equal(isBlurStrokeCovered([existing], [{ x: 0.4, y: 0.2 }, { x: 0.6, y: 0.2 }], 0.02), true);
  assert.equal(isBlurStrokeCovered([existing], [{ x: 0.5, y: 0.2 }], 0.05), true);
  assert.equal(isBlurStrokeCovered([existing], [{ x: 0.5, y: 0.3 }], 0.02), false);
  assert.equal(isBlurStrokeCovered([existing], [{ x: 0.5, y: 0.21 }], 0.05), false);

  // Учёт aspect: 0.01 по y при aspect=2 — это 0.02 в единицах ширины.
  assert.equal(isBlurStrokeCovered([existing], [{ x: 0.4, y: 0.21 }], 0.03, 2), true);

  const draw = { id: "d1", kind: "draw", points: [{ x: 0.1, y: 0.1 }], color: "#fff", widthNorm: 0.02 };
  assert.equal(isBlurStrokeCovered([existing, draw], [{ x: 0.4, y: 0.2 }], 0.02), false);
});

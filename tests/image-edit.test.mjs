import test from "node:test";
import assert from "node:assert/strict";
import {
  appendEditOp,
  appendStrokePoint,
  applyRotation,
  blurStackRadius,
  blurTargetLongSide,
  blurTargetSize,
  canAddTextOp,
  clampTextValue,
  clientToNormalized,
  computeOutputSize,
  computeStageRect,
  computeTextLayout,
  countTextOps,
  createEmptyEditState,
  createTextEditOp,
  cropToPixels,
  exportFileName,
  fitWithin,
  formatDurationMs,
  getBlurStrokes,
  isBlurStrokeCovered,
  makeEditOpId,
  nextDowngradeStep,
  normalizeCrop,
  normalizeTextBackground,
  normalizeTextFontSize,
  previewSize,
  removeEditOp,
  shouldKeepStrokePoint,
  TEXT_DEFAULT_FONT_SIZE_NORM,
  TEXT_DEFAULT_TEXT,
  TEXT_MAX_FONT_SIZE_NORM,
  TEXT_MAX_LENGTH,
  TEXT_MAX_OPS,
  TEXT_MIN_FONT_SIZE_NORM,
  TEXT_PADDING_X,
  TEXT_PADDING_Y,
  updateTextOp,
  wrapTextLines,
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

test("clampTextValue: лимит 300 символов и безопасность суррогатных пар", () => {
  assert.equal(clampTextValue("a".repeat(350)).length, TEXT_MAX_LENGTH);
  assert.equal(clampTextValue(123), "");
  assert.equal(clampTextValue(null), "");
  const emoji = "😀".repeat(TEXT_MAX_LENGTH + 10);
  const clamped = clampTextValue(emoji);
  assert.equal(Array.from(clamped).length, TEXT_MAX_LENGTH);
  assert.equal(clamped.length, TEXT_MAX_LENGTH * 2);
});

test("normalizeTextFontSize/Background: зажим размера и валидация подложки", () => {
  assert.equal(normalizeTextFontSize(0.0001), TEXT_MIN_FONT_SIZE_NORM);
  assert.equal(normalizeTextFontSize(99), TEXT_MAX_FONT_SIZE_NORM);
  assert.equal(normalizeTextFontSize(NaN), TEXT_DEFAULT_FONT_SIZE_NORM);
  assert.equal(normalizeTextFontSize(undefined), TEXT_DEFAULT_FONT_SIZE_NORM);
  assert.equal(normalizeTextBackground("soft"), "soft");
  assert.equal(normalizeTextBackground("solid"), "solid");
  assert.equal(normalizeTextBackground("none"), "none");
  assert.equal(normalizeTextBackground("bogus"), "none");
});

test("createTextEditOp: дефолты, зажим координат/размера и лимит текста", () => {
  const op = createTextEditOp({
    id: "t1",
    x: 2,
    y: -1,
    color: "#ffcc00",
    background: "soft",
    opacity: 2,
    fontSizeNorm: 0.4,
  });
  assert.equal(op.kind, "text");
  assert.equal(op.id, "t1");
  assert.equal(op.text, TEXT_DEFAULT_TEXT);
  assert.equal(op.x, 1);
  assert.equal(op.y, 0);
  assert.equal(op.color, "#ffcc00");
  assert.equal(op.background, "soft");
  assert.equal(op.opacity, 1);
  assert.equal(op.fontSizeNorm, 0.4);

  const clamped = createTextEditOp({
    id: "t2",
    x: 0.5,
    y: 0.5,
    color: "#fff",
    text: "a".repeat(TEXT_MAX_LENGTH + 50),
    fontSizeNorm: 0.0001,
    background: "none",
  });
  assert.equal(clamped.text.length, TEXT_MAX_LENGTH);
  assert.equal(clamped.fontSizeNorm, TEXT_MIN_FONT_SIZE_NORM);
  assert.equal(clamped.background, "none");
  assert.equal(clamped.opacity, undefined);
});

test("updateTextOp: патч только целевой операции, без мутаций и лишних обновлений", () => {
  const base = [
    createTextEditOp({ id: "t1", x: 0.5, y: 0.5, color: "#ffffff", background: "none" }),
    createTextEditOp({ id: "t2", x: 0.2, y: 0.2, color: "#ffffff", background: "none" }),
  ];
  assert.equal(updateTextOp(base, "missing", { text: "x" }), base);
  assert.equal(updateTextOp(base, "t1", { x: 0.5 }), base);

  const updated = updateTextOp(base, "t1", {
    text: "Привет",
    x: 2,
    y: -1,
    color: "#ff0000",
    opacity: 0.4,
    background: "solid",
    fontSizeNorm: 0.2,
  });
  assert.notEqual(updated, base);
  assert.equal(base[0].text, TEXT_DEFAULT_TEXT);
  assert.equal(updated[0].text, "Привет");
  assert.equal(updated[0].x, 1);
  assert.equal(updated[0].y, 0);
  assert.equal(updated[0].color, "#ff0000");
  assert.equal(updated[0].opacity, 0.4);
  assert.equal(updated[0].background, "solid");
  assert.equal(updated[0].fontSizeNorm, 0.2);
  assert.equal(updated[1], base[1]);

  const clamped = updateTextOp(base, "t1", { text: "a".repeat(400), fontSizeNorm: 99 });
  assert.equal(clamped[0].text.length, TEXT_MAX_LENGTH);
  assert.equal(clamped[0].fontSizeNorm, TEXT_MAX_FONT_SIZE_NORM);
});

test("removeEditOp/countTextOps/canAddTextOp: удаление и общий предохранитель", () => {
  const base = [
    createTextEditOp({ id: "t1", x: 0.5, y: 0.5, color: "#fff" }),
    createTextEditOp({ id: "t2", x: 0.2, y: 0.2, color: "#fff" }),
    { id: "d1", kind: "draw", points: [{ x: 0, y: 0 }], color: "#fff", widthNorm: 0.01 },
  ];
  assert.equal(removeEditOp(base, "missing"), base);
  assert.deepEqual(removeEditOp(base, "t1").map((o) => o.id), ["t2", "d1"]);
  assert.equal(countTextOps(base), 2);
  assert.equal(canAddTextOp(base), true);

  const many = Array.from({ length: TEXT_MAX_OPS }, (_, i) =>
    createTextEditOp({ id: `t${i}`, x: 0.5, y: 0.5, color: "#fff" }),
  );
  assert.equal(countTextOps(many), TEXT_MAX_OPS);
  assert.equal(canAddTextOp(many), false);
  assert.equal(canAddTextOp(many.slice(0, TEXT_MAX_OPS - 1)), true);
});

test("wrapTextLines: явные \\n, перенос по словам и разбиение длинного слова", () => {
  const mono = (s) => s.length * 10;
  const wrapped = wrapTextLines("один два три", 50, mono);
  assert.deepEqual(wrapped.map((l) => l.text), ["один", "два", "три"]);
  assert.deepEqual(wrapped.map((l) => l.width), [40, 30, 30]);

  const explicit = wrapTextLines("ab\n\ncd", 1000, mono);
  assert.deepEqual(explicit.map((l) => l.text), ["ab", "", "cd"]);

  const broken = wrapTextLines("abcdefgh", 30, mono);
  assert.deepEqual(broken.map((l) => l.text), ["abc", "def", "gh"]);
  assert.deepEqual(broken.map((l) => l.width), [30, 30, 20]);

  const safe = wrapTextLines("abc", 10, () => {
    throw new Error("measure failed");
  });
  assert.deepEqual(safe.map((l) => l.text), ["abc"]);
  assert.equal(safe[0].width, 0);
});

test("computeTextLayout: центр, пропорции padding/радиуса и перенос по maxWidthNorm", () => {
  const mono = (s) => s.length * 10;
  const layout = computeTextLayout(
    {
      text: "Привет",
      x: 0.5,
      y: 0.5,
      fontSizeNorm: 0.1,
      background: "soft",
      maxWidthNorm: 0.86,
    },
    1000,
    500,
    mono,
  );
  assert.equal(layout.fontSizePx, 100);
  assert.equal(layout.lineHeightPx, 120);
  assert.equal(layout.padXPx, 100 * TEXT_PADDING_X);
  assert.equal(layout.padYPx, 100 * TEXT_PADDING_Y);
  assert.equal(layout.radiusPx, 30);
  assert.equal(layout.centerX, 500);
  assert.equal(layout.centerY, 250);
  assert.deepEqual(layout.textBox, { x: 470, y: 190, w: 60, h: 120 });
  assert.deepEqual(layout.box, {
    x: 470 - 35,
    y: 190 - 22,
    w: 60 + 70,
    h: 120 + 44,
  });
  assert.deepEqual(layout.inputBox, {
    x: 500 - 100 - 35,
    y: 190 - 22,
    w: 200 + 70,
    h: 120 + 44,
  });

  const solid = computeTextLayout(
    { text: "A", x: 0.5, y: 0.5, fontSizeNorm: 0.1, background: "solid" },
    1000,
    500,
    mono,
  );
  assert.equal(solid.radiusPx, 22);

  const doubled = computeTextLayout(
    { text: "A", x: 0.5, y: 0.5, fontSizeNorm: 0.2, background: "none" },
    1000,
    500,
    mono,
  );
  assert.equal(doubled.padXPx, layout.padXPx * 2);
  assert.equal(doubled.padYPx, layout.padYPx * 2);
  assert.equal(doubled.lineHeightPx, layout.lineHeightPx * 2);

  const wrapped = computeTextLayout(
    { text: "один два три", x: 0.5, y: 0.5, fontSizeNorm: 0.1, maxWidthNorm: 0.1 },
    1000,
    500,
    mono,
  );
  assert.equal(wrapped.maxWidthPx, 100);
  assert.deepEqual(wrapped.lines.map((l) => l.text), ["один два", "три"]);

  const empty = computeTextLayout(
    { text: "", x: 0.5, y: 0.5, fontSizeNorm: 0.1, background: "none" },
    1000,
    500,
    mono,
  );
  assert.equal(empty.textWidth, 0);
  assert.equal(empty.box.w, 70);
  assert.equal(empty.inputBox.w, 270);
  assert.equal(empty.textHeight, 120);
});

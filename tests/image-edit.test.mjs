import test from "node:test";
import assert from "node:assert/strict";
import {
  applyRotation,
  computeOutputSize,
  cropToPixels,
  exportFileName,
  fitWithin,
  formatDurationMs,
  nextDowngradeStep,
  normalizeCrop,
  MAX_EXPORT_BYTES,
  MAX_ORIGINAL_SIDE,
} from "../lib/image-edit.ts";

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

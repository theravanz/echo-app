import test from "node:test";
import assert from "node:assert/strict";
import { computeMediaGeometry } from "../lib/media-geometry.ts";

const B = { maxW: 420, maxH: 480 };
const near = (a, b, eps = 0.6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test("16:9 fit 420×236", () => {
  const g = computeMediaGeometry({ w: 1920, h: 1080 }, B);
  assert.equal(g.mode, "fit");
  near(g.boxW, 420);
  near(g.boxH, 236.25);
  assert.equal(g.objectFit, "contain");
  assert.equal(g.objectPosition, "50% 50%");
});

test("4:3 fit 420×315", () => {
  const g = computeMediaGeometry({ w: 1600, h: 1200 }, B);
  assert.equal(g.mode, "fit");
  near(g.boxW, 420);
  near(g.boxH, 315);
});

test("1:1 fit 420×420", () => {
  const g = computeMediaGeometry({ w: 1000, h: 1000 }, B);
  near(g.boxW, 420);
  near(g.boxH, 420);
});

test("9:19 fit 227×480 (без обрезки)", () => {
  const g = computeMediaGeometry({ w: 1080, h: 2280 }, B);
  assert.equal(g.mode, "fit");
  assert.equal(g.objectFit, "contain");
  near(g.boxW, 227.37, 1);
  near(g.boxH, 480);
});

test("2:5 на границе — fit 192×480", () => {
  const g = computeMediaGeometry({ w: 800, h: 2000 }, B);
  assert.equal(g.mode, "fit");
  near(g.boxW, 192);
  near(g.boxH, 480);
});

test("1:3 tall 420×480 cover object-top", () => {
  const g = computeMediaGeometry({ w: 1080, h: 3240 }, B);
  assert.equal(g.mode, "tall");
  assert.equal(g.boxW, 420);
  assert.equal(g.boxH, 480);
  assert.equal(g.objectFit, "cover");
  assert.equal(g.objectPosition, "50% 0%");
});

test("4:1 панорама fit 420×105", () => {
  const g = computeMediaGeometry({ w: 4000, h: 1000 }, B);
  assert.equal(g.mode, "fit");
  near(g.boxW, 420);
  near(g.boxH, 105);
});

test("300×200 не апскейлится", () => {
  const g = computeMediaGeometry({ w: 300, h: 200 }, B);
  near(g.boxW, 300);
  near(g.boxH, 200);
  assert.equal(g.upscaled, false);
});

test("80×60: floor 120 → 120×90", () => {
  const g = computeMediaGeometry({ w: 80, h: 60 }, B);
  near(g.boxW, 120);
  near(g.boxH, 90);
  assert.equal(g.upscaled, false);
});

test("1200×900 при W=420 не апскейлится", () => {
  const g = computeMediaGeometry({ w: 1200, h: 900 }, B);
  near(g.boxW, 420);
  near(g.boxH, 315);
  assert.equal(g.upscaled, false);
});

test("граница h/w = 2.5 — fit, 2.5001 — tall", () => {
  const fit = computeMediaGeometry({ w: 1000, h: 2500 }, B);
  assert.equal(fit.mode, "fit");
  assert.equal(fit.objectFit, "contain");
  const tall = computeMediaGeometry({ w: 1000, h: 2501 }, B);
  assert.equal(tall.mode, "tall");
  assert.equal(tall.objectFit, "cover");
});

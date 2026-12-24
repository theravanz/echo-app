import test from "node:test";
import assert from "node:assert/strict";
import {
  drawDrawOp,
  drawTextOp,
  opacityToGlobalAlpha,
} from "../lib/image-edit-renderer.ts";
import { hasOpGeometry, TEXT_FONT_STACK, TEXT_MAX_LENGTH } from "../lib/image-edit.ts";

function makeMockCtx() {
  let state = {
    globalAlpha: 1,
    strokeStyle: "#000000",
    fillStyle: "#000000",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
  };
  const stack = [];
  const calls = [];
  const record = (kind, extra = {}) => {
    calls.push({
      kind,
      alpha: state.globalAlpha,
      strokeStyle: state.strokeStyle,
      fillStyle: state.fillStyle,
      font: state.font,
      ...extra,
    });
  };
  const ctx = {
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(v) { state.globalAlpha = v; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(v) { state.strokeStyle = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    get font() { return state.font; },
    set font(v) { state.font = v; },
    get textAlign() { return state.textAlign; },
    set textAlign(v) { state.textAlign = v; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(v) { state.textBaseline = v; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(v) { state.lineWidth = v; },
    get lineCap() { return state.lineCap; },
    set lineCap(v) { state.lineCap = v; },
    get lineJoin() { return state.lineJoin; },
    set lineJoin(v) { state.lineJoin = v; },
    globalCompositeOperation: "source-over",
    save() { stack.push({ ...state }); },
    restore() { state = stack.pop() ?? state; },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    quadraticCurveTo() {},
    stroke() { record("stroke"); },
    fill() { record("fill"); },
    fillText(text, x, y) { record("fillText", { text, x, y }); },
    measureText(text) { return { width: text.length * 10 }; },
    _calls: calls,
  };
  return ctx;
}

test("opacityToGlobalAlpha: 0..1 и безопасный дефолт", () => {
  assert.equal(opacityToGlobalAlpha(undefined), 1);
  assert.equal(opacityToGlobalAlpha(null), 1);
  assert.equal(opacityToGlobalAlpha(NaN), 1);
  assert.equal(opacityToGlobalAlpha(0.4), 0.4);
  assert.equal(opacityToGlobalAlpha(0), 0);
  assert.equal(opacityToGlobalAlpha(-1), 0);
  assert.equal(opacityToGlobalAlpha(2), 1);
});

test("drawDrawOp: прозрачный штрих рисуется с globalAlpha = opacity", () => {
  const ctx = makeMockCtx();
  drawDrawOp(
    ctx,
    {
      id: "op-1",
      kind: "draw",
      points: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.9 }],
      color: "#ff0000",
      widthNorm: 0.02,
      opacity: 0.35,
    },
    100,
    100,
  );
  const stroke = ctx._calls.find((c) => c.kind === "stroke");
  assert.ok(stroke);
  assert.equal(stroke.alpha, 0.35);
  assert.equal(stroke.strokeStyle, "#ff0000");
  // после restore состояние контекста восстановлено
  assert.equal(ctx.globalAlpha, 1);
});

test("drawDrawOp: без opacity — полностью непрозрачный, одиночная точка через fill", () => {
  const ctx = makeMockCtx();
  drawDrawOp(
    ctx,
    {
      id: "op-2",
      kind: "draw",
      points: [{ x: 0.5, y: 0.5 }],
      color: "#00ff00",
      widthNorm: 0.05,
    },
    100,
    100,
  );
  const fill = ctx._calls.find((c) => c.kind === "fill");
  assert.ok(fill);
  assert.equal(fill.alpha, 1);
  assert.equal(fill.fillStyle, "#00ff00");
});

test("drawTextOp: прозрачный текст и подложка используют opacity", () => {
  const ctx = makeMockCtx();
  drawTextOp(
    ctx,
    {
      id: "text-1",
      kind: "text",
      text: "Привет\nМир",
      x: 0.5,
      y: 0.5,
      color: "#00ff00",
      fontSizeNorm: 0.1,
      opacity: 0.5,
      background: "soft",
    },
    200,
    200,
  );
  const textCalls = ctx._calls.filter((c) => c.kind === "fillText");
  assert.equal(textCalls.length, 2);
  for (const call of textCalls) {
    assert.equal(call.alpha, 0.5);
    assert.equal(call.fillStyle, "#00ff00");
  }
  assert.equal(textCalls[0].text, "Привет");
  assert.equal(textCalls[1].text, "Мир");
  // подложка soft: чёрный с alpha 0.55, поверх globalAlpha 0.5
  const bg = ctx._calls.find((c) => c.kind === "fill");
  assert.ok(bg);
  assert.equal(bg.alpha, 0.5);
  assert.equal(bg.fillStyle, "rgba(0, 0, 0, 0.55)");
  assert.equal(ctx.globalAlpha, 1);
});

test("drawTextOp: без подложки не рисует fill, пустой текст пропускается", () => {
  const ctx = makeMockCtx();
  drawTextOp(
    ctx,
    {
      id: "text-2",
      kind: "text",
      text: "A",
      x: 0.5,
      y: 0.5,
      color: "#ffffff",
      fontSizeNorm: 0.1,
      background: "none",
    },
    100,
    100,
  );
  assert.equal(ctx._calls.filter((c) => c.kind === "fill").length, 0);
  const text = ctx._calls.find((c) => c.kind === "fillText");
  assert.equal(text.alpha, 1);

  const emptyCtx = makeMockCtx();
  drawTextOp(
    emptyCtx,
    { id: "text-3", kind: "text", text: "  ", x: 0.5, y: 0.5, color: "#fff", fontSizeNorm: 0.1 },
    100,
    100,
  );
  assert.equal(emptyCtx._calls.length, 0);
});

test("hasOpGeometry: текст с непустой строкой учитывается, пустой — нет", () => {
  assert.equal(
    hasOpGeometry({ id: "t1", kind: "text", text: "hi", x: 0.5, y: 0.5, color: "#fff", fontSizeNorm: 0.1 }),
    true,
  );
  assert.equal(
    hasOpGeometry({ id: "t2", kind: "text", text: "   ", x: 0.5, y: 0.5, color: "#fff", fontSizeNorm: 0.1 }),
    false,
  );
  assert.equal(
    hasOpGeometry({
      id: "d1",
      kind: "draw",
      points: [{ x: 0, y: 0 }],
      color: "#fff",
      widthNorm: 0.01,
      opacity: 0.5,
    }),
    true,
  );
});

test("drawTextOp: перенос по maxWidthNorm, общий font-stack и лимит текста", () => {
  const ctx = makeMockCtx();
  drawTextOp(
    ctx,
    {
      id: "text-wrap",
      kind: "text",
      text: "один два три",
      x: 0.5,
      y: 0.5,
      color: "#ffffff",
      fontSizeNorm: 0.1,
      background: "soft",
      maxWidthNorm: 0.5,
    },
    100,
    100,
  );
  const textCalls = ctx._calls.filter((c) => c.kind === "fillText");
  assert.deepEqual(
    textCalls.map((c) => c.text),
    ["один", "два", "три"],
  );
  for (const call of textCalls) {
    assert.equal(call.x, 50);
    assert.equal(call.font, `600 10px ${TEXT_FONT_STACK}`);
  }
  // 10px шрифт, line-height 1.2 → три строки высотой 36px с центром в 50.
  assert.deepEqual(
    textCalls.map((c) => c.y),
    [38, 50, 62],
  );
  assert.equal(ctx._calls.filter((c) => c.kind === "fill").length, 1);

  const longCtx = makeMockCtx();
  drawTextOp(
    longCtx,
    {
      id: "text-long",
      kind: "text",
      text: "a".repeat(TEXT_MAX_LENGTH + 40),
      x: 0.5,
      y: 0.5,
      color: "#fff",
      fontSizeNorm: 0.1,
      background: "none",
      maxWidthNorm: 1,
    },
    1000,
    1000,
  );
  const joined = longCtx._calls
    .filter((c) => c.kind === "fillText")
    .map((c) => c.text)
    .join("");
  assert.equal(joined.length, TEXT_MAX_LENGTH);
});

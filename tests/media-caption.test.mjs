import test from "node:test";
import assert from "node:assert/strict";
import {
  clampCaptionSelection,
  insertCaptionText,
} from "../lib/media-caption.ts";
import { computeAnchoredPopover } from "../lib/anchored-popover.ts";
import { normalizeMediaPickerTabs } from "../lib/media-picker-tabs.ts";

test("clampCaptionSelection: валидный диапазон и значения по умолчанию", () => {
  assert.deepEqual(clampCaptionSelection("hello", 2, 4), { start: 2, end: 4 });
  assert.deepEqual(clampCaptionSelection("hello"), { start: 5, end: 5 });
  assert.deepEqual(clampCaptionSelection("hello", 2), { start: 2, end: 2 });
  assert.deepEqual(clampCaptionSelection("hello", -3, 99), { start: 0, end: 5 });
  assert.deepEqual(clampCaptionSelection("hello", 4, 1), { start: 4, end: 4 });
  assert.deepEqual(clampCaptionSelection("hello", Number.NaN, 2), { start: 2, end: 2 });
});

test("insertCaptionText: вставка эмодзи в позицию курсора", () => {
  const result = insertCaptionText("Hello world", { start: 5, end: 5 }, "😀", 1024);
  assert.equal(result.value, "Hello😀 world");
  assert.deepEqual(result.selection, { start: 7, end: 7 });
});

test("insertCaptionText: заменяет выделение и ставит курсор после вставки", () => {
  const result = insertCaptionText("Hello world", { start: 6, end: 11 }, "🌍", 1024);
  assert.equal(result.value, "Hello 🌍");
  assert.deepEqual(result.selection, { start: 8, end: 8 });
});

test("insertCaptionText: вставка в конец и повторные вставки", () => {
  let caption = "Photo";
  let selection = { start: 5, end: 5 };
  for (const emoji of ["🔥", "✨"]) {
    const result = insertCaptionText(caption, selection, emoji, 1024);
    caption = result.value;
    selection = result.selection;
  }
  assert.equal(caption, "Photo🔥✨");
  assert.equal(caption.length, 8);
  assert.deepEqual(selection, { start: 8, end: 8 });
});

test("insertCaptionText: соблюдает лимит длины и режет только хвост", () => {
  const result = insertCaptionText("abcdef", { start: 2, end: 2 }, "😀", 6);
  assert.equal(result.value, "ab😀cd");
  assert.equal(result.value.length, 6);
  assert.deepEqual(result.selection, { start: 4, end: 4 });
});

test("insertCaptionText: не оставляет обрезанную суррогатную пару", () => {
  const full = "a".repeat(1023);
  const atLimit = insertCaptionText(full, { start: 1023, end: 1023 }, "😀", 1024);
  assert.equal(atLimit.value, full);
  assert.equal(atLimit.value.length, 1023);
  assert.deepEqual(atLimit.selection, { start: 1023, end: 1023 });

  const trimmed = insertCaptionText("abcd", { start: 1, end: 1 }, "😀", 2);
  assert.equal(trimmed.value, "a");
  assert.deepEqual(trimmed.selection, { start: 1, end: 1 });
});

test("computeAnchoredPopover: desktop popover 340×420 над кнопкой", () => {
  const layout = computeAnchoredPopover({
    anchor: { left: 40, top: 700, bottom: 736 },
    viewport: { width: 1280, height: 800 },
    width: 340,
    height: 420,
    gap: 8,
    margin: 8,
    prefer: "above",
  });
  assert.deepEqual(layout, {
    left: 40,
    top: 272,
    width: 340,
    height: 420,
    placement: "above",
  });
});

test("computeAnchoredPopover: прижимает к правому краю и сужает на узком экране", () => {
  const rightEdge = computeAnchoredPopover({
    anchor: { left: 1200, top: 700, bottom: 736 },
    viewport: { width: 1280, height: 800 },
    width: 340,
    height: 420,
  });
  assert.equal(rightEdge.left, 932);
  assert.equal(rightEdge.width, 340);

  const narrow = computeAnchoredPopover({
    anchor: { left: 12, top: 700, bottom: 736 },
    viewport: { width: 320, height: 800 },
    width: 340,
    height: 420,
  });
  assert.equal(narrow.left, 8);
  assert.equal(narrow.width, 304);
  assert.equal(narrow.height, 420);
});

test("computeAnchoredPopover: уходит вниз, если сверху мало места", () => {
  const layout = computeAnchoredPopover({
    anchor: { left: 20, top: 100, bottom: 136 },
    viewport: { width: 600, height: 800 },
    width: 340,
    height: 420,
    prefer: "above",
  });
  assert.equal(layout.placement, "below");
  assert.equal(layout.top, 144);
  assert.equal(layout.height, 420);
});

test("computeAnchoredPopover: укорачивается по доступной высоте и не выходит за margin", () => {
  const layout = computeAnchoredPopover({
    anchor: { left: 20, top: 300, bottom: 336 },
    viewport: { width: 600, height: 400 },
    width: 340,
    height: 420,
    gap: 8,
    margin: 8,
    prefer: "above",
  });
  assert.equal(layout.placement, "above");
  assert.equal(layout.height, 284);
  assert.equal(layout.top, 8);
});

test("normalizeMediaPickerTabs: дефолт, фильтрация неизвестных и дублей", () => {
  assert.deepEqual(normalizeMediaPickerTabs(), ["emoji", "stickers", "gifs"]);
  assert.deepEqual(normalizeMediaPickerTabs([]), ["emoji", "stickers", "gifs"]);
  assert.deepEqual(normalizeMediaPickerTabs(["emoji"]), ["emoji"]);
  assert.deepEqual(normalizeMediaPickerTabs(["gifs", "emoji", "gifs"]), ["gifs", "emoji"]);
  assert.deepEqual(normalizeMediaPickerTabs(["emoji", "unknown"]), ["emoji"]);
  assert.deepEqual(normalizeMediaPickerTabs(["unknown"]), ["emoji", "stickers", "gifs"]);
});

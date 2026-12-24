import test from "node:test";
import assert from "node:assert/strict";
import {
  COLOR_GRID,
  COLOR_PRESETS,
  DEFAULT_EDITOR_COLORS,
  DEFAULT_EDITOR_OPACITIES,
  DEFAULT_RECENT_COLORS,
  EDITOR_COLORS_STORAGE_KEY,
  EDITOR_OPACITY_MIN,
  MAX_RECENT_COLORS,
  applySlotColor,
  applySlotOpacity,
  buildColorGrid,
  colorSlotForTool,
  formatRgba,
  hexToHsv,
  hexToRgb,
  hexToRgbaCss,
  hsvToHex,
  hsvToRgb,
  isPresetColor,
  isValidHexColor,
  loadEditorColors,
  normalizeHexColor,
  normalizeOpacity,
  opacityPercentToValue,
  opacityValueToPercent,
  parseEditorColors,
  parseHexColor,
  pushRecentColor,
  rgbToHex,
  rgbToHsv,
  sanitizeEditorColors,
  sanitizeEditorOpacities,
  sanitizeRecentColors,
  saveEditorColors,
  serializeEditorColors,
} from "../lib/image-edit-colors.ts";

test("normalizeHexColor: строгий ^#[0-9a-f]{6}$", () => {
  assert.equal(normalizeHexColor("#FF3B30"), "#ff3b30");
  assert.equal(normalizeHexColor(" #0a84ff "), "#0a84ff");
  assert.equal(normalizeHexColor("#abc"), null);
  assert.equal(normalizeHexColor("ff3b30"), null);
  assert.equal(normalizeHexColor("#gggggg"), null);
  assert.equal(normalizeHexColor("#ff3b30ff"), null);
  assert.equal(normalizeHexColor(null), null);
  assert.equal(normalizeHexColor(123), null);
  assert.equal(isValidHexColor("#123abc"), true);
  assert.equal(isValidHexColor("red"), false);
});

test("parseHexColor принимает #rgb/#rgba/#rrggbb/#rrggbbaa и без решётки", () => {
  assert.deepEqual(parseHexColor("#ff0000"), { r: 255, g: 0, b: 0, a: 1, hex: "#ff0000" });
  assert.deepEqual(parseHexColor("#0F0"), { r: 0, g: 255, b: 0, a: 1, hex: "#00ff00" });
  assert.deepEqual(parseHexColor("00f"), { r: 0, g: 0, b: 255, a: 1, hex: "#0000ff" });
  const withAlpha = parseHexColor("#11223380");
  assert.equal(withAlpha.r, 0x11);
  assert.equal(withAlpha.g, 0x22);
  assert.equal(withAlpha.b, 0x33);
  assert.ok(Math.abs(withAlpha.a - 128 / 255) < 1e-6);
  assert.equal(withAlpha.hex, "#112233");
  assert.deepEqual(parseHexColor("#abcd"), {
    r: 0xaa,
    g: 0xbb,
    b: 0xcc,
    a: 0xdd / 255,
    hex: "#aabbcc",
  });
  assert.equal(parseHexColor("#12"), null);
  assert.equal(parseHexColor("#xyzxyz"), null);
  assert.equal(parseHexColor(null), null);
  assert.equal(parseHexColor(""), null);
});

test("rgbToHex/hexToRgb: round-trip и кламп каналов", () => {
  assert.equal(rgbToHex(255, 59, 48), "#ff3b30");
  assert.equal(rgbToHex(0, 128, 255), "#0080ff");
  assert.equal(rgbToHex(-10, 300, 12.6), "#00ff0d");
  assert.deepEqual(hexToRgb("#0A84FF"), { r: 10, g: 132, b: 255 });
  assert.equal(hexToRgb("nope"), null);
  for (const rgb of [
    { r: 0, g: 0, b: 0 },
    { r: 255, g: 255, b: 255 },
    { r: 255, g: 59, b: 48 },
    { r: 10, g: 132, b: 255 },
    { r: 175, g: 82, b: 222 },
  ]) {
    assert.deepEqual(hexToRgb(rgbToHex(rgb.r, rgb.g, rgb.b)), rgb);
  }
});

test("rgbToHsv/hsvToRgb: базовые цвета и round-trip", () => {
  assert.deepEqual(rgbToHsv(255, 0, 0), { h: 0, s: 1, v: 1 });
  const green = rgbToHsv(0, 255, 0);
  assert.equal(Math.round(green.h), 120);
  assert.equal(green.s, 1);
  assert.equal(green.v, 1);
  const blue = rgbToHsv(0, 0, 255);
  assert.equal(Math.round(blue.h), 240);
  assert.deepEqual(rgbToHsv(255, 255, 255), { h: 0, s: 0, v: 1 });
  assert.deepEqual(rgbToHsv(0, 0, 0), { h: 0, s: 0, v: 0 });
  assert.deepEqual(rgbToHsv(128, 128, 128), { h: 0, s: 0, v: 128 / 255 });

  assert.deepEqual(hsvToRgb(0, 1, 1), { r: 255, g: 0, b: 0 });
  assert.deepEqual(hsvToRgb(120, 1, 1), { r: 0, g: 255, b: 0 });
  assert.deepEqual(hsvToRgb(240, 1, 1), { r: 0, g: 0, b: 255 });
  assert.deepEqual(hsvToRgb(0, 0, 1), { r: 255, g: 255, b: 255 });
  assert.deepEqual(hsvToRgb(90, 1, 1), { r: 128, g: 255, b: 0 });
  assert.deepEqual(hsvToRgb(-90, 1, 1), { r: 128, g: 0, b: 255 });

  const samples = [
    { r: 255, g: 59, b: 48 },
    { r: 52, g: 199, b: 89 },
    { r: 10, g: 132, b: 255 },
    { r: 175, g: 82, b: 222 },
    { r: 12, g: 34, b: 56 },
    { r: 240, g: 220, b: 200 },
  ];
  for (const rgb of samples) {
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    assert.deepEqual(hsvToRgb(hsv.h, hsv.s, hsv.v), rgb);
  }
});

test("HEX <-> HSV конвертация", () => {
  assert.deepEqual(hexToHsv("#ff0000"), { h: 0, s: 1, v: 1 });
  assert.equal(hexToHsv("nope"), null);
  assert.equal(hexToHsv("#12"), null);
  assert.equal(hsvToHex(240, 1, 1), "#0000ff");
  assert.equal(hsvToHex(0, 0, 1), "#ffffff");
  assert.equal(hsvToHex(360, 1, 1), "#ff0000");
  for (const hex of ["#ff3b30", "#34c759", "#0a84ff", "#af52de", "#123456", "#f0dcc8"]) {
    const hsv = hexToHsv(hex);
    assert.equal(hsvToHex(hsv.h, hsv.s, hsv.v), hex);
  }
});

test("прозрачность: normalizeOpacity/проценты и rgba", () => {
  assert.equal(EDITOR_OPACITY_MIN, 0.1);
  assert.equal(normalizeOpacity(0.5), 0.5);
  assert.equal(normalizeOpacity(0.01), 0.1);
  assert.equal(normalizeOpacity(5), 1);
  assert.equal(normalizeOpacity(NaN, 0.7), 0.7);
  assert.equal(normalizeOpacity("0.4"), 0.4);
  assert.equal(opacityPercentToValue(100), 1);
  assert.equal(opacityPercentToValue(10), 0.1);
  assert.equal(opacityPercentToValue(0), 0.1);
  assert.equal(opacityValueToPercent(0.55), 55);
  assert.equal(opacityValueToPercent(0.01), 10);
  assert.equal(formatRgba(10, 20, 30, 0.5), "rgba(10, 20, 30, 0.5)");
  assert.equal(hexToRgbaCss("#ff0000", 0.4), "rgba(255, 0, 0, 0.4)");
  assert.equal(hexToRgbaCss("#ff0000", 1), "rgba(255, 0, 0, 1)");
});

test("сетка 12×10: серый верхний ряд от белого к чёрному + 9 цветных рядов", () => {
  const grid = buildColorGrid();
  assert.equal(grid.length, 10);
  for (const row of grid) assert.equal(row.length, 12);
  assert.equal(grid[0][0], "#ffffff");
  assert.equal(grid[0][11], "#000000");
  // grayscale: R=G=B и монотонное убывание
  let prev = 256;
  for (const hex of grid[0]) {
    const rgb = hexToRgb(hex);
    assert.equal(rgb.r, rgb.g);
    assert.equal(rgb.g, rgb.b);
    assert.ok(rgb.r < prev);
    prev = rgb.r;
  }
  // цветные ряды: все валидные hex, уникальные, не серые
  const seen = new Set();
  for (let r = 1; r < 10; r++) {
    for (const hex of grid[r]) {
      assert.ok(normalizeHexColor(hex));
      assert.equal(seen.has(hex), false);
      seen.add(hex);
      const rgb = hexToRgb(hex);
      assert.ok(rgb.r !== rgb.g || rgb.g !== rgb.b);
    }
  }
  assert.equal(COLOR_GRID.length, 10);
  assert.deepEqual(COLOR_GRID, grid);
});

test("пресеты и дефолтные цвета валидны", () => {
  assert.ok(COLOR_PRESETS.length > 0);
  for (const c of COLOR_PRESETS) assert.equal(normalizeHexColor(c), c);
  assert.deepEqual(DEFAULT_EDITOR_COLORS, { draw: "#ff3b30", text: "#ffffff" });
  assert.deepEqual(DEFAULT_EDITOR_OPACITIES, { draw: 1, text: 1 });
  assert.deepEqual(DEFAULT_RECENT_COLORS, [...COLOR_PRESETS]);
  assert.equal(isPresetColor("#FF3B30"), true);
  assert.equal(isPresetColor("#123456"), false);
});

test("sanitizeEditorColors/Opacities/RecentColors откатывают мусор", () => {
  assert.deepEqual(sanitizeEditorColors({ draw: "#123456", text: "oops" }), {
    draw: "#123456",
    text: DEFAULT_EDITOR_COLORS.text,
  });
  assert.deepEqual(sanitizeEditorColors(null), DEFAULT_EDITOR_COLORS);
  assert.deepEqual(sanitizeEditorOpacities({ draw: 0.4, text: 99 }), { draw: 0.4, text: 1 });
  assert.deepEqual(sanitizeEditorOpacities(null), DEFAULT_EDITOR_OPACITIES);
  assert.deepEqual(sanitizeRecentColors(["#ABC", "#aabbcc", "bad", "#112233"]), ["#aabbcc", "#112233"]);
  assert.deepEqual(sanitizeRecentColors(null), DEFAULT_RECENT_COLORS);
  assert.deepEqual(sanitizeRecentColors([]), DEFAULT_RECENT_COLORS);
});

test("pushRecentColor: без дублей, новый первым, лимит", () => {
  assert.deepEqual(pushRecentColor(["#111111", "#222222"], "#222222"), ["#222222", "#111111"]);
  assert.deepEqual(pushRecentColor(["#111111"], "#ABCDEF"), ["#abcdef", "#111111"]);
  assert.deepEqual(pushRecentColor(["#111111"], "bad"), ["#111111"]);
  const many = Array.from({ length: 16 }, (_, i) => `#${i.toString(16).padStart(6, "0")}`);
  const pushed = pushRecentColor(many, "#ffff00");
  assert.equal(pushed.length, MAX_RECENT_COLORS);
  assert.equal(pushed[0], "#ffff00");
});

test("round-trip serialize/parse сохраняет цвета, прозрачность, недавние и lastCustomColor", () => {
  const colors = { draw: "#123456", text: "#abcdef" };
  const opacities = { draw: 0.5, text: 0.8 };
  const recentColors = ["#ff3b30", "#123456"];
  const raw = serializeEditorColors(colors, "#ABCDEF", opacities, recentColors);
  assert.deepEqual(parseEditorColors(raw), {
    colors,
    opacities,
    recentColors,
    lastCustomColor: "#abcdef",
  });

  const withoutCustom = serializeEditorColors(colors, null, opacities, recentColors);
  assert.deepEqual(parseEditorColors(withoutCustom), { colors, opacities, recentColors });
});

test("parseEditorColors безопасен к битому localStorage и старому формату", () => {
  const def = {
    colors: { ...DEFAULT_EDITOR_COLORS },
    opacities: { ...DEFAULT_EDITOR_OPACITIES },
    recentColors: [...DEFAULT_RECENT_COLORS],
  };
  assert.deepEqual(parseEditorColors(null), def);
  assert.deepEqual(parseEditorColors("{not json"), def);
  // старый формат {draw,text} без opacities/recentColors
  assert.deepEqual(parseEditorColors(JSON.stringify({ draw: "bad", text: "#101010", lastCustomColor: "nope" })), {
    colors: { draw: DEFAULT_EDITOR_COLORS.draw, text: "#101010" },
    opacities: { ...DEFAULT_EDITOR_OPACITIES },
    recentColors: [...DEFAULT_RECENT_COLORS],
  });
});

test("load/saveEditorColors работают через localStorage", () => {
  const store = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
    key: () => null,
    get length() {
      return store.size;
    },
  };
  try {
    assert.deepEqual(loadEditorColors(), {
      colors: { ...DEFAULT_EDITOR_COLORS },
      opacities: { ...DEFAULT_EDITOR_OPACITIES },
      recentColors: [...DEFAULT_RECENT_COLORS],
    });
    saveEditorColors(
      { draw: "#010203", text: "#040506" },
      "#0a0b0c",
      { draw: 0.3, text: 0.9 },
      ["#010203", "#0a0b0c"],
    );
    assert.equal(store.has(EDITOR_COLORS_STORAGE_KEY), true);
    assert.deepEqual(loadEditorColors(), {
      colors: { draw: "#010203", text: "#040506" },
      opacities: { draw: 0.3, text: 0.9 },
      recentColors: ["#010203", "#0a0b0c"],
      lastCustomColor: "#0a0b0c",
    });
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
});

test("applySlotColor/applySlotOpacity не мутируют и не создают лишних обновлений", () => {
  const base = { ...DEFAULT_EDITOR_COLORS };
  assert.equal(applySlotColor(base, "draw", base.draw), null);
  assert.equal(applySlotColor(base, "draw", "not-a-color"), null);
  const next = applySlotColor(base, "text", "#00FF00");
  assert.deepEqual(next, { draw: base.draw, text: "#00ff00" });
  assert.deepEqual(base, DEFAULT_EDITOR_COLORS);

  const op = { draw: 1, text: 0.5 };
  assert.equal(applySlotOpacity(op, "draw", 1), null);
  assert.deepEqual(applySlotOpacity(op, "draw", 0.25), { draw: 0.25, text: 0.5 });
  assert.deepEqual(applySlotOpacity(op, "text", 0.01), { draw: 1, text: 0.1 });
});

test("colorSlotForTool: blur рисует цветом кисти, crop/none без слота", () => {
  assert.equal(colorSlotForTool("draw"), "draw");
  assert.equal(colorSlotForTool("blur"), "draw");
  assert.equal(colorSlotForTool("text"), "text");
  assert.equal(colorSlotForTool("crop"), null);
  assert.equal(colorSlotForTool("none"), null);
});

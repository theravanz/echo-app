/**
 * Палитра, конвертация цветов и хранение настроек мини-редактора
 * (чистые функции + безопасный localStorage).
 */

/** Пресеты цветов кисти/текста. */
export const COLOR_PRESETS = [
  "#ff3b30",
  "#ffcc00",
  "#34c759",
  "#0a84ff",
  "#af52de",
  "#ffffff",
] as const;

export type ColorPreset = (typeof COLOR_PRESETS)[number];

/** Слоты цветов редактора: кисть и текст не сбрасывают цвет друг друга. */
export type EditorColorSlot = "draw" | "text";

export interface EditorColors {
  draw: string;
  text: string;
}

/** Прозрачность по слотам: 0.1..1 (10%–100%). */
export interface EditorOpacities {
  draw: number;
  text: number;
}

export interface LoadedEditorColors {
  colors: EditorColors;
  opacities: EditorOpacities;
  recentColors: string[];
  lastCustomColor?: string;
}

export const DEFAULT_EDITOR_COLORS: EditorColors = {
  draw: COLOR_PRESETS[0],
  text: COLOR_PRESETS[5],
};

export const EDITOR_OPACITY_MIN = 0.1;
export const EDITOR_OPACITY_MAX = 1;
export const EDITOR_OPACITY_MIN_PERCENT = 10;
export const EDITOR_OPACITY_MAX_PERCENT = 100;

export const DEFAULT_EDITOR_OPACITIES: EditorOpacities = {
  draw: 1,
  text: 1,
};

export const DEFAULT_RECENT_COLORS: string[] = [...COLOR_PRESETS];
export const MAX_RECENT_COLORS = 12;

export const EDITOR_COLORS_STORAGE_KEY = "echo.media-editor.colors.v1";

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/;
const HEX_COLOR_LOOSE_RE = /^#?([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** Строгая валидация ^#[0-9a-f]{6}$ (регистр приводится к нижнему). */
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return HEX_COLOR_RE.test(normalized) ? normalized : null;
}

export function isValidHexColor(value: unknown): value is string {
  return normalizeHexColor(value) !== null;
}

export function isPresetColor(value: unknown): boolean {
  const normalized = normalizeHexColor(value);
  return normalized !== null && (COLOR_PRESETS as readonly string[]).includes(normalized);
}

/* ─────────────────────────── Конвертация цветов ─────────────────────────── */

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface HsvColor {
  h: number;
  /** 0..1 */
  s: number;
  /** 0..1 */
  v: number;
}

export interface ParsedHexColor extends RgbColor {
  /** Альфа 0..1 (для #rrggbb по умолчанию 1). */
  a: number;
  /** Каноничный #rrggbb (lowercase, без альфы). */
  hex: string;
}

function clampChannel(v: number): number {
  return clamp(Math.round(Number.isFinite(v) ? v : 0), 0, 255);
}

/**
 * Парсинг HEX: #rgb, #rgba, #rrggbb, #rrggbbaa (решётка опциональна,
 * регистр любой). Возвращает null для мусора.
 */
export function parseHexColor(value: unknown): ParsedHexColor | null {
  if (typeof value !== "string") return null;
  const m = value.trim().toLowerCase().match(HEX_COLOR_LOOSE_RE);
  if (!m) return null;
  let body = m[1];
  if (body.length === 3 || body.length === 4) {
    body = body
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  const r = parseInt(body.slice(0, 2), 16);
  const g = parseInt(body.slice(2, 4), 16);
  const b = parseInt(body.slice(4, 6), 16);
  const a = body.length === 8 ? parseInt(body.slice(6, 8), 16) / 255 : 1;
  if (![r, g, b].every(Number.isFinite)) return null;
  const hex = `#${body.slice(0, 6)}`;
  return { r, g, b, a, hex };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) => clampChannel(v).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function hexToRgb(hex: unknown): RgbColor | null {
  const parsed = parseHexColor(hex);
  return parsed ? { r: parsed.r, g: parsed.g, b: parsed.b } : null;
}

/** RGB (0..255) → HSV (h 0..360, s/v 0..1). */
export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rr = clamp(r, 0, 255) / 255;
  const gg = clamp(g, 0, 255) / 255;
  const bb = clamp(b, 0, 255) / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const delta = max - min;
  let h = 0;
  if (delta > 1e-9) {
    if (max === rr) h = ((gg - bb) / delta) % 6;
    else if (max === gg) h = (bb - rr) / delta + 2;
    else h = (rr - gg) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max <= 1e-9 ? 0 : delta / max;
  return { h, s, v: max };
}

/** HSV (h 0..360, s/v 0..1) → RGB (0..255, округлено). */
export function hsvToRgb(h: number, s: number, v: number): RgbColor {
  const hh = ((finiteOr(h, 0) % 360) + 360) % 360;
  const ss = clamp(finiteOr(s, 0), 0, 1);
  const vv = clamp(finiteOr(v, 0), 0, 1);
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hh < 60) [rp, gp, bp] = [c, x, 0];
  else if (hh < 120) [rp, gp, bp] = [x, c, 0];
  else if (hh < 180) [rp, gp, bp] = [0, c, x];
  else if (hh < 240) [rp, gp, bp] = [0, x, c];
  else if (hh < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  return {
    r: clampChannel((rp + m) * 255),
    g: clampChannel((gp + m) * 255),
    b: clampChannel((bp + m) * 255),
  };
}

export function hexToHsv(hex: unknown): HsvColor | null {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToHsv(rgb.r, rgb.g, rgb.b) : null;
}

export function hsvToHex(h: number, s: number, v: number): string {
  const { r, g, b } = hsvToRgb(h, s, v);
  return rgbToHex(r, g, b);
}

/** Нормализация прозрачности в 0.1..1 (10%–100%), с откатом при NaN. */
export function normalizeOpacity(
  value: unknown,
  fallback = 1,
  min = EDITOR_OPACITY_MIN,
): number {
  const fb = clamp(finiteOr(fallback, 1), min, EDITOR_OPACITY_MAX);
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fb;
  return clamp(n, min, EDITOR_OPACITY_MAX);
}

/** Проценты 10..100 → 0.1..1. */
export function opacityPercentToValue(percent: unknown, fallback = EDITOR_OPACITY_MAX_PERCENT): number {
  const p = typeof percent === "number" ? percent : typeof percent === "string" ? Number(percent) : NaN;
  const safe = Number.isFinite(p) ? p : fallback;
  return normalizeOpacity(safe / 100);
}

/** 0.1..1 → проценты 10..100 (целые). */
export function opacityValueToPercent(opacity: unknown): number {
  return Math.round(normalizeOpacity(opacity) * 100);
}

export function formatRgba(r: number, g: number, b: number, alpha = 1): string {
  const a = Math.round(clamp(finiteOr(alpha, 1), 0, 1) * 1000) / 1000;
  return `rgba(${clampChannel(r)}, ${clampChannel(g)}, ${clampChannel(b)}, ${a})`;
}

/** HEX + прозрачность → CSS rgba(...) для canvas/превью. */
export function hexToRgbaCss(hex: unknown, opacity = 1, fallback = "#ff3b30"): string {
  const rgb = hexToRgb(hex) ?? hexToRgb(fallback) ?? { r: 255, g: 59, b: 48 };
  return formatRgba(rgb.r, rgb.g, rgb.b, opacity);
}

export function rgbToCss(r: number, g: number, b: number, alpha = 1): string {
  return formatRgba(r, g, b, alpha);
}

/* ─────────────────────────── Сетка 12×10 ─────────────────────────── */

const GRID_COLS = 12;

/**
 * 12 колонок: 0-й ряд — градации серого от белого к чёрному,
 * 9 рядов цветных оттенков (тёмные → пастельные).
 */
const GRID_ROW_PROFILES: ReadonlyArray<{ s: number; v: number }> = [
  { s: 0.92, v: 0.36 },
  { s: 0.95, v: 0.52 },
  { s: 0.94, v: 0.68 },
  { s: 0.9, v: 0.84 },
  { s: 0.82, v: 1.0 },
  { s: 0.64, v: 1.0 },
  { s: 0.48, v: 1.0 },
  { s: 0.32, v: 1.0 },
  { s: 0.18, v: 1.0 },
];

export function buildColorGrid(): string[][] {
  const rows: string[][] = [];
  const grayscale: string[] = [];
  for (let col = 0; col < GRID_COLS; col++) {
    const t = col / (GRID_COLS - 1);
    const v = 255 * (1 - t);
    grayscale.push(rgbToHex(v, v, v));
  }
  rows.push(grayscale);
  for (const prof of GRID_ROW_PROFILES) {
    const row: string[] = [];
    for (let col = 0; col < GRID_COLS; col++) {
      const hue = (col * 360) / GRID_COLS;
      row.push(hsvToHex(hue, prof.s, prof.v));
    }
    rows.push(row);
  }
  return rows;
}

export const COLOR_GRID: ReadonlyArray<ReadonlyArray<string>> = buildColorGrid();

/* ─────────────────────────── Хранение ─────────────────────────── */

export function sanitizeEditorColors(
  input: unknown,
  fallback: EditorColors = DEFAULT_EDITOR_COLORS,
): EditorColors {
  const source = input && typeof input === "object" ? (input as Partial<EditorColors>) : {};
  return {
    draw: normalizeHexColor(source.draw) ?? fallback.draw,
    text: normalizeHexColor(source.text) ?? fallback.text,
  };
}

export function sanitizeEditorOpacities(
  input: unknown,
  fallback: EditorOpacities = DEFAULT_EDITOR_OPACITIES,
): EditorOpacities {
  const source = input && typeof input === "object" ? (input as Partial<EditorOpacities>) : {};
  return {
    draw: normalizeOpacity(source.draw, fallback.draw),
    text: normalizeOpacity(source.text, fallback.text),
  };
}

export function sanitizeRecentColors(
  input: unknown,
  fallback: string[] = DEFAULT_RECENT_COLORS,
): string[] {
  if (!Array.isArray(input)) return [...fallback];
  const out: string[] = [];
  for (const raw of input) {
    const norm = normalizeHexColor(raw);
    if (!norm || out.includes(norm)) continue;
    out.push(norm);
    if (out.length >= MAX_RECENT_COLORS) break;
  }
  return out.length > 0 ? out : [...fallback];
}

/** Добавляет цвет в начало истории недавних (без дублей, с лимитом). */
export function pushRecentColor(
  recent: readonly string[],
  color: unknown,
  max = MAX_RECENT_COLORS,
): string[] {
  const norm = normalizeHexColor(color);
  const limit = Math.max(1, Math.round(finiteOr(max, MAX_RECENT_COLORS)));
  if (!norm) return recent.slice(0, limit);
  const rest = recent.filter((c) => normalizeHexColor(c) !== norm);
  return [norm, ...rest].slice(0, limit);
}

export function serializeEditorColors(
  colors: EditorColors,
  lastCustomColor?: string | null,
  opacities: EditorOpacities = DEFAULT_EDITOR_OPACITIES,
  recentColors: readonly string[] = DEFAULT_RECENT_COLORS,
): string {
  const safe = sanitizeEditorColors(colors);
  const safeOpacities = sanitizeEditorOpacities(opacities);
  const safeRecent = sanitizeRecentColors(recentColors);
  const custom = normalizeHexColor(lastCustomColor);
  return JSON.stringify({
    ...safe,
    opacities: safeOpacities,
    recentColors: safeRecent,
    ...(custom ? { lastCustomColor: custom } : {}),
  });
}

function defaultLoaded(): LoadedEditorColors {
  return {
    colors: { ...DEFAULT_EDITOR_COLORS },
    opacities: { ...DEFAULT_EDITOR_OPACITIES },
    recentColors: [...DEFAULT_RECENT_COLORS],
  };
}

export function parseEditorColors(raw: string | null | undefined): LoadedEditorColors {
  if (!raw) return defaultLoaded();
  try {
    const parsed = JSON.parse(raw) as Partial<LoadedEditorColors> & { lastCustomColor?: unknown };
    const colors = sanitizeEditorColors(parsed);
    const opacities = sanitizeEditorOpacities(parsed?.opacities);
    const recentColors = sanitizeRecentColors(parsed?.recentColors);
    const lastCustomColor = normalizeHexColor(parsed?.lastCustomColor);
    return lastCustomColor
      ? { colors, opacities, recentColors, lastCustomColor }
      : { colors, opacities, recentColors };
  } catch {
    return defaultLoaded();
  }
}

export function loadEditorColors(): LoadedEditorColors {
  if (typeof localStorage === "undefined") return defaultLoaded();
  try {
    return parseEditorColors(localStorage.getItem(EDITOR_COLORS_STORAGE_KEY));
  } catch {
    return defaultLoaded();
  }
}

export function saveEditorColors(
  colors: EditorColors,
  lastCustomColor?: string | null,
  opacities: EditorOpacities = DEFAULT_EDITOR_OPACITIES,
  recentColors: readonly string[] = DEFAULT_RECENT_COLORS,
): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      EDITOR_COLORS_STORAGE_KEY,
      serializeEditorColors(colors, lastCustomColor, opacities, recentColors),
    );
  } catch {
    /* quota/private mode — настройки просто не переживут перезапуск */
  }
}

/**
 * Обновляет слот цвета, если значение валидно. Возвращает новое состояние
 * цветов или null, если цвет не изменился/невалиден (удобно для setState).
 */
export function applySlotColor(
  colors: EditorColors,
  slot: EditorColorSlot,
  value: unknown,
): EditorColors | null {
  const next = normalizeHexColor(value);
  if (!next || colors[slot] === next) return null;
  return { ...colors, [slot]: next };
}

/** Обновляет прозрачность слота (0.1..1). */
export function applySlotOpacity(
  opacities: EditorOpacities,
  slot: EditorColorSlot,
  value: unknown,
): EditorOpacities | null {
  const next = normalizeOpacity(value, opacities[slot] ?? 1);
  if (opacities[slot] === next) return null;
  return { ...opacities, [slot]: next };
}

/** Какой слот обновлять по активному инструменту (draw/blur → кисть). */
export function colorSlotForTool(tool: "none" | "crop" | "draw" | "blur" | "text"): EditorColorSlot | null {
  if (tool === "text") return "text";
  if (tool === "draw" || tool === "blur") return "draw";
  return null;
}

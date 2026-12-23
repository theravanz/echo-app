"use client";

/**
 * Кэш реальных размеров давно отправленных сообщений (без width/height в мете).
 * Ключ — `path#size` (стабилен между рендерами одного вложения).
 * onDecoded в ImageBubble пишет сюда, не вызывая ререндер родителя.
 */

export interface MediaDimensions {
  w: number;
  h: number;
}

const STORAGE_KEY = "echo_media_dimensions_v1";
const MAX_ENTRIES = 300;
const memory = new Map<string, MediaDimensions>();
let hydrated = false;

export function mediaDimensionsKey(path?: string | null, size?: number | null): string | null {
  if (!path) return null;
  return `${path}#${Number(size) || 0}`;
}

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, { w?: unknown; h?: unknown }>;
    for (const [k, v] of Object.entries(parsed || {})) {
      const w = Number(v?.w);
      const h = Number(v?.h);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        memory.set(k, { w: Math.round(w), h: Math.round(h) });
      }
      if (memory.size >= MAX_ENTRIES) break;
    }
  } catch {
    /* приватный режим/битый JSON — работаем только в памяти */
  }
}

function persist(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const obj: Record<string, MediaDimensions> = {};
    const entries = Array.from(memory.entries()).slice(-MAX_ENTRIES);
    for (const [k, v] of entries) obj[k] = v;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    /* ignore quota/private mode */
  }
}

export function getCachedMediaDimensions(
  path?: string | null,
  size?: number | null,
): MediaDimensions | null {
  const key = mediaDimensionsKey(path, size);
  if (!key) return null;
  hydrate();
  const hit = memory.get(key);
  return hit ? { ...hit } : null;
}

export function rememberMediaDimensions(
  path: string | null | undefined,
  size: number | null | undefined,
  w: number,
  h: number,
): void {
  const key = mediaDimensionsKey(path, size);
  if (!key || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
  hydrate();
  const prev = memory.get(key);
  const next = { w: Math.round(w), h: Math.round(h) };
  if (prev && prev.w === next.w && prev.h === next.h) return;
  memory.delete(key);
  memory.set(key, next);
  if (memory.size > MAX_ENTRIES) {
    const first = memory.keys().next().value;
    if (first) memory.delete(first);
  }
  persist();
}

export function clearMediaDimensions(): void {
  memory.clear();
  hydrated = true;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

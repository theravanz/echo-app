/**
 * Общие токены Motion для UI-хрома (шторка, меню, модалка, панели, кружки).
 * Чистый CSS / WAAPI без framer-motion: анимируются только transform и opacity.
 * Геометрия редактора, позиция изображения и экспорт не анимируются.
 *
 * Мидл-граунд: в globals.css лежат парные CSS-переменные и классы
 * (.motion-popover, .motion-modal-card, .motion-sheet-panel, ...), здесь —
 * длительности, кривые и хуки присутствия (enter/exit без внешних библиотек).
 */
import { useEffect, useRef, useState } from "react";

/** Длительности в миллисекундах (синхронизированы с CSS-переменными). */
export const MOTION_FAST_MS = 180;
export const MOTION_BASE_MS = 220;
/** Короткий fade для reduced-motion (<= 120ms). */
export const MOTION_REDUCED_MS = 100;
/** Время жизни exit-фазы попапа (CSS-переход короче, запас на кадр). */
export const MOTION_EXIT_FAST_MS = 160;
export const MOTION_EXIT_MS = 200;
/** Нижняя шторка: iOS-like выезд снизу и чуть более быстрый уход. */
export const MOTION_SHEET_EXIT_MS = 280;
/** Модалка: exit-кадр строится по локальному снапшоту черновиков. */
export const MOTION_MODAL_EXIT_MS = 220;

/** Сильный ease-out для входа/выхода и всплывающих поверхностей. */
export const MOTION_EASE_CSS = "cubic-bezier(0.23, 1, 0.32, 1)";
/** Сильный ease-in-out для движения на экране. */
export const MOTION_EASE_IN_OUT_CSS = "cubic-bezier(0.77, 0, 0.175, 1)";
/** iOS-like кривая нижней шторки. */
export const MOTION_DRAWER_CSS = "cubic-bezier(0.32, 0.72, 0, 1)";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** Реактивный аналог framer-motion useReducedMotion (без внешних зависимостей). */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

/**
 * Присутствие элемента для exit-анимаций на CSS-переходах.
 * Элемент остаётся в DOM на `exitMs` после open=false (data-state="closed"),
 * CSS-класс доигрывает уход; при повторном open таймер отменяется и переход
 * ретаргетится из текущего состояния (прерываемость без скачка).
 */
export function usePresence(
  open: boolean,
  exitMs: number,
): { mounted: boolean; state: "open" | "closed" } {
  const [mounted, setMounted] = useState(open);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setMounted(true);
      return;
    }
    if (!mounted) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
    }, Math.max(0, exitMs));
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, mounted, exitMs]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return { mounted, state: open ? "open" : "closed" };
}

export interface SpringOptions {
  from: number;
  to: number;
  /** Начальная скорость в единицах/с (положительная — в сторону роста значения). */
  velocity?: number;
  stiffness?: number;
  damping?: number;
  mass?: number;
  maxDurationMs?: number;
}

export interface SpringFrame {
  value: number;
  /** Нормированное время 0..1 для WAAPI keyframes. */
  offset: number;
}

/**
 * Дискретизация пружины (mass-spring-damper) в keyframes для WAAPI.
 * Нужна для gesture-driven возврата шторки: анимация стартует с позиции и
 * скорости отпускания пальца, поэтому нет скачка при release и при прерывании.
 * По умолчанию слегка пере-демпфирована (без болтанки), как UI-шторка.
 */
export function springKeyframes({
  from,
  to,
  velocity = 0,
  stiffness = 420,
  damping = 46,
  mass = 1,
  maxDurationMs = 560,
}: SpringOptions): { frames: SpringFrame[]; durationMs: number } {
  const step = 1 / 120;
  const sampleEvery = 1 / 60;
  const maxSteps = Math.ceil(maxDurationMs / 1000 / step);
  const restDelta = 0.2;
  const restSpeed = 3;

  let x = from;
  let v = velocity;
  let t = 0;
  let nextSampleAt = sampleEvery;
  const raw: Array<{ value: number; t: number }> = [{ value: from, t: 0 }];

  for (let i = 0; i < maxSteps; i++) {
    const accel = (-stiffness * (x - to) - damping * v) / mass;
    v += accel * step;
    x += v * step;
    t += step;
    if (t >= nextSampleAt - 1e-6) {
      raw.push({ value: x, t });
      nextSampleAt += sampleEvery;
    }
    if (Math.abs(x - to) < restDelta && Math.abs(v) < restSpeed) break;
  }

  const last = raw[raw.length - 1];
  if (Math.abs(last.value - to) > 1e-4) {
    if (Math.abs(last.value - to) < 0.5) last.value = to;
    else raw.push({ value: to, t: last.t + sampleEvery });
  }
  if (raw.length === 1) raw.push({ value: to, t: 0.1 });
  const total = Math.max(raw[raw.length - 1].t, 0.08);
  const frames = raw.map((frame, index) => ({
    value: frame.value,
    offset: index === 0 ? 0 : index === raw.length - 1 ? 1 : Math.min(1, frame.t / total),
  }));

  return { frames, durationMs: Math.max(80, Math.round(total * 1000)) };
}

"use client";

import React, { useCallback, useRef } from "react";
import { cn } from "@/lib/utils";

/** Шахматный паттерн прозрачности (общий для слайдера и превью). */
export const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundColor: "#27272a",
  backgroundImage:
    "linear-gradient(45deg, #52525b 25%, transparent 25%), linear-gradient(-45deg, #52525b 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #52525b 75%), linear-gradient(-45deg, transparent 75%, #52525b 75%)",
  backgroundSize: "8px 8px",
  backgroundPosition: "0 0, 0 4px, 4px -4px, -4px 0",
};

export interface ColorSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  className?: string;
  trackStyle?: React.CSSProperties;
  checkerboard?: boolean;
  thumbStyle?: React.CSSProperties;
  disabled?: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Компактный слайдер для палитры: pointer-drag + клавиатура. */
export function ColorSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  ariaLabel,
  className,
  trackStyle,
  checkerboard = false,
  thumbStyle,
  disabled = false,
}: ColorSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const span = Math.max(1e-9, max - min);
  const clamped = clamp(Number.isFinite(value) ? value : min, min, max);
  const pct = ((clamped - min) / span) * 100;

  const commitRaw = useCallback(
    (raw: number) => {
      const safeStep = step > 0 ? step : 1;
      const stepped = min + Math.round((raw - min) / safeStep) * safeStep;
      const next = clamp(Math.round(stepped * 1e6) / 1e6, min, max);
      if (next !== clamped) onChange(next);
    },
    [clamped, max, min, onChange, step],
  );

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      commitRaw(min + ratio * span);
    },
    [commitRaw, min, span],
  );

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.preventDefault();
    e.stopPropagation();
    draggingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    updateFromClientX(e.clientX);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || disabled) return;
    e.stopPropagation();
    updateFromClientX(e.clientX);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const safeStep = step > 0 ? step : 1;
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = clamped + safeStep;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = clamped - safeStep;
    else if (e.key === "PageUp") next = clamped + safeStep * 10;
    else if (e.key === "PageDown") next = clamped - safeStep * 10;
    else if (e.key === "Home") next = min;
    else if (e.key === "End") next = max;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    commitRaw(clamp(next, min, max));
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={clamped}
      aria-disabled={disabled || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onKeyDown={onKeyDown}
      className={cn(
        "relative h-6 select-none touch-none outline-none",
        disabled ? "opacity-40 cursor-not-allowed" : "cursor-pointer",
        "focus-visible:ring-2 focus-visible:ring-primary rounded-full",
        className,
      )}
    >
      <div
        className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-3 rounded-full overflow-hidden ring-1 ring-white/15"
        style={checkerboard ? CHECKERBOARD_STYLE : undefined}
      >
        {trackStyle && <div className="absolute inset-0" style={trackStyle} />}
      </div>
      <div
        aria-hidden
        className="absolute top-1/2 w-4 h-4 rounded-full bg-white border-2 border-zinc-900 shadow-md pointer-events-none"
        style={{
          left: `${pct}%`,
          transform: "translate(-50%, -50%)",
          ...thumbStyle,
        }}
      />
    </div>
  );
}

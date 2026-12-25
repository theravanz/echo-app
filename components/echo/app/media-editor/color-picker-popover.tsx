"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TbColorPicker, TbX } from "react-icons/tb";
import { cn } from "@/lib/utils";
import { computeAnchoredPopover } from "@/lib/anchored-popover";
import {
  MOTION_EXIT_FAST_MS,
  MOTION_REDUCED_MS,
  usePrefersReducedMotion,
  usePresence,
} from "@/lib/motion";
import {
  COLOR_GRID,
  hexToHsv,
  hexToRgb,
  hexToRgbaCss,
  hsvToHex,
  normalizeHexColor,
  normalizeOpacity,
  opacityPercentToValue,
  opacityValueToPercent,
  rgbToHex,
  type HsvColor,
  type RgbColor,
} from "@/lib/image-edit-colors";
import { CHECKERBOARD_STYLE, ColorSlider } from "./color-slider";

export type ColorPickerTab = "grid" | "spectrum" | "sliders";

export interface ColorPickerPopoverProps {
  open: boolean;
  /** Позиция кнопки-якоря в coordinate client-space (для desktop). */
  anchorRect: { left: number; top: number; bottom: number } | null;
  triggerRef?: React.RefObject<HTMLElement | null>;
  isMobile?: boolean;
  /** Текущий цвет #rrggbb. */
  color: string;
  /** Прозрачность 0.1..1. */
  opacity: number;
  recentColors: readonly string[];
  onChange: (hex: string) => void;
  onOpacityChange: (opacity: number) => void;
  onAddRecent?: (hex: string) => void;
  onClose: () => void;
}

const PICKER_WIDTH = 300;
const PICKER_HEIGHT = 486;
const RAINBOW_HUE =
  "linear-gradient(to right, #ff0000 0%, #ffff00 16.66%, #00ff00 33.33%, #00ffff 50%, #0000ff 66.66%, #ff00ff 83.33%, #ff0000 100%)";

type EyeDropperCtor = new () => {
  open: () => Promise<{ sRGBHex?: string }>;
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function parseChannel(text: string): number | null {
  const n = Number(text);
  if (!Number.isFinite(n)) return null;
  return clamp(Math.round(n), 0, 255);
}

export function ColorPickerPopover({
  open,
  anchorRect,
  triggerRef,
  isMobile = false,
  color,
  opacity,
  recentColors,
  onChange,
  onOpacityChange,
  onAddRecent,
  onClose,
}: ColorPickerPopoverProps) {
  const [tab, setTab] = useState<ColorPickerTab>("grid");
  const [eyeSupported, setEyeSupported] = useState(false);
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(color) ?? { h: 0, s: 0, v: 1 });
  const [hexText, setHexText] = useState(() => (normalizeHexColor(color) ?? "#ffffff").toUpperCase());
  const popoverRef = useRef<HTMLDivElement>(null);
  const svRef = useRef<HTMLDivElement>(null);
  const svDraggingRef = useRef(false);
  const reduceMotion = usePrefersReducedMotion();
  const { mounted, state } = usePresence(
    open,
    reduceMotion ? MOTION_REDUCED_MS : MOTION_EXIT_FAST_MS,
  );

  const normalized = normalizeHexColor(color) ?? "#ffffff";
  const opacityValue = normalizeOpacity(opacity);
  const opacityPercent = opacityValueToPercent(opacityValue);
  const rgb: RgbColor = hexToRgb(normalized) ?? { r: 255, g: 255, b: 255 };

  // EyeDropper доступен не во всех WebView — кнопку показываем только если есть.
  useEffect(() => {
    setEyeSupported(
      typeof window !== "undefined" &&
        typeof (window as unknown as { EyeDropper?: unknown }).EyeDropper === "function",
    );
  }, []);

  // Внешний цвет (пресет, пипетка, недавний) → локальные HSV/HEX.
  // При изменении из самого HSV-поля не сбрасываем h/s/v (иначе серый теряет hue).
  useEffect(() => {
    const currentFromHsv = hsvToHex(hsv.h, hsv.s, hsv.v);
    if (currentFromHsv !== normalized) {
      setHsv(hexToHsv(normalized) ?? { h: 0, s: 0, v: 1 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalized]);

  useEffect(() => {
    setHexText(normalized.toUpperCase());
  }, [normalized]);

  // Последний выбранный цвет попадает в историю после паузы (чтобы drag не спамил).
  useEffect(() => {
    if (!open || !onAddRecent) return;
    const t = window.setTimeout(() => onAddRecent(normalized), 300);
    return () => window.clearTimeout(t);
  }, [open, normalized, onAddRecent]);

  // Клик снаружи (учитывая кнопку-якорь) закрывает поповер.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, onClose, triggerRef]);

  const layout = useMemo(() => {
    if (isMobile || !anchorRect || typeof window === "undefined") return null;
    return computeAnchoredPopover({
      anchor: anchorRect,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      width: PICKER_WIDTH,
      height: PICKER_HEIGHT,
      gap: 8,
      margin: 10,
      minUsefulHeight: 260,
      prefer: "above",
    });
  }, [anchorRect, isMobile, open]);

  const applyColor = useCallback(
    (hex: string, commitRecent = false) => {
      const valid = normalizeHexColor(hex);
      if (!valid) return;
      onChange(valid);
      if (commitRecent) onAddRecent?.(valid);
    },
    [onAddRecent, onChange],
  );

  const updateSvFromClient = useCallback(
    (clientX: number, clientY: number) => {
      const el = svRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const s = clamp((clientX - rect.left) / rect.width, 0, 1);
      const v = 1 - clamp((clientY - rect.top) / rect.height, 0, 1);
      const next = { h: hsv.h, s, v };
      setHsv(next);
      applyColor(hsvToHex(next.h, next.s, next.v));
    },
    [applyColor, hsv.h],
  );

  const onSvPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    svDraggingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    updateSvFromClient(e.clientX, e.clientY);
  };
  const onSvPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!svDraggingRef.current) return;
    e.stopPropagation();
    updateSvFromClient(e.clientX, e.clientY);
  };
  const onSvPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!svDraggingRef.current) return;
    svDraggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const setHue = (h: number) => {
    const next = { h: clamp(h, 0, 360), s: hsv.s, v: hsv.v };
    setHsv(next);
    applyColor(hsvToHex(next.h, next.s, next.v));
  };

  const setChannel = (channel: "r" | "g" | "b", value: number) => {
    const next: RgbColor = { ...rgb, [channel]: clamp(Math.round(value), 0, 255) };
    applyColor(rgbToHex(next.r, next.g, next.b));
  };

  const onHexInput = (value: string) => {
    const raw = value.startsWith("#") ? value : `#${value}`;
    const digits = raw.slice(1);
    if (digits.length > 6) return;
    const upper = `#${digits.toUpperCase()}`;
    setHexText(upper);
    const valid = normalizeHexColor(raw);
    if (valid) applyColor(valid, true);
  };

  const pickWithEyeDropper = async () => {
    if (!eyeSupported) return;
    try {
      const Ctor = (window as unknown as { EyeDropper?: EyeDropperCtor }).EyeDropper;
      if (!Ctor) return;
      const result = await new Ctor().open();
      const hex = normalizeHexColor(result?.sRGBHex);
      if (hex) applyColor(hex, true);
    } catch {
      /* пользователь отменил пипетку */
    }
  };

  if (typeof document === "undefined" || !mounted) return null;

  // Точка роста/сворачивания — кнопка-кружок палитры (на mobile — нижняя кромка).
  const triggerRect = triggerRef?.current?.getBoundingClientRect() ?? null;
  const origin = isMobile
    ? "50% calc(100% + 24px)"
    : layout
      ? `${Math.round(
          (triggerRect
            ? triggerRect.left + triggerRect.width / 2
            : (anchorRect?.left ?? layout.left)) - layout.left,
        )}px ${Math.round(
          (triggerRect
            ? triggerRect.bottom
            : (anchorRect?.bottom ?? layout.top + layout.height)) - layout.top,
        )}px`
      : "50% 100%";

  const panelStyle = (
    isMobile
      ? {
          maxHeight: "min(78dvh, 560px)",
          overflowY: "auto",
          "--motion-origin": origin,
        }
      : layout
        ? {
            position: "fixed",
            left: layout.left,
            top: layout.top,
            width: layout.width,
            height: layout.height,
            overflowY: "auto",
            zIndex: 95,
            "--motion-origin": origin,
          }
        : {
            position: "fixed",
            left: 16,
            top: 16,
            zIndex: 95,
            "--motion-origin": origin,
          }
  ) as unknown as React.CSSProperties;

  const panel = (
    <div
      ref={popoverRef}
      key="color-picker-popover"
      role="dialog"
      aria-modal="false"
      aria-label="Выбор цвета"
      data-color-picker-popover
      data-state={state}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        "motion-popover pointer-events-auto flex flex-col rounded-2xl border border-white/10 bg-zinc-950/95 text-zinc-100 shadow-2xl backdrop-blur-xl",
        isMobile ? "w-[min(344px,calc(100vw-16px))] p-3" : "p-3",
      )}
      style={panelStyle}
    >
      {/* Шапка: закрыть · Цвета · пипетка */}
      <div className="relative h-8 flex items-center justify-between mb-2 shrink-0">
        <button
          type="button"
          aria-label="Закрыть палитру"
          onClick={onClose}
          className="w-8 h-8 -ml-1 rounded-full flex items-center justify-center text-zinc-300 hover:bg-white/10 hover:text-white"
        >
          <TbX className="w-4 h-4" />
        </button>
        <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 text-[13px] font-semibold">
          Цвета
        </span>
        {eyeSupported ? (
          <button
            type="button"
            aria-label="Пипетка"
            title="Пипетка"
            onClick={() => void pickWithEyeDropper()}
            className="w-8 h-8 -mr-1 rounded-full flex items-center justify-center text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            <TbColorPicker className="w-4 h-4" />
          </button>
        ) : (
          <span aria-hidden className="w-8 h-8 -mr-1" />
        )}
      </div>

      {/* Вкладки Grid | Spectrum | Sliders */}
      <div
        role="tablist"
        aria-label="Режим выбора цвета"
        className="grid grid-cols-3 gap-0.5 rounded-xl bg-white/[0.06] p-0.5 text-[11px] font-medium mb-2.5 shrink-0"
      >
        {(
          [
            ["grid", "Сетка"],
            ["spectrum", "Спектр"],
            ["sliders", "Слайдеры"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              "h-7 rounded-[10px] transition-colors",
              tab === id ? "bg-white/15 text-white shadow-sm" : "text-zinc-400 hover:text-zinc-200",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Контент вкладки — фиксированная высота, чтобы поповер не прыгал */}
      <div className="h-[236px] shrink-0">
        {tab === "grid" && (
          <div role="tabpanel" aria-label="Сетка цветов" className="grid grid-cols-12 gap-[3px]">
            {COLOR_GRID.map((row, rowIndex) =>
              row.map((hex, colIndex) => {
                const active = normalized === hex;
                return (
                  <button
                    key={`${rowIndex}-${colIndex}-${hex}`}
                    type="button"
                    aria-label={`Цвет ${hex}`}
                    aria-pressed={active}
                    onClick={() => applyColor(hex, true)}
                    className={cn(
                      "aspect-square w-full rounded-[4px] transition-transform",
                      active
                        ? "ring-2 ring-white ring-offset-1 ring-offset-zinc-950 scale-105"
                        : "hover:scale-110 ring-1 ring-white/10",
                    )}
                    style={{ backgroundColor: hex }}
                  />
                );
              }),
            )}
          </div>
        )}

        {tab === "spectrum" && (
          <div role="tabpanel" aria-label="Спектр" className="flex flex-col gap-3">
            <div
              ref={svRef}
              onPointerDown={onSvPointerDown}
              onPointerMove={onSvPointerMove}
              onPointerUp={onSvPointerUp}
              onPointerCancel={onSvPointerUp}
              className="relative h-[178px] rounded-xl overflow-hidden touch-none cursor-crosshair select-none ring-1 ring-white/10"
              style={{ backgroundColor: `hsl(${hsv.h} 100% 50%)` }}
            >
              <div
                className="absolute inset-0 pointer-events-none"
                style={{ background: "linear-gradient(to right, #ffffff, rgba(255,255,255,0))" }}
              />
              <div
                className="absolute inset-0 pointer-events-none"
                style={{ background: "linear-gradient(to top, #000000, rgba(0,0,0,0))" }}
              />
              <div
                aria-hidden
                className="pointer-events-none absolute w-4 h-4 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.55),0_1px_4px_rgba(0,0,0,0.5)]"
                style={{
                  left: `${hsv.s * 100}%`,
                  top: `${(1 - hsv.v) * 100}%`,
                  transform: "translate(-50%, -50%)",
                  backgroundColor: normalized,
                }}
              />
            </div>
            <div className="flex items-center gap-2">
              <ColorSlider
                className="flex-1"
                ariaLabel="Оттенок"
                min={0}
                max={360}
                step={1}
                value={hsv.h}
                onChange={setHue}
                trackStyle={{ background: RAINBOW_HUE }}
              />
              <span className="w-9 text-right text-[11px] tabular-nums text-zinc-400">
                {Math.round(hsv.h)}°
              </span>
            </div>
          </div>
        )}

        {tab === "sliders" && (
          <div role="tabpanel" aria-label="Слайдеры RGB" className="flex flex-col gap-1">
            {(
              [
                {
                  key: "r" as const,
                  label: "Red",
                  value: rgb.r,
                  gradient: `linear-gradient(to right, rgb(0, ${rgb.g}, ${rgb.b}), rgb(255, ${rgb.g}, ${rgb.b}))`,
                },
                {
                  key: "g" as const,
                  label: "Green",
                  value: rgb.g,
                  gradient: `linear-gradient(to right, rgb(${rgb.r}, 0, ${rgb.b}), rgb(${rgb.r}, 255, ${rgb.b}))`,
                },
                {
                  key: "b" as const,
                  label: "Blue",
                  value: rgb.b,
                  gradient: `linear-gradient(to right, rgb(${rgb.r}, ${rgb.g}, 0), rgb(${rgb.r}, ${rgb.g}, 255))`,
                },
              ]
            ).map((ch) => (
              <div key={ch.key} className="flex items-center gap-2">
                <span className="w-10 text-[11px] text-zinc-400">{ch.label}</span>
                <ColorSlider
                  className="flex-1"
                  ariaLabel={ch.label}
                  min={0}
                  max={255}
                  step={1}
                  value={ch.value}
                  onChange={(v) => setChannel(ch.key, v)}
                  trackStyle={{ background: ch.gradient }}
                />
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={255}
                  aria-label={`${ch.label} 0–255`}
                  value={ch.value}
                  onChange={(e) => {
                    const parsed = parseChannel(e.target.value);
                    if (parsed !== null) setChannel(ch.key, parsed);
                  }}
                  className="w-12 h-7 rounded-md bg-white/[0.06] border border-white/10 px-1.5 text-right text-[11px] tabular-nums outline-none focus:border-primary/60"
                />
              </div>
            ))}
            <div className="flex items-center gap-2 mt-2 pt-2 border-t border-white/10">
              <span className="w-10 text-[11px] text-zinc-400">HEX</span>
              <input
                type="text"
                inputMode="text"
                spellCheck={false}
                autoCapitalize="characters"
                autoComplete="off"
                aria-label="HEX цвет"
                maxLength={7}
                value={hexText}
                onChange={(e) => onHexInput(e.target.value)}
                onBlur={() => setHexText(normalized.toUpperCase())}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.currentTarget as HTMLInputElement).blur();
                  }
                }}
                className="flex-1 h-7 rounded-md bg-white/[0.06] border border-white/10 px-2 text-[12px] font-medium tracking-wide tabular-nums uppercase outline-none focus:border-primary/60"
              />
            </div>
          </div>
        )}
      </div>

      {/* OPACITY 10%–100% (общая для всех вкладок) */}
      <div className="mt-2.5 shrink-0">
        <div className="flex items-center gap-2">
          <span className="w-[52px] text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Opacity
          </span>
          <ColorSlider
            className="flex-1"
            ariaLabel="Непрозрачность"
            min={10}
            max={100}
            step={1}
            value={opacityPercent}
            onChange={(percent) => onOpacityChange(opacityPercentToValue(percent))}
            checkerboard
            trackStyle={{
              background: `linear-gradient(to right, ${hexToRgbaCss(normalized, 0)}, ${hexToRgbaCss(normalized, 1)})`,
            }}
          />
          <span className="w-9 text-right text-[11px] tabular-nums text-zinc-300">
            {opacityPercent}%
          </span>
        </div>
      </div>

      {/* Нижняя панель: превью + недавние цвета */}
      <div className="mt-3 pt-2.5 border-t border-white/10 flex items-center gap-2.5 shrink-0">
        <div
          aria-label={`Текущий цвет ${normalized}, непрозрачность ${opacityPercent}%`}
          className="w-10 h-10 rounded-xl overflow-hidden ring-1 ring-white/15 shrink-0"
          style={CHECKERBOARD_STYLE}
        >
          <div
            className="w-full h-full"
            style={{ backgroundColor: hexToRgbaCss(normalized, opacityValue) }}
          />
        </div>
        <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto py-1 -my-1">
          {recentColors.map((raw, index) => {
            const hex = normalizeHexColor(raw);
            if (!hex) return null;
            const active = hex === normalized;
            return (
              <button
                key={`${hex}-${index}`}
                type="button"
                aria-label={`Недавний цвет ${hex}`}
                aria-pressed={active}
                title={hex}
                onClick={() => applyColor(hex, true)}
                className={cn(
                  "w-6 h-6 shrink-0 rounded-full border transition-transform",
                  active
                    ? "border-white ring-2 ring-white/70 scale-105"
                    : "border-white/25 hover:scale-110",
                )}
                style={{ backgroundColor: hex }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );

  const portalContent = isMobile ? (
    <div
      className="pointer-events-none fixed inset-x-0 z-[95] flex justify-center px-2"
      style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 8px)" }}
    >
      {panel}
    </div>
  ) : (
    panel
  );

  return createPortal(mounted ? portalContent : null, document.body);
}

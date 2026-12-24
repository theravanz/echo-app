"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TbColorPicker } from "react-icons/tb";
import { cn } from "@/lib/utils";
import {
  COLOR_PRESETS,
  hexToRgbaCss,
  normalizeHexColor,
  normalizeOpacity,
} from "@/lib/image-edit-colors";
import { ColorPickerPopover } from "./color-picker-popover";

export interface ColorPaletteProps {
  /** Текущий выбранный цвет (hex). */
  value: string;
  /** Прозрачность текущего слота 0.1..1. */
  opacity?: number;
  /** История недавних цветов (hex). */
  recentColors?: readonly string[];
  /** Выбор пресета или цвета из пикера. */
  onChange: (color: string) => void;
  /** Изменение прозрачности из пикера. */
  onOpacityChange?: (opacity: number) => void;
  /** Добавить цвет в историю недавних. */
  onAddRecent?: (color: string) => void;
  /** Доступное имя группы, например «Цвет кисти». */
  label?: string;
  /** Пресеты; по умолчанию COLOR_PRESETS. */
  presets?: readonly string[];
  /** Управляемое открытие пикера (для Escape/back-nav в модалке). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  isMobile?: boolean;
  className?: string;
}

const RAINBOW_RING =
  "conic-gradient(from 0deg, #ff3b30, #ffcc00, #34c759, #0a84ff, #5e5ce6, #af52de, #ff3b30)";

/**
 * Компактная палитра в тулбаре: быстрые пресеты + кнопка-кружок, открывающая
 * кастомный ColorPickerPopover.
 */
export function ColorPalette({
  value,
  opacity = 1,
  recentColors = [],
  onChange,
  onOpacityChange,
  onAddRecent,
  label = "Цвет",
  presets = COLOR_PRESETS,
  open,
  onOpenChange,
  isMobile = false,
  className,
}: ColorPaletteProps) {
  const selected = normalizeHexColor(value) ?? "#ffffff";
  const safeOpacity = normalizeOpacity(opacity);
  const presetsLower = useMemo(
    () => presets.map((p) => normalizeHexColor(p)).filter((p): p is string => p !== null),
    [presets],
  );
  const isPresetSelected = presetsLower.includes(selected);
  const customSelected = !isPresetSelected;

  const [innerOpen, setInnerOpen] = useState(false);
  const isOpen = open ?? innerOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (onOpenChange) onOpenChange(next);
      else setInnerOpen(next);
    },
    [onOpenChange],
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchorRect, setAnchorRect] = useState<{
    left: number;
    top: number;
    bottom: number;
  } | null>(null);

  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      setAnchorRect(null);
      return;
    }
    setAnchorRect({ left: rect.left, top: rect.top, bottom: rect.bottom });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    updateAnchor();
    window.addEventListener("resize", updateAnchor);
    window.addEventListener("scroll", updateAnchor, true);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", updateAnchor);
    vv?.addEventListener("scroll", updateAnchor);
    return () => {
      window.removeEventListener("resize", updateAnchor);
      window.removeEventListener("scroll", updateAnchor, true);
      vv?.removeEventListener("resize", updateAnchor);
      vv?.removeEventListener("scroll", updateAnchor);
    };
  }, [isOpen, updateAnchor]);

  return (
    <div
      role="group"
      aria-label={label}
      className={cn("flex items-center gap-1", className)}
    >
      {presets.map((raw) => {
        const preset = normalizeHexColor(raw);
        if (!preset) return null;
        const active = selected === preset;
        return (
          <button
            key={preset}
            type="button"
            data-color={preset}
            aria-label={`${label}: ${preset}`}
            aria-pressed={active}
            onClick={() => onChange(preset)}
            className={cn(
              "relative w-7 h-7 rounded-full flex items-center justify-center transition-transform duration-150 shrink-0",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
              active ? "scale-105" : "hover:scale-105",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "w-5 h-5 rounded-full border border-white/25 shadow-inner transition-shadow duration-150",
                active && "ring-2 ring-white ring-offset-2 ring-offset-zinc-900",
              )}
              style={{ backgroundColor: hexToRgbaCss(preset, safeOpacity) }}
            />
          </button>
        );
      })}

      <button
        ref={triggerRef}
        type="button"
        data-color-custom
        aria-label={`${label}: открыть выбор цвета`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        title={`${label}: выбрать цвет`}
        onClick={() => setOpen(!isOpen)}
        className={cn(
          "relative w-7 h-7 rounded-full flex items-center justify-center shrink-0",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
          "transition-transform duration-150",
          customSelected || isOpen ? "scale-105" : "hover:scale-105",
        )}
      >
        <span
          aria-hidden
          className="absolute inset-0 rounded-full p-[2px]"
          style={{
            background: RAINBOW_RING,
            boxShadow: customSelected || isOpen ? "0 0 0 2px rgba(255,255,255,0.9)" : undefined,
          }}
        >
          <span
            className="block w-full h-full rounded-full"
            style={{
              backgroundColor: customSelected
                ? hexToRgbaCss(selected, safeOpacity)
                : "#18181b",
            }}
          />
        </span>
        <TbColorPicker
          aria-hidden
          className={cn(
            "relative w-3.5 h-3.5 pointer-events-none",
            customSelected && isLightColor(selected) ? "text-zinc-900" : "text-white",
          )}
          style={{
            filter:
              customSelected && isLightColor(selected)
                ? undefined
                : "drop-shadow(0 1px 1px rgba(0,0,0,0.65))",
          }}
        />
      </button>

      <ColorPickerPopover
        open={isOpen}
        anchorRect={anchorRect}
        triggerRef={triggerRef}
        isMobile={isMobile}
        color={selected}
        opacity={safeOpacity}
        recentColors={recentColors}
        onChange={onChange}
        onOpacityChange={onOpacityChange ?? (() => {})}
        onAddRecent={onAddRecent}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}

/** Светлый ли цвет — чтобы выбрать контрастную иконку пипетки. */
function isLightColor(hex: string): boolean {
  const n = normalizeHexColor(hex);
  if (!n) return false;
  const r = parseInt(n.slice(1, 3), 16);
  const g = parseInt(n.slice(3, 5), 16);
  const b = parseInt(n.slice(5, 7), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 160;
}

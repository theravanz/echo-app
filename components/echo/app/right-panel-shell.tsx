"use client";

import type { ReactNode } from "react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import {
  PROFILE_W,
  rightPanelClassFor,
  type PanelMode,
} from "@/lib/workspace-layout";

interface RightPanelShellProps {
  panelKey: string;
  mode: Exclude<PanelMode, "none">;
  onClose: () => void;
  children: ReactNode;
  /** Полный набор классов режима из `computeWorkspaceLayout`. */
  panelClass?: string;
  /** single-profile / mobile-overlay: выезд на 100% ширины. */
  fullscreen?: boolean;
  /** CSS-ширина колонки в three-columns. */
  widthCss?: string;
}

/**
 * Общий слот правой панели: ширина, позиционирование, границы и анимация.
 * Внутренний визуальный стиль панелей не меняется — только раскладка.
 */
export function RightPanelShell({
  panelKey,
  mode,
  children,
  panelClass,
  fullscreen = false,
  widthCss = PROFILE_W,
}: RightPanelShellProps) {
  const percentSlide = mode === "mobile-overlay" || fullscreen;

  return (
    <motion.aside
      data-panel-key={panelKey}
      initial={
        percentSlide
          ? { x: "100%", opacity: 0 }
          : { x: 100, opacity: 0, filter: "blur(10px)" }
      }
      animate={
        percentSlide
          ? { x: 0, opacity: 1 }
          : { x: 0, opacity: 1, filter: "blur(0px)" }
      }
      exit={
        percentSlide
          ? { x: "100%", opacity: 0 }
          : { x: 100, opacity: 0, filter: "blur(10px)" }
      }
      transition={{ type: "spring", damping: 30, stiffness: 300, mass: 0.8 }}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden",
        panelClass ?? rightPanelClassFor(mode),
      )}
      style={mode === "column" ? { width: widthCss } : undefined}
    >
      {children}
    </motion.aside>
  );
}

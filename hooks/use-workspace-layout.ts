"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  computeWorkspaceLayout,
  type WorkspaceLayout,
} from "@/lib/workspace-layout";

const DEFAULT_WIDTH = 1024;

export interface UseWorkspaceLayoutOptions {
  /** `useIsMobile()` — сохраняет мобильную механику (<768). */
  isMobile: boolean;
  /** Выбран чат/канал или активна лента. */
  hasConversation: boolean;
  /** Открыта правая панель (включая медиапикер). */
  hasRightPanel: boolean;
}

/**
 * Измеряет `clientWidth` корня приложения (`#echo-app-root`) через
 * ResizeObserver и возвращает вычисленную раскладку.
 *
 * Первое измерение выполняется синхронно в `useLayoutEffect` до paint,
 * чтобы при монтировании не мигать неверным режимом.
 */
export function useWorkspaceLayout(
  rootRef: RefObject<HTMLElement | null>,
  { isMobile, hasConversation, hasRightPanel }: UseWorkspaceLayoutOptions,
): WorkspaceLayout {
  const [width, setWidth] = useState<number>(() =>
    typeof window !== "undefined" ? Math.max(0, Math.round(window.innerWidth)) : DEFAULT_WIDTH,
  );
  const widthRef = useRef(width);
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedNodeRef = useRef<HTMLElement | null>(null);

  // Без массива зависимостей: корень появляется только после initState=ready,
  // поэтому эффект должен уметь подхватить узел на любом рендере.
  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node) {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedNodeRef.current = null;
      return;
    }

    const applyWidth = (next: number) => {
      if (!Number.isFinite(next)) return;
      const rounded = Math.max(0, Math.round(next));
      if (rounded === widthRef.current) return;
      widthRef.current = rounded;
      setWidth(rounded);
    };

    applyWidth(node.clientWidth);

    if (observedNodeRef.current !== node) {
      observerRef.current?.disconnect();
      if (typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver(() => applyWidth(node.clientWidth));
        ro.observe(node);
        observerRef.current = ro;
      }
      observedNodeRef.current = node;
    }
  });

  useEffect(
    () => () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedNodeRef.current = null;
    },
    [],
  );

  return useMemo(
    () =>
      computeWorkspaceLayout({
        width,
        isMobile,
        hasConversation,
        hasRightPanel,
      }),
    [width, isMobile, hasConversation, hasRightPanel],
  );
}

"use client";

import { useEffect, useRef } from "react";
import type { DraftSource } from "@/lib/media-drafts";

interface Options {
  enabled: boolean;
  onFiles: (files: File[], source: DraftSource) => void;
}

function withFileName(file: File): File {
  if (file.name && file.name.trim()) return file;
  const extRaw = (file.type.split("/")[1] || "png").split("+")[0].replace("jpeg", "jpg");
  const name = `clipboard-${Date.now()}.${extRaw || "png"}`;
  try {
    return new File([file], name, { type: file.type, lastModified: Date.now() });
  } catch {
    return file;
  }
}

/** Достать из буфера только файлы-изображения (текст не перехватываем). */
export function extractClipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  const seen = new Set<string>();
  const push = (file: File | null | undefined) => {
    if (!file) return;
    const type = (file.type || "").toLowerCase();
    if (!type.startsWith("image/")) return;
    const key = `${type}:${file.size}:${file.lastModified}:${file.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(withFileName(file));
  };

  const items = data.items ? Array.from(data.items) : [];
  for (const item of items) {
    if (item.kind !== "file") continue;
    const type = (item.type || "").toLowerCase();
    if (!type.startsWith("image/")) continue;
    try {
      push(item.getAsFile());
    } catch {
      /* элемент недоступен — попробуем files ниже */
    }
  }
  if (out.length === 0 && data.files) {
    for (const file of Array.from(data.files)) push(file);
  }
  return out;
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  if (el.isContentEditable) return true;
  return Boolean(
    el.closest(
      'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    ),
  );
}

/**
 * Глобальный перехват вставки изображений (Cmd+V / Ctrl+V).
 *
 * Правило: если в буфере есть файл-изображение — перехватываем и отдаём в
 * пайплайн черновиков (даже если фокус в textarea подписи); если только
 * текст — не вмешиваемся, вставка идёт как раньше.
 */
export function useImagePaste({ enabled, onFiles }: Options): void {
  const enabledRef = useRef(enabled);
  const optsRef = useRef({ onFiles });
  const lastPasteAtRef = useRef(0);
  const fallbackInFlightRef = useRef(false);
  enabledRef.current = enabled;
  optsRef.current = { onFiles };

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handlePaste = (e: ClipboardEvent) => {
      if (!enabledRef.current) return;
      const files = extractClipboardImageFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      lastPasteAtRef.current = Date.now();
      optsRef.current.onFiles(files, "paste");
    };

    // Fallback: фокус не в редактируемом элементе и DOM paste не пришёл.
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!enabledRef.current) return;
      if (e.defaultPrevented) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.shiftKey || e.altKey) return;
      if ((e.key || "").toLowerCase() !== "v") return;
      if (isEditableTarget(e.target)) return;
      if (Date.now() - lastPasteAtRef.current < 300) return;
      if (fallbackInFlightRef.current) return;

      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (!clipboard || typeof clipboard.read !== "function") return;

      fallbackInFlightRef.current = true;
      void (async () => {
        try {
          const items = await clipboard.read();
          const files: File[] = [];
          for (const item of items) {
            const type = (item.types || []).find((t) => t.toLowerCase().startsWith("image/"));
            if (!type) continue;
            const blob = await item.getType(type);
            const extRaw = (type.split("/")[1] || "png").split("+")[0].replace("jpeg", "jpg");
            try {
              files.push(
                new File([blob], `clipboard-${Date.now()}-${files.length}.${extRaw || "png"}`, {
                  type,
                }),
              );
            } catch {
              /* ignore */
            }
          }
          if (!files.length) return;
          if (!enabledRef.current) return;
          // Пока читали асинхронный буфер, мог прийти обычный paste — не дублируем.
          if (Date.now() - lastPasteAtRef.current < 300) return;
          lastPasteAtRef.current = Date.now();
          optsRef.current.onFiles(files, "paste");
        } catch {
          /* нет разрешения/буфер пуст/плагин недоступен — тихо игнорируем */
        } finally {
          fallbackInFlightRef.current = false;
        }
      })();
    };

    window.addEventListener("paste", handlePaste, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("paste", handlePaste, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);
}

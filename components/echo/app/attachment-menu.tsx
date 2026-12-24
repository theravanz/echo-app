"use client";

import React, { useEffect, useRef } from "react";
import { TbFile, TbPhoto } from "react-icons/tb";

export interface AttachmentMenuProps {
  open: boolean;
  onClose: (restoreFocus?: boolean) => void;
  onPickMedia: () => void;
  onPickFile: () => void;
  /** Обёртка, внутри которой лежат и триггер (скрепка), и само меню. */
  anchorRef: React.RefObject<HTMLElement | null>;
}

const ITEM_CLASS =
  "w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] font-medium text-zinc-200 hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus-visible:outline-none transition-colors";

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Mac|iPhone|iPad|iPod/.test(ua) && !/Windows|Android/.test(ua);
}

/**
 * Компактный поповер скрепки для desktop (>= 768px):
 * «Фото или видео» → пикер → MediaPreviewModal, «Файл без сжатия» → onSendFile.
 */
export function AttachmentMenu({
  open,
  onClose,
  onPickMedia,
  onPickFile,
  anchorRef,
}: AttachmentMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && anchorRef.current?.contains(target)) return;
      onCloseRef.current(false);
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (target && anchorRef.current?.contains(target)) return;
      onCloseRef.current(false);
    };

    const onWindowBlur = () => onCloseRef.current(false);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current(true);
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const active = document.activeElement;
      if (!active || !anchorRef.current?.contains(active)) return;
      e.preventDefault();
      const items = itemRefs.current.filter(Boolean) as HTMLButtonElement[];
      if (!items.length) return;
      const idx = items.findIndex((el) => el === active);
      const next =
        e.key === "ArrowDown"
          ? (idx + 1) % items.length
          : idx <= 0
            ? items.length - 1
            : idx - 1;
      items[next]?.focus();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [open, anchorRef]);

  if (!open) return null;

  const mac = isMacPlatform();

  return (
    <div className="absolute bottom-full left-0 z-[60] pb-2">
      <div
        ref={menuRef}
        role="menu"
        aria-label="Вложения"
        className="w-60 origin-bottom-left rounded-xl border border-white/10 bg-zinc-900/95 py-1.5 shadow-2xl backdrop-blur-xl animate-in fade-in zoom-in-95 duration-150"
      >
        <button
          ref={(el) => {
            itemRefs.current[0] = el;
          }}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose(false);
            onPickMedia();
          }}
          className={ITEM_CLASS}
        >
          <TbPhoto className="h-4 w-4 shrink-0 text-primary" />
          <span>Фото или видео</span>
        </button>
        <button
          ref={(el) => {
            itemRefs.current[1] = el;
          }}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose(false);
            onPickFile();
          }}
          className={ITEM_CLASS}
        >
          <TbFile className="h-4 w-4 shrink-0 text-zinc-400" />
          <span>Файл без сжатия</span>
        </button>
        <div className="my-1.5 h-px bg-white/[0.08]" />
        <div className="select-none px-3 py-1 text-[11px] text-zinc-500">
          {mac ? "⌘V" : "Ctrl+V"} — вставить фото
        </div>
      </div>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TbX, TbMaximize, TbZoomIn } from "react-icons/tb";
import { cn } from "@/lib/utils";

export interface MediaLightboxProps {
  open: boolean;
  onClose: () => void;
  src: string | null;
  alt?: string;
  caption?: string;
  time?: string;
  status?: string;
  isMe?: boolean;
}

/**
 * Полноэкранный просмотр фото (z-[90], портал).
 * Fit ↔ 1:1, зум колесом/пинчем 1×–5×, drag-pan при зуме, Esc/фон/свайп вниз.
 */
export function MediaLightbox({
  open,
  onClose,
  src,
  alt,
  caption,
  time,
  status,
  isMe,
}: MediaLightboxProps) {
  const [mode, setMode] = useState<"fit" | "actual">("fit");
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean; swipe: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setMode("fit");
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, [open, src]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  const reset = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  if (!open || typeof document === "undefined") return null;

  const effectiveZoom = mode === "actual" ? Math.max(1, zoom) : zoom;

  const onWheel = (e: React.WheelEvent) => {
    if (mode === "actual" && Math.abs(e.deltaY) > 0 && !e.ctrlKey && !e.metaKey) {
      // в режиме 1:1 вертикальный скролл длинных скриншотов — нативно
      return;
    }
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setZoom((z) => Math.min(5, Math.max(1, z * factor)));
    if (zoom <= 1 && effectiveZoom <= 1) setOffset({ x: 0, y: 0 });
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    dragRef.current = {
      x: e.clientX,
      y: e.clientY,
      ox: offset.x,
      oy: offset.y,
      moved: false,
      swipe: mode === "fit" && effectiveZoom <= 1,
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
    if (d.swipe) {
      // свайп вниз при fit — растягиваем/сдвигаем изображение
      if (dy > 0) setOffset({ x: 0, y: dy });
      return;
    }
    if (effectiveZoom > 1 || mode === "actual") {
      setOffset({ x: d.ox + dx, y: d.oy + dy });
    }
  };

  const endDrag = (e: React.PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    if (!d.moved) {
      // клик по фону (не по изображению) закрывает
      if (e.target === rootRef.current) onClose();
      return;
    }
    if (d.swipe) {
      const dy = e.clientY - d.y;
      if (dy > 110) onClose();
      else setOffset({ x: 0, y: 0 });
    }
  };

  const toggleActual = () => {
    setMode((m) => (m === "fit" ? "actual" : "fit"));
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  };

  const onDoubleClick = () => {
    setZoom((z) => (z > 1 ? 1 : 2));
    setOffset({ x: 0, y: 0 });
  };

  const content = (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр фото"
      data-media-lightbox="true"
      className="fixed inset-0 z-[90] bg-black/95 flex items-center justify-center select-none touch-none"
      onWheel={onWheel}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="absolute top-0 inset-x-0 z-20 flex items-center justify-between p-3 pt-[calc(env(safe-area-inset-top)+12px)]">
        <button
          type="button"
          onClick={toggleActual}
          aria-label={mode === "fit" ? "Показать 1:1" : "Вписать в экран"}
          className="h-10 px-3 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-semibold backdrop-blur-md flex items-center gap-1.5"
        >
          {mode === "fit" ? <TbMaximize className="w-4 h-4" /> : <TbZoomIn className="w-4 h-4" />}
          {mode === "fit" ? "1:1" : "Fit"}
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть"
          className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center backdrop-blur-md"
        >
          <TbX className="w-5 h-5" />
        </button>
      </div>

      <div
        className={cn(
          "relative w-full h-full flex items-center justify-center",
          mode === "actual" ? "overflow-auto" : "overflow-hidden",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
      >
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={alt || "Фото"}
            draggable={false}
            className={cn(
              "select-none will-change-transform",
              mode === "actual"
                ? "max-w-none max-h-none w-auto h-auto object-contain cursor-grab active:cursor-grabbing"
                : "max-w-full max-h-full object-contain",
            )}
            style={
              mode === "actual"
                ? {
                    minWidth: "100%",
                    maxHeight: "none",
                    transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
                    transformOrigin: "center top",
                    margin: "auto",
                  }
                : {
                    transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
                    transition: dragRef.current ? "none" : "transform 160ms ease-out",
                  }
            }
          />
        ) : (
          <div className="text-sm text-white/60">Изображение ещё загружается…</div>
        )}
      </div>

      {(caption || time) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/85 via-black/40 to-transparent px-4 pb-[calc(env(safe-area-inset-bottom)+16px)] pt-14">
          {caption && (
            <p className="max-w-3xl mx-auto text-[15px] leading-snug text-white whitespace-pre-wrap break-words">
              {caption}
            </p>
          )}
          <div className="max-w-3xl mx-auto mt-1 flex items-center gap-1.5 text-[11px] text-white/70 tabular-nums">
            {time && <span>{time}</span>}
            {isMe && status && <span>{status === "read" || status === "delivered" ? "✓✓" : "✓"}</span>}
          </div>
        </div>
      )}
    </div>
  );

  return createPortal(content, document.body);
}

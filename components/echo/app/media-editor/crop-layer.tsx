"use client";

import React, { useRef } from "react";
import { normalizeCrop, type NormalizedRect } from "@/lib/image-edit";

type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move";

export function CropLayer({
  crop,
  onChange,
  readOnly = false,
}: {
  crop: NormalizedRect | null;
  onChange: (rect: NormalizedRect) => void;
  /** Только затемнение вне области кропа (например, поверх инструмента «Текст»). */
  readOnly?: boolean;
}) {
  const rect = normalizeCrop(crop);
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ handle: Handle; startX: number; startY: number; orig: NormalizedRect } | null>(null);

  const onPointerDown = (handle: Handle) => (e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    dragRef.current = { handle, startX: e.clientX, startY: e.clientY, orig: rect };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    const root = rootRef.current;
    if (!d || !root) return;
    const box = root.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const dx = (e.clientX - d.startX) / box.width;
    const dy = (e.clientY - d.startY) / box.height;
    const min = 0.04;
    let { x, y, w, h } = d.orig;
    const hd = d.handle;
    if (hd === "move") {
      x = Math.min(1 - w, Math.max(0, x + dx));
      y = Math.min(1 - h, Math.max(0, y + dy));
    } else {
      let x2 = x + w;
      let y2 = y + h;
      if (hd.includes("w")) x = Math.min(x2 - min, Math.max(0, x + dx));
      if (hd.includes("e")) x2 = Math.max(x + min, Math.min(1, x2 + dx));
      if (hd.includes("n")) y = Math.min(y2 - min, Math.max(0, y + dy));
      if (hd.includes("s")) y2 = Math.max(y + min, Math.min(1, y2 + dy));
      w = x2 - x;
      h = y2 - y;
    }
    onChange(normalizeCrop({ x, y, w, h }, min));
  };

  const end = () => {
    dragRef.current = null;
  };

  const handles: Array<{ id: Handle; className: string }> = [
    { id: "nw", className: "left-0 top-0 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize" },
    { id: "n", className: "left-1/2 top-0 -translate-x-1/2 -translate-y-1/2 cursor-ns-resize" },
    { id: "ne", className: "right-0 top-0 translate-x-1/2 -translate-y-1/2 cursor-nesw-resize" },
    { id: "e", className: "right-0 top-1/2 translate-x-1/2 -translate-y-1/2 cursor-ew-resize" },
    { id: "se", className: "right-0 bottom-0 translate-x-1/2 translate-y-1/2 cursor-nwse-resize" },
    { id: "s", className: "left-1/2 bottom-0 -translate-x-1/2 translate-y-1/2 cursor-ns-resize" },
    { id: "sw", className: "left-0 bottom-0 -translate-x-1/2 translate-y-1/2 cursor-nesw-resize" },
    { id: "w", className: "left-0 top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize" },
  ];

  if (readOnly) {
    return (
      <div aria-hidden data-crop-overlay className="absolute inset-0 z-20 pointer-events-none">
        <div
          className="absolute border border-white/90 shadow-[0_0_0_9999px_rgba(0,0,0,0.55)]"
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.w * 100}%`,
            height: `${rect.h * 100}%`,
          }}
        />
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-20 touch-none"
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <div className="absolute inset-0 bg-black/55 pointer-events-none" />
      <div
        className="absolute border border-white/90 shadow-[0_0_0_9999px_rgba(0,0,0,0.55)] cursor-move"
        style={{
          left: `${rect.x * 100}%`,
          top: `${rect.y * 100}%`,
          width: `${rect.w * 100}%`,
          height: `${rect.h * 100}%`,
        }}
        onPointerDown={onPointerDown("move")}
      >
        {/* сетка 3×3 */}
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/30" />
          <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/30" />
          <div className="absolute top-1/3 left-0 right-0 h-px bg-white/30" />
          <div className="absolute top-2/3 left-0 right-0 h-px bg-white/30" />
        </div>
        {handles.map((h) => (
          <div
            key={h.id}
            onPointerDown={onPointerDown(h.id)}
            className={`absolute w-3.5 h-3.5 rounded-full bg-white border border-black/30 ${h.className}`}
          />
        ))}
      </div>
    </div>
  );
}

"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DraftMedia } from "@/lib/media-drafts";
import type { EditState, NormalizedRect } from "@/lib/image-edit";
import { CropLayer } from "./crop-layer";
import { BrushLayer } from "./brush-layer";

export function EditorStage({
  draft,
  edit,
  activeTool,
  brushMode,
  color,
  brushSize,
  onEditChange,
}: {
  draft: DraftMedia;
  edit: EditState;
  activeTool: "none" | "crop" | "draw" | "blur";
  brushMode: "draw" | "blur";
  color: string;
  brushSize: number;
  onEditChange: (updater: (prev: EditState) => EditState) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setBox({ w: r.width, h: r.height });
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rotation = edit.rotation;
  const swapped = rotation === 90 || rotation === 270;
  const baseW = draft.width > 0 ? draft.width : 4;
  const baseH = draft.height > 0 ? draft.height : 3;
  const rotatedW = swapped ? baseH : baseW;
  const rotatedH = swapped ? baseW : baseH;

  const display = useMemo(() => {
    if (box.w <= 0 || box.h <= 0) return { w: 0, h: 0 };
    const scale = Math.min(box.w / rotatedW, box.h / rotatedH, 4);
    return { w: Math.max(1, rotatedW * scale), h: Math.max(1, rotatedH * scale) };
  }, [box.w, box.h, rotatedW, rotatedH]);

  const imageStyle: React.CSSProperties = {
    transform: `rotate(${rotation}deg)`,
  };

  const tool = activeTool === "crop" ? "crop" : activeTool === "draw" || activeTool === "blur" ? brushMode : "none";

  return (
    <div ref={stageRef} className="relative w-full h-full flex items-center justify-center overflow-hidden">
      {draft.kind === "video" ? (
        <div
          className="relative rounded-lg overflow-hidden bg-black"
          style={{ width: display.w || undefined, height: display.h || undefined, maxWidth: "100%", maxHeight: "100%" }}
        >
          <video
            src={draft.previewUrl}
            preload="metadata"
            muted
            playsInline
            className="w-full h-full object-contain pointer-events-none"
          />
          <div className="absolute inset-0 flex items-center justify-center bg-black/25">
            <div className="w-12 h-12 rounded-full bg-white/90 flex items-center justify-center text-black text-lg">▶</div>
          </div>
          {draft.durationMs ? (
            <span className="absolute bottom-2 right-2 text-[11px] px-1.5 py-0.5 rounded bg-black/60 text-white tabular-nums">
              {Math.floor(draft.durationMs / 60000)}:{String(Math.floor((draft.durationMs % 60000) / 1000)).padStart(2, "0")}
            </span>
          ) : null}
        </div>
      ) : display.w > 0 ? (
        <div
          className="relative shrink-0 select-none"
          style={{ width: display.w, height: display.h }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={draft.previewUrl}
            alt={draft.fileName}
            draggable={false}
            className="absolute inset-0 w-full h-full object-contain pointer-events-none select-none"
            style={imageStyle}
          />

          {activeTool === "crop" && (
            <CropLayer
              crop={edit.crop}
              onChange={(rect: NormalizedRect) =>
                onEditChange((prev) => ({ ...prev, crop: rect }))
              }
            />
          )}

          {(activeTool === "draw" || activeTool === "blur") && (
            <BrushLayer
              ops={edit.ops}
              mode={brushMode}
              color={color}
              brushSize={brushSize}
              active={tool === "draw" || tool === "blur"}
              widthPx={display.w}
              onCommit={(op) =>
                onEditChange((prev) => ({ ...prev, ops: [...prev.ops, op] }))
              }
            />
          )}
        </div>
      ) : null}
    </div>
  );
}

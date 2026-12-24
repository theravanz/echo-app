"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DraftMedia } from "@/lib/media-drafts";
import {
  appendEditOp,
  computeStageRect,
  isBlurStrokeCovered,
  type EditState,
  type NormalizedRect,
  type TextOpPatch,
} from "@/lib/image-edit";
import { CropLayer } from "./crop-layer";
import { BrushLayer } from "./brush-layer";
import { PreviewCanvas, type PreviewCanvasHandle } from "./preview-canvas";
import { TextLayer } from "./text-layer";

export type EditorStageTool = "none" | "crop" | "draw" | "blur" | "text";

export function EditorStage({
  draft,
  edit,
  activeTool,
  brushMode,
  color,
  opacity = 1,
  brushSize,
  selectedTextId,
  editingTextId,
  onSelectText,
  onStartEditText,
  onFinishEditText,
  onCreateText,
  onUpdateText,
  onEditChange,
}: {
  draft: DraftMedia;
  edit: EditState;
  activeTool: EditorStageTool;
  brushMode: "draw" | "blur";
  color: string;
  opacity?: number;
  brushSize: number;
  selectedTextId: string | null;
  editingTextId: string | null;
  onSelectText: (id: string | null) => void;
  onStartEditText: (id: string) => void;
  onFinishEditText: (id?: string) => void;
  onCreateText: (x: number, y: number) => void;
  onUpdateText: (id: string, patch: TextOpPatch) => void;
  onEditChange: (updater: (prev: EditState) => EditState) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<PreviewCanvasHandle>(null);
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
  const baseW = draft.width > 0 ? draft.width : 4;
  const baseH = draft.height > 0 ? draft.height : 3;

  // Единая геометрия stage для изображения, оверлеев и координат кисти:
  // прямоугольник уже повёрнутого изображения (без независимых CSS-трансформаций).
  const stageRect = useMemo(
    () => computeStageRect({ w: box.w, h: box.h }, { w: baseW, h: baseH }, rotation),
    [box.w, box.h, baseW, baseH, rotation],
  );

  const getSnapshot = useCallback(
    () => previewRef.current?.getBlurSource() ?? previewRef.current?.getCanvas() ?? null,
    [],
  );

  const rectStyle: React.CSSProperties = {
    left: stageRect.x,
    top: stageRect.y,
    width: stageRect.w,
    height: stageRect.h,
  };

  return (
    <div ref={stageRef} className="relative w-full h-full overflow-hidden">
      {draft.kind === "video" ? (
        stageRect.w > 0 && (
          <div
            className="absolute rounded-lg overflow-hidden bg-black"
            style={rectStyle}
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
        )
      ) : stageRect.w > 0 ? (
        <div className="absolute shrink-0 select-none" style={rectStyle}>
          {/* Изображение + постоянный слой сохранённых правок: всегда смонтирован. */}
          <PreviewCanvas
            ref={previewRef}
            url={draft.previewUrl}
            imageWidth={baseW}
            imageHeight={baseH}
            edit={edit}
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
              mode={brushMode}
              color={color}
              opacity={opacity}
              brushSize={brushSize}
              stageWidth={stageRect.w}
              active
              getSnapshot={getSnapshot}
              onCommit={(op) =>
                onEditChange((prev) => {
                  // Повторный проход blur строго поверх уже заблюренной области
                  // (без промежуточных draw) не создаёт холостой шаг Undo.
                  if (
                    op.kind === "blur" &&
                    isBlurStrokeCovered(
                      prev.ops,
                      op.points,
                      op.radiusNorm,
                      stageRect.w > 0 ? stageRect.h / stageRect.w : 1,
                    )
                  ) {
                    return prev;
                  }
                  return { ...prev, ops: appendEditOp(prev.ops, op) };
                })
              }
            />
          )}

          {activeTool === "text" && edit.crop && (
            <CropLayer crop={edit.crop} onChange={() => {}} readOnly />
          )}

          {activeTool === "text" && (
            <TextLayer
              ops={edit.ops}
              stageWidth={stageRect.w}
              stageHeight={stageRect.h}
              selectedId={selectedTextId}
              editingId={editingTextId}
              onSelect={onSelectText}
              onStartEdit={onStartEditText}
              onFinishEdit={onFinishEditText}
              onCreate={onCreateText}
              onUpdate={onUpdateText}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}

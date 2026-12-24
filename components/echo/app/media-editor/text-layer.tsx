"use client";

import React, { useLayoutEffect, useRef } from "react";
import {
  clientToNormalized,
  computeTextLayout,
  normalizeTextFontSize,
  TEXT_DEFAULT_TEXT,
  TEXT_FONT_STACK,
  TEXT_FONT_WEIGHT,
  TEXT_MAX_LENGTH,
  textFontCss,
  type EditOp,
  type TextBlockLayout,
  type TextEditOp,
  type TextOpPatch,
} from "@/lib/image-edit";
import { cn } from "@/lib/utils";

export interface TextLayerProps {
  ops: EditOp[];
  stageWidth: number;
  stageHeight: number;
  selectedId: string | null;
  editingId: string | null;
  onSelect: (id: string | null) => void;
  onStartEdit: (id: string) => void;
  onFinishEdit: (id?: string) => void;
  onCreate: (x: number, y: number) => void;
  onUpdate: (id: string, patch: TextOpPatch) => void;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/**
 * Интерактивный слой инструмента «Текст».
 * Глифы и подложки рисует PreviewCanvas тем же ядром, что и экспорт;
 * здесь только hit-зоны блоков, рамка выделения, ручка масштаба и
 * прозрачная textarea для ввода/каретки.
 */
export function TextLayer({
  ops,
  stageWidth,
  stageHeight,
  selectedId,
  editingId,
  onSelect,
  onStartEdit,
  onFinishEdit,
  onCreate,
  onUpdate,
}: TextLayerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const measureCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  const dragRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const scaleRef = useRef<{
    id: string;
    pointerId: number;
    centerX: number;
    centerY: number;
    startDist: number;
    startFont: number;
  } | null>(null);

  const textOps = ops.filter((op): op is TextEditOp => op.kind === "text");

  const getMeasureCtx = (): CanvasRenderingContext2D | null => {
    if (measureCtxRef.current) return measureCtxRef.current;
    if (typeof document === "undefined") return null;
    try {
      const canvas = document.createElement("canvas");
      measureCtxRef.current = canvas.getContext("2d");
    } catch {
      measureCtxRef.current = null;
    }
    return measureCtxRef.current;
  };

  const layoutFor = (op: TextEditOp): TextBlockLayout => {
    const ctx = getMeasureCtx();
    const fontSizePx = Math.max(
      1,
      normalizeTextFontSize(op.fontSizeNorm) * Math.max(1, stageWidth),
    );
    const font = textFontCss(fontSizePx);
    if (ctx) {
      ctx.font = font;
      return computeTextLayout(op, stageWidth, stageHeight, (line) => {
        try {
          ctx.font = font;
          return ctx.measureText(line).width;
        } catch {
          return line.length * fontSizePx * 0.6;
        }
      });
    }
    return computeTextLayout(op, stageWidth, stageHeight, (line) => line.length * fontSizePx * 0.6);
  };

  // Фокус и каретка при открытии редактирования: новый блок с дефолтным
  // текстом выделяется целиком, существующий — ставит курсор в конец.
  useLayoutEffect(() => {
    if (!editingId) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (el.value === TEXT_DEFAULT_TEXT) {
      el.select();
    } else {
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        /* ignore */
      }
    }
  }, [editingId]);

  const onRootPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    const point = clientToNormalized(e.clientX, e.clientY, rect);
    if (!point) return;
    e.preventDefault();
    e.stopPropagation();
    onFinishEdit();
    onCreate(point.x, point.y);
  };

  const onBlockPointerDown = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    e.preventDefault();
    onFinishEdit();
    onSelect(op.id);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    dragRef.current = {
      id: op.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: op.x,
      origY: op.y,
      moved: false,
    };
  };

  const onBlockPointerMove = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== op.id || drag.pointerId !== e.pointerId) return;
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    onUpdate(op.id, {
      x: clamp01(drag.origX + dx / rect.width),
      y: clamp01(drag.origY + dy / rect.height),
    });
  };

  const onBlockPointerUp = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== op.id || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!drag.moved) onStartEdit(op.id);
  };

  const onBlockPointerCancel = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    const drag = dragRef.current;
    if (drag && drag.id === op.id && drag.pointerId === e.pointerId) dragRef.current = null;
  };

  const onHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    e.preventDefault();
    onFinishEdit();
    onSelect(op.id);
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const centerX = rect.left + op.x * rect.width;
    const centerY = rect.top + op.y * rect.height;
    const startDist = Math.max(1, Math.hypot(e.clientX - centerX, e.clientY - centerY));
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    scaleRef.current = {
      id: op.id,
      pointerId: e.pointerId,
      centerX,
      centerY,
      startDist,
      startFont: normalizeTextFontSize(op.fontSizeNorm),
    };
  };

  const onHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    const scale = scaleRef.current;
    if (!scale || scale.id !== op.id || scale.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const dist = Math.hypot(e.clientX - scale.centerX, e.clientY - scale.centerY);
    const next = normalizeTextFontSize(scale.startFont * (dist / scale.startDist));
    onUpdate(op.id, { fontSizeNorm: next });
  };

  const onHandlePointerUp = (e: React.PointerEvent<HTMLDivElement>, op: TextEditOp) => {
    const scale = scaleRef.current;
    if (!scale || scale.id !== op.id || scale.pointerId !== e.pointerId) return;
    scaleRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  return (
    <div
      ref={rootRef}
      data-text-layer
      aria-label="Текстовый слой"
      className="absolute inset-0 z-30 select-none"
      style={{ touchAction: "none" }}
      onPointerDown={onRootPointerDown}
    >
      {textOps.map((op) => {
        const layout = layoutFor(op);
        const selected = op.id === selectedId;
        const editing = op.id === editingId;
        const box = layout.inputBox;
        return (
          <div
            key={op.id}
            data-text-op={op.id}
            aria-label={`Текстовый блок: ${op.text || "пустой"}`}
            aria-selected={selected}
            className={cn(
              "absolute",
              selected ? "cursor-move" : "cursor-pointer",
            )}
            style={{
              left: box.x,
              top: box.y,
              width: box.w,
              height: box.h,
              touchAction: "none",
            }}
            onPointerDown={(e) => onBlockPointerDown(e, op)}
            onPointerMove={(e) => onBlockPointerMove(e, op)}
            onPointerUp={(e) => onBlockPointerUp(e, op)}
            onPointerCancel={(e) => onBlockPointerCancel(e, op)}
          >
            {selected && (
              <div
                aria-hidden
                className="pointer-events-none absolute -inset-[3px] rounded-md border-2 border-primary shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
              />
            )}

            {editing && (
              <textarea
                ref={textareaRef}
                value={op.text}
                maxLength={TEXT_MAX_LENGTH}
                rows={Math.max(1, layout.lines.length)}
                wrap="soft"
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                aria-label="Текст на фото"
                placeholder=""
                onChange={(e) => onUpdate(op.id, { text: e.target.value })}
                onBlur={() => onFinishEdit(op.id)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") {
                    e.preventDefault();
                    onFinishEdit(op.id);
                  } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    onFinishEdit(op.id);
                  }
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className="absolute inset-0 w-full h-full resize-none border-0 outline-none bg-transparent text-center selection:bg-primary/40"
                style={{
                  fontFamily: TEXT_FONT_STACK,
                  fontSize: layout.fontSizePx,
                  fontWeight: TEXT_FONT_WEIGHT,
                  lineHeight: `${layout.lineHeightPx}px`,
                  padding: `${layout.padYPx}px ${layout.padXPx}px`,
                  color: "transparent",
                  WebkitTextFillColor: "transparent",
                  caretColor: op.color || "#ffffff",
                  touchAction: "auto",
                  overflow: "hidden",
                }}
              />
            )}

            {selected && (
              <div
                role="button"
                tabIndex={-1}
                aria-label="Изменить размер текста"
                title="Потяните, чтобы изменить размер"
                onPointerDown={(e) => onHandlePointerDown(e, op)}
                onPointerMove={(e) => onHandlePointerMove(e, op)}
                onPointerUp={(e) => onHandlePointerUp(e, op)}
                onPointerCancel={(e) => onHandlePointerUp(e, op)}
                className="absolute -right-2.5 -bottom-2.5 w-5 h-5 rounded-full bg-primary border-2 border-white shadow-md cursor-nwse-resize flex items-center justify-center touch-none"
                style={{ touchAction: "none" }}
              >
                <span aria-hidden className="block w-1.5 h-1.5 rounded-full bg-white/90" />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

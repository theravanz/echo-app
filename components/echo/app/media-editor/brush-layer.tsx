"use client";

import React, { useEffect, useRef } from "react";
import {
  appendStrokePoint,
  clientToNormalized,
  makeEditOpId,
  normalizeStrokePoint,
  strokePointDistance,
  type EditOp,
  type StrokePoint,
} from "@/lib/image-edit";
import { buildBlurCanvas, buildBlurMask } from "@/lib/image-edit-renderer";

type StrokeConfig =
  | { mode: "draw"; color: string; opacity: number; widthNorm: number; radiusNorm: number }
  | { mode: "blur"; color: string; opacity: number; widthNorm: number; radiusNorm: number };

/**
 * Интерактивный слой активной кисти. Рисует ТОЛЬКО текущий (live) штрих:
 * сохранённые ops всегда отображает PreviewCanvas, поэтому рисунок не пропадает
 * после «Готово» и в crop-режиме.
 */
export function BrushLayer({
  mode,
  color,
  opacity = 1,
  brushSize,
  stageWidth,
  active,
  getSnapshot,
  onCommit,
}: {
  mode: "draw" | "blur";
  color: string;
  /** Прозрачность кисти 0.1..1 (для Draw; blur всегда непрозрачный). */
  opacity?: number;
  brushSize: number;
  /** CSS-ширина области изображения (для перевода толщины в normalized). */
  stageWidth: number;
  active: boolean;
  /** Снимок текущего состояния (изображение + сохранённые ops) для live-blur. */
  getSnapshot: () => HTMLCanvasElement | null;
  onCommit: (op: EditOp) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const drawingRef = useRef(false);
  const pointsRef = useRef<StrokePoint[]>([]);
  const rafRef = useRef<number | null>(null);
  const renderedCountRef = useRef(0);
  const configRef = useRef<StrokeConfig | null>(null);
  const rectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const blurredSnapshotRef = useRef<HTMLCanvasElement | null>(null);

  const syncCanvasSize = () => {
    const canvas = canvasRef.current;
    const root = rootRef.current;
    if (!canvas || !root) return false;
    const box = root.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const maxSide = 2048;
    let w = box.width * dpr;
    let h = box.height * dpr;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      renderedCountRef.current = 0;
    }
    return true;
  };

  const clearLive = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  };

  const renderFrame = () => {
    rafRef.current = null;
    if (!syncCanvasSize()) return;
    const canvas = canvasRef.current;
    const cfg = configRef.current;
    const pts = pointsRef.current;
    if (!canvas || !cfg || pts.length === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;

    if (cfg.mode === "draw") {
      // Инкрементально: уже нарисованное не перерисовываем, только новые сегменты.
      ctx.save();
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = cfg.color;
      ctx.fillStyle = cfg.color;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      const lineWidth = Math.max(1, cfg.widthNorm * w);
      ctx.lineWidth = lineWidth;
      let idx = renderedCountRef.current;
      if (idx === 0) {
        const p0 = pts[0];
        ctx.beginPath();
        ctx.arc(p0.x * w, p0.y * h, lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
        idx = 1;
      }
      if (pts.length > idx) {
        const start = Math.max(0, idx - 1);
        ctx.beginPath();
        ctx.moveTo(pts[start].x * w, pts[start].y * h);
        for (let i = idx; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * w, pts[i].y * h);
        }
        ctx.stroke();
        idx = pts.length;
      }
      renderedCountRef.current = idx;
      ctx.restore();
      return;
    }

    // Live-blur: кешированный размытый снимок + маска только активного штриха.
    const blurred = blurredSnapshotRef.current;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, w, h);
    if (blurred) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(blurred, 0, 0, w, h);
      const mask = buildBlurMask(w, h, pts, cfg.radiusNorm * w);
      ctx.globalCompositeOperation = "destination-in";
      ctx.drawImage(mask, 0, 0, mask.width, mask.height, 0, 0, w, h);
    }
    ctx.restore();
  };

  const scheduleFrame = () => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      renderFrame();
    });
  };

  useEffect(() => {
    syncCanvasSize();
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const hadPoints = pointsRef.current.length > 0;
      syncCanvasSize();
      if (hadPoints) {
        renderedCountRef.current = 0;
        if (configRef.current?.mode === "draw") clearLive();
        scheduleFrame();
      }
    });
    ro.observe(root);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (!active) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    const root = rootRef.current;
    if (!root) return;
    const box = root.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const p = clientToNormalized(e.clientX, e.clientY, box);
    if (!p) return;

    const norm = Math.max(0.002, brushSize / Math.max(1, stageWidth || box.width));
    const safeOpacity = Number.isFinite(opacity) ? Math.min(1, Math.max(0.1, opacity)) : 1;
    const cfg: StrokeConfig = {
      mode,
      color,
      opacity: mode === "draw" ? safeOpacity : 1,
      widthNorm: norm,
      radiusNorm: Math.max(0.01, norm * 2),
    };
    configRef.current = cfg;
    rectRef.current = { left: box.left, top: box.top, width: box.width, height: box.height };
    pointsRef.current = [p];
    renderedCountRef.current = 0;
    drawingRef.current = true;

    syncCanvasSize();
    clearLive();
    // Live-штрих рисуем непрозрачным цветом на отдельном canvas, а alpha
    // применяем всей плоскости через CSS opacity — так пересечения сегментов
    // не темнеют от повторного наложения, а превью совпадает с экспортом.
    if (canvasRef.current) {
      canvasRef.current.style.opacity = cfg.mode === "draw" ? String(cfg.opacity) : "1";
    }
    if (mode === "blur") {
      // Тот же buildBlurCanvas и тот же коэффициент, что в превью/экспорте.
      // Источник — blurSource без blur-эффекта, поэтому повторные мазки
      // проявляют идентичные пиксели без накопления.
      const snapshot = getSnapshot();
      blurredSnapshotRef.current = snapshot ? buildBlurCanvas(snapshot) : null;
    } else {
      blurredSnapshotRef.current = null;
    }
    scheduleFrame();
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!active || !drawingRef.current) return;
    e.stopPropagation();
    const native = e.nativeEvent as PointerEvent;
    let events: PointerEvent[] = [];
    try {
      if (typeof native.getCoalescedEvents === "function") {
        events = native.getCoalescedEvents();
      }
    } catch {
      events = [];
    }
    if (!events || events.length === 0) events = [native];

    const rect = rectRef.current ?? rootRef.current?.getBoundingClientRect() ?? null;
    if (!rect) return;
    let changed = false;
    for (const ev of events) {
      const p = clientToNormalized(ev.clientX, ev.clientY, rect);
      if (p && appendStrokePoint(pointsRef.current, p)) changed = true;
    }
    if (changed) scheduleFrame();
  };

  const finish = (e: React.PointerEvent) => {
    if (!active || !drawingRef.current) return;
    const cfg = configRef.current;
    const rect = rectRef.current ?? rootRef.current?.getBoundingClientRect() ?? null;

    // Учитываем последнюю позицию pointerup, чтобы не потерять хвост штриха.
    if (e.type === "pointerup" && rect) {
      const tail = clientToNormalized(e.clientX, e.clientY, rect);
      if (tail) {
        const last = pointsRef.current[pointsRef.current.length - 1];
        const normalizedTail = normalizeStrokePoint(tail);
        if (!last || strokePointDistance(last, normalizedTail) > 1e-6) {
          pointsRef.current.push(normalizedTail);
        }
      }
    }

    drawingRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const pts = pointsRef.current;
    pointsRef.current = [];
    renderedCountRef.current = 0;
    configRef.current = null;
    rectRef.current = null;
    blurredSnapshotRef.current = null;
    if (canvasRef.current) canvasRef.current.style.opacity = "1";

    if (!cfg || pts.length === 0) {
      clearLive();
      return;
    }

    clearLive();
    if (cfg.mode === "draw") {
      onCommit({
        id: makeEditOpId(),
        kind: "draw",
        points: pts,
        color: cfg.color,
        widthNorm: cfg.widthNorm,
        opacity: cfg.opacity,
      });
    } else {
      onCommit({
        id: makeEditOpId(),
        kind: "blur",
        points: pts,
        radiusNorm: cfg.radiusNorm,
      });
    }
  };

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-30"
      style={{ touchAction: active ? "none" : "auto", pointerEvents: active ? "auto" : "none" }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
    >
      <canvas ref={canvasRef} className="w-full h-full pointer-events-none" />
    </div>
  );
}

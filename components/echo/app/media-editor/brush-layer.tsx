"use client";

import React, { useEffect, useRef, useState } from "react";
import type { EditOp, StrokePoint } from "@/lib/image-edit";

export function BrushLayer({
  ops,
  mode,
  color,
  brushSize,
  active,
  onCommit,
  widthPx,
}: {
  ops: EditOp[];
  mode: "draw" | "blur";
  color: string;
  brushSize: number;
  active: boolean;
  onCommit: (op: EditOp) => void;
  widthPx: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const drawingRef = useRef(false);
  const strokeRef = useRef<StrokePoint[]>([]);
  const [live, setLive] = useState<StrokePoint[]>([]);

  const redraw = (livePts: StrokePoint[]) => {
    const canvas = canvasRef.current;
    const root = rootRef.current;
    if (!canvas || !root) return;
    const box = root.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width));
    const h = Math.max(1, Math.round(box.height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    const baseW = widthPx > 0 ? widthPx : w;

    const paint = (op: EditOp, lw: number[]) => {
      if (op.kind === "draw") {
        ctx.save();
        ctx.strokeStyle = op.color;
        ctx.fillStyle = op.color;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(1, op.widthNorm * baseW);
        const pts = op.points.map((p) => ({ x: p.x * w, y: p.y * h }));
        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0].x, pts[0].y, ctx.lineWidth / 2, 0, Math.PI * 2);
          ctx.fill();
        } else if (pts.length > 1) {
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        const r = Math.max(2, op.radiusNorm * baseW);
        ctx.save();
        for (const p of op.points) {
          const cx = p.x * w;
          const cy = p.y * h;
          const g = ctx.createRadialGradient(cx, cy, r * 0.2, cx, cy, r);
          g.addColorStop(0, "rgba(255,255,255,0.35)");
          g.addColorStop(1, "rgba(255,255,255,0)");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    };

    for (const op of ops) paint(op, []);
    if (livePts.length > 0) {
      const widthNorm = baseW > 0 ? brushSize / baseW : 0.02;
      if (mode === "draw") {
        paint({ kind: "draw", points: livePts, color, widthNorm }, []);
      } else {
        paint({ kind: "blur", points: livePts, radiusNorm: widthNorm }, []);
      }
    }
  };

  useEffect(() => {
    redraw(live);
  }, [ops, live, color, brushSize, mode]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => redraw(strokeRef.current));
    ro.observe(root);
    return () => ro.disconnect();
  }, []);

  const pointFrom = (e: React.PointerEvent): StrokePoint | null => {
    const root = rootRef.current;
    if (!root) return null;
    const box = root.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (e.clientY - box.top) / box.height)),
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!active) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    const p = pointFrom(e);
    if (!p) return;
    drawingRef.current = true;
    strokeRef.current = [p];
    setLive([p]);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!active || !drawingRef.current) return;
    const p = pointFrom(e);
    if (!p) return;
    strokeRef.current = [...strokeRef.current, p];
    const pts = strokeRef.current;
    setLive(pts.length > 240 ? pts.slice(pts.length - 240) : pts);
  };

  const finish = (e: React.PointerEvent) => {
    if (!active || !drawingRef.current) return;
    drawingRef.current = false;
    const pts = strokeRef.current;
    strokeRef.current = [];
    setLive([]);
    if (pts.length === 0) return;
    const box = rootRef.current?.getBoundingClientRect();
    const nodeWidth = widthPx > 0 ? widthPx : box?.width ?? 1;
    const norm = Math.max(0.002, brushSize / Math.max(1, nodeWidth));
    if (mode === "draw") {
      onCommit({ kind: "draw", points: pts, color, widthNorm: norm });
    } else {
      onCommit({ kind: "blur", points: pts, radiusNorm: Math.max(0.01, norm * 2) });
    }
  };

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-20"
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

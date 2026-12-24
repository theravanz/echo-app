"use client";

import React, { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { previewSize, type EditState } from "@/lib/image-edit";
import { renderEditState } from "@/lib/image-edit-renderer";

const PREVIEW_MAX_SIDE = 1600;

export interface PreviewCanvasHandle {
  /** Текущий отрендеренный снимок (изображение + сохранённые ops). */
  getCanvas: () => HTMLCanvasElement | null;
  /** Снимок без blur-эффекта (база + draw-ops) — источник для blurredSnapshot. */
  getBlurSource: () => HTMLCanvasElement | null;
}

/**
 * Постоянный слой правок: изображение после поворота + все сохранённые ops.
 * Рендерится тем же ядром, что и экспорт, и не размонтируется при смене инструмента.
 */
export const PreviewCanvas = forwardRef<
  PreviewCanvasHandle,
  {
    url: string;
    imageWidth: number;
    imageHeight: number;
    edit: Pick<EditState, "rotation" | "ops">;
  }
>(function PreviewCanvas({ url, imageWidth, imageHeight, edit }, ref) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const blurSourceRef = useRef<HTMLCanvasElement | null>(null);
  const [loadedVersion, setLoadedVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (cancelled) return;
      imageRef.current = img;
      setLoadedVersion((v) => v + 1);
    };
    img.onerror = () => {
      if (cancelled) return;
      imageRef.current = null;
      setLoadedVersion((v) => v + 1);
    };
    img.src = url;
    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
      if (imageRef.current === img) imageRef.current = null;
    };
  }, [url]);

  const size = useMemo(
    () => previewSize({ w: imageWidth, h: imageHeight }, edit.rotation, PREVIEW_MAX_SIDE),
    [imageWidth, imageHeight, edit.rotation],
  );

  useImperativeHandle(ref, () => ({
    getCanvas: () => canvasRef.current,
    getBlurSource: () => blurSourceRef.current,
  }), []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const img = imageRef.current;
    if (!canvas || !img) {
      blurSourceRef.current = null;
      return;
    }
    const rendered = renderEditState(
      img,
      imageWidth,
      imageHeight,
      { rotation: edit.rotation, ops: edit.ops },
      size.w,
      size.h,
    );
    blurSourceRef.current = rendered.blurSource;
    const out = rendered.canvas;
    if (canvas.width !== out.width) canvas.width = out.width;
    if (canvas.height !== out.height) canvas.height = out.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(out, 0, 0);
  }, [loadedVersion, imageWidth, imageHeight, edit.rotation, edit.ops, size.w, size.h]);

  return (
    <canvas
      ref={canvasRef}
      width={size.w}
      height={size.h}
      className="absolute inset-0 z-10 w-full h-full pointer-events-none select-none"
      aria-hidden
    />
  );
});

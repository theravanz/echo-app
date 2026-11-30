"use client";

import { useEffect, useState } from "react";

export interface MobileViewport {
  /** Высота видимой области (без экранной клавиатуры). */
  height: number;
  /** Смещение видимой области относительно layout viewport. */
  top: number;
}

/**
 * Актуальный visual viewport на мобильных.
 *
 * Зачем: при фокусе на поле ввода WebView (особенно iOS) прокручивает
 * layout viewport, чтобы показать поле, — вместе с контентом за верхний
 * край уезжает header чата. Привязываем корень приложения к ВИДИМОЙ
 * области: header остаётся на месте, а сжимается только список сообщений.
 */
export function useMobileViewport(enabled: boolean): MobileViewport | null {
  const [viewport, setViewport] = useState<MobileViewport | null>(null);

  useEffect(() => {
    if (!enabled) {
      setViewport(null);
      return;
    }

    const vv = window.visualViewport;
    if (!vv) return;

    let raf = 0;
    const apply = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const height = Math.round(vv.height);
        const top = Math.max(0, Math.round(vv.offsetTop));
        if (height <= 0) return;
        setViewport((prev) =>
          prev && prev.height === height && prev.top === top ? prev : { height, top },
        );
      });
    };

    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    window.addEventListener("orientationchange", apply);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      window.removeEventListener("orientationchange", apply);
    };
  }, [enabled]);

  return viewport;
}

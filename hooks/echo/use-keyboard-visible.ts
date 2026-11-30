"use client";

import { useEffect, useState } from "react";

/**
 * Видна ли экранная клавиатура (только на мобильной ширине).
 *
 * Сравниваем текущую высоту visualViewport с максимальной «полной» высотой
 * окна. Работает и на Android с `interactive-widget=resizes-content`
 * (layout и visual viewport сжимаются вместе), и на iOS, где сжимается
 * только visualViewport.
 *
 * Нужно, чтобы системный back в поиске шёл по шагам:
 * сначала скрыть клавиатуру, затем сбросить поиск.
 */
export function useKeyboardVisible(enabled = true): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setVisible(false);
      return;
    }

    const vv = window.visualViewport;
    if (!vv) return;

    let baseline = 0;
    let raf = 0;

    const sync = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        // Первый замер или поворот экрана — запоминаем новую полную высоту.
        if (baseline === 0 || vv.height > baseline) {
          baseline = vv.height;
          setVisible(false);
          return;
        }
        setVisible(vv.height < baseline - 120);
      });
    };

    const onOrientation = () => {
      baseline = 0;
      sync();
    };

    sync();
    vv.addEventListener("resize", sync);
    window.addEventListener("orientationchange", onOrientation);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", sync);
      window.removeEventListener("orientationchange", onOrientation);
    };
  }, [enabled]);

  return enabled && visible;
}

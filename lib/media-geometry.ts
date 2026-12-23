/**
 * Адаптивная геометрия медиа-пузырей (чат, позже — лента/каналы).
 *
 * Чистая функция без DOM: по натуральным размерам исходника и границам
 * контейнера возвращает размеры сцены и режим вписывания.
 *  - обычные пропорции (h/w <= 2.5) показываются целиком (contain);
 *  - экстремально длинные (> 2.5) — boxW×boxH, cover с object-top;
 *  - маленькие оригиналы не апскейлятся выше naturalW, но имеют floor 120.
 */

export interface MediaBounds {
  maxW: number;
  maxH: number;
  minW?: number;
}

export interface MediaGeometry {
  mode: "fit" | "tall";
  /** Размер сцены (px, дробный допустим). */
  boxW: number;
  boxH: number;
  /** w/h исходника (или boxW/boxH для tall). */
  aspectRatio: number;
  objectFit: "contain" | "cover";
  objectPosition: string;
  upscaled: boolean;
}

export const MEDIA_TALL_RATIO = 2.5;

export function computeMediaGeometry(
  src: { w: number; h: number },
  bounds: MediaBounds,
): MediaGeometry {
  const r = src.w / src.h;
  const isTall = src.h / src.w > MEDIA_TALL_RATIO; // порог 1:2.5
  if (isTall) {
    return {
      mode: "tall",
      boxW: bounds.maxW,
      boxH: bounds.maxH,
      aspectRatio: bounds.maxW / bounds.maxH,
      objectFit: "cover",
      objectPosition: "50% 0%",
      upscaled: false,
    };
  }
  const maxByHeight = bounds.maxH * r;
  const minW = bounds.minW ?? 120;
  const naturalCap = Math.max(src.w, minW); // маленькие оригиналы не растягиваем выше naturalW, но floor 120
  const boxW = Math.max(1, Math.min(bounds.maxW, maxByHeight, naturalCap));
  const boxH = boxW / r;
  return {
    mode: "fit",
    boxW,
    boxH,
    aspectRatio: r,
    objectFit: "contain",
    objectPosition: "50% 50%",
    upscaled: boxW > src.w && src.w >= minW,
  };
}

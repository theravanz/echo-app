export interface PopoverAnchor {
  left: number;
  top: number;
  bottom: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface AnchoredPopoverInput {
  anchor: PopoverAnchor;
  viewport: ViewportSize;
  width: number;
  height: number;
  gap?: number;
  margin?: number;
  /** Минимальная полезная высота, ради которой ещё стоит предпочитать выбранную сторону. */
  minUsefulHeight?: number;
  prefer?: "above" | "below";
}

export interface AnchoredPopoverLayout {
  left: number;
  top: number;
  width: number;
  height: number;
  placement: "above" | "below";
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Вычисляет fixed-координаты поповера, привязанного к кнопке:
 * сначала пытается открыться над ней, не вылезает за края viewport
 * и уменьшается по высоте, если места на выбранной стороне не хватает.
 */
export function computeAnchoredPopover({
  anchor,
  viewport,
  width,
  height,
  gap = 8,
  margin = 8,
  minUsefulHeight = 180,
  prefer = "above",
}: AnchoredPopoverInput): AnchoredPopoverLayout {
  const availableAbove = Math.max(0, anchor.top - gap - margin);
  const availableBelow = Math.max(
    0,
    viewport.height - anchor.bottom - gap - margin,
  );

  let placement = prefer;
  if (prefer === "above" && availableAbove < minUsefulHeight && availableBelow > availableAbove) {
    placement = "below";
  } else if (prefer === "below" && availableBelow < minUsefulHeight && availableAbove > availableBelow) {
    placement = "above";
  }

  const maxWidth = Math.max(0, viewport.width - margin * 2);
  const safeWidth = Math.max(0, Math.min(width, maxWidth));
  const availableHeight = placement === "above" ? availableAbove : availableBelow;
  const safeHeight = Math.max(0, Math.min(height, availableHeight));

  const left = clamp(
    anchor.left,
    margin,
    Math.max(margin, viewport.width - margin - safeWidth),
  );
  const rawTop =
    placement === "above"
      ? anchor.top - gap - safeHeight
      : anchor.bottom + gap;
  const top = clamp(
    rawTop,
    margin,
    Math.max(margin, viewport.height - margin - safeHeight),
  );

  return { left, top, width: safeWidth, height: safeHeight, placement };
}

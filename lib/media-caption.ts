export interface CaptionSelection {
  start: number;
  end: number;
}

export interface CaptionInsertionResult {
  value: string;
  selection: CaptionSelection;
}

/**
 * Приводит selection к валидному диапазону внутри строки.
 * Используется для последнего известного положения курсора в textarea,
 * которое сохраняется между blur/focus при кликах по пикеру.
 */
export function clampCaptionSelection(
  value: string,
  start?: number | null,
  end?: number | null,
): CaptionSelection {
  const length = value.length;
  const rawEnd =
    typeof end === "number" && Number.isFinite(end) ? Math.trunc(end) : null;
  const rawStart =
    typeof start === "number" && Number.isFinite(start)
      ? Math.trunc(start)
      : rawEnd ?? length;
  const safeStart = Math.max(0, Math.min(length, rawStart));
  const safeEnd = Math.max(safeStart, Math.min(length, rawEnd ?? safeStart));
  return { start: safeStart, end: safeEnd };
}

/** Не даёт maxLength разрезать суррогатную пару пополам. */
function safeSliceLength(value: string, maxLength: number): number {
  const limit = Math.max(0, Math.min(value.length, Math.trunc(maxLength)));
  if (limit === 0 || limit === value.length) return limit;
  const code = value.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/**
 * Вставляет текст (например, эмодзи) в позицию курсора/заменяет выделение,
 * соблюдает лимит длины и возвращает новую позицию курсора.
 */
export function insertCaptionText(
  caption: string,
  selection: CaptionSelection,
  text: string,
  maxLength: number,
): CaptionInsertionResult {
  const sel = clampCaptionSelection(caption, selection.start, selection.end);
  const raw = caption.slice(0, sel.start) + text + caption.slice(sel.end);
  const value =
    maxLength >= 0 && raw.length > maxLength
      ? raw.slice(0, safeSliceLength(raw, maxLength))
      : raw;
  const caret = Math.max(0, Math.min(value.length, sel.start + text.length));
  return { value, selection: { start: caret, end: caret } };
}

export const MEDIA_PICKER_TABS = ["emoji", "stickers", "gifs"] as const;

export type MediaPickerTab = (typeof MEDIA_PICKER_TABS)[number];

/**
 * Нормализует список вкладок пикера: убирает неизвестные и дубли,
 * сохраняет порядок. Пустой/невалидный список возвращает все вкладки.
 */
export function normalizeMediaPickerTabs(
  tabs?: readonly MediaPickerTab[] | null,
): MediaPickerTab[] {
  if (!tabs || tabs.length === 0) return [...MEDIA_PICKER_TABS];
  const result: MediaPickerTab[] = [];
  for (const tab of tabs) {
    if (MEDIA_PICKER_TABS.includes(tab) && !result.includes(tab)) {
      result.push(tab);
    }
  }
  return result.length > 0 ? result : [...MEDIA_PICKER_TABS];
}

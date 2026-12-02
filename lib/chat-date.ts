/**
 * Локальные календарные метки для ленты чата.
 *
 * День определяется по локальному часовому поясу пользователя (а не по UTC),
 * поэтому «Сегодня»/«Вчера» совпадают с календарём устройства.
 */

const RU_MONTHS_GENITIVE = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
] as const;

export interface ChatDateInfo {
  /** Стабильный ключ локального дня: YYYY-MM-DD. */
  key: string;
  /** Человекочитаемая подпись: Сегодня / Вчера / 1 декабря / 15 октября 2025. */
  label: string;
}

function toLocalDate(value: string | number | Date): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Ключ локального календарного дня (YYYY-MM-DD). */
export function getLocalDayKey(value: string | number | Date): string {
  const date = toLocalDate(value);
  if (!date) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Подпись разделителя даты строго на русском языке. */
export function formatChatDateLabel(
  value: string | number | Date,
  now: Date = new Date(),
): string {
  const date = toLocalDate(value);
  if (!date) return "";

  const todayKey = getLocalDayKey(now);
  const dayKey = getLocalDayKey(date);
  if (dayKey === todayKey) return "Сегодня";

  const yesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
  );
  if (dayKey === getLocalDayKey(yesterday)) return "Вчера";

  const day = date.getDate();
  const month = RU_MONTHS_GENITIVE[date.getMonth()];
  if (date.getFullYear() === now.getFullYear()) {
    return `${day} ${month}`;
  }
  return `${day} ${month} ${date.getFullYear()}`;
}

/** Ключ дня + подпись одним проходом (для рендера ленты). */
export function getChatDateInfo(
  value: string | number | Date,
  now: Date = new Date(),
): ChatDateInfo {
  return {
    key: getLocalDayKey(value),
    label: formatChatDateLabel(value, now),
  };
}

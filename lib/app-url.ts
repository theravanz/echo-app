/**
 * Публичный адрес веб-приложения (ссылки на профили, шаринг и т.п.).
 *
 * Домен пока бесплатный vercel-субдомен. Когда появится основной домен —
 * достаточно поменять NEXT_PUBLIC_APP_DOMAIN в .env.local и пересобрать
 * бандл: в коде захардкоженных адресов нет.
 *
 * Переменная должна быть NEXT_PUBLIC_*: приложение собирается как статика
 * (output: 'export') и значение вшивается в клиентский бандл.
 */
const rawDomain =
  process.env.NEXT_PUBLIC_APP_DOMAIN?.trim() ||
  "https://echo-mes.vercel.app";

// Домен без завершающего слэша: https://example.com
// Если в env указали домен без схемы — добавляем https://, чтобы
// new URL(APP_DOMAIN) в metadataBase не падал на сборке.
const withProtocol = /^https?:\/\//i.test(rawDomain) ? rawDomain : `https://${rawDomain}`;
export const APP_DOMAIN = withProtocol.replace(/\/+$/, "");

/** Абсолютный URL от корня приложения. */
export function appUrl(path = "/"): string {
  const clean = path.startsWith("/") ? path : `/${path}`;
  return `${APP_DOMAIN}${clean}`;
}

/** Ссылка на публичный профиль (используется в «Открыть в браузере»). */
export function profileShareUrl(username: string): string {
  return `${APP_DOMAIN}/@${encodeURIComponent(username.replace(/^@/, ""))}`;
}

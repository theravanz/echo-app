/**
 * Общие типы, константы и хелперы панели канала.
 * Экраны и вкладки импортируют всё отсюда.
 */
import type { ChannelMedia, ChannelPost } from "@/lib/channel-api";
import { appUrl } from "@/lib/app-url";

/* ─────────── Навигация и черновик правок ─────────── */

export type ChannelPanelScreen =
  | "editor" // меню редактора (по карандашу)
  | "avatar" // аватар канала
  | "name" // название
  | "description" // описание
  | "search"; // поиск по публикациям

export type ChannelTab = "media" | "files" | "links" | "subscribers";

/** Локальный черновик правок; сохраняется через PATCH /v1/channels/{id}. */
export interface ChannelDraftState {
  name: string;
  description: string;
  /** локальный предпросмотр нового аватара (blob-URL) */
  avatarPreview: string | null;
}

/* ─────────── Русская плюрализация и формат статистики ─────────── */

export function plural(n: number, forms: [string, string, string]): string {
  const abs = Math.abs(Math.trunc(Number.isFinite(n) ? n : 0));
  const a = abs % 10;
  const b = abs % 100;
  if (a === 1 && b !== 11) return forms[0];
  if (a >= 2 && a <= 4 && (b < 10 || b >= 20)) return forms[1];
  return forms[2];
}

function formatInteger(n: number): string {
  const rounded = Math.trunc(Number.isFinite(n) ? n : 0);
  const sign = rounded < 0 ? "-" : "";
  return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** «1 подписчик», «2 подписчика», «5 подписчиков», «12 345 подписчиков». */
export function formatSubscribers(n: number): string {
  const value = Math.max(0, Math.trunc(Number.isFinite(n) ? n : 0));
  return `${formatInteger(value)} ${plural(value, ["подписчик", "подписчика", "подписчиков"])}`;
}

/** «1 публикация», «2 публикации», «5 публикаций». */
export function formatPosts(n: number): string {
  const value = Math.max(0, Math.trunc(Number.isFinite(n) ? n : 0));
  return `${formatInteger(value)} ${plural(value, ["публикация", "публикации", "публикаций"])}`;
}

/* ─────────── Ссылки ─────────── */

/** Публичная ссылка на канал: `<APP_DOMAIN>/app?chat=@username`. */
export function channelShareUrl(username: string): string {
  const clean = String(username ?? "").trim().replace(/^@+/, "");
  return appUrl(`/app?chat=@${encodeURIComponent(clean)}`);
}

/** Host ссылки без `www.`; для некорректного URL — пустая строка. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

/* ─────────── Пресеты фона баннера ─────────── */

export const CHANNEL_BG_PRESETS: string[] = [
  // фиолетовый (основной)
  "bg-[radial-gradient(130%_120%_at_25%_-10%,#4c3585_0%,#241b45_45%,#0a0a0d_100%)]",
  // синий
  "bg-[radial-gradient(130%_120%_at_25%_-10%,#1e3a6e_0%,#141f3d_45%,#0a0a0d_100%)]",
  // изумруд
  "bg-[radial-gradient(130%_120%_at_25%_-10%,#14532d_0%,#0f2b1e_45%,#0a0a0d_100%)]",
  // закат
  "bg-[radial-gradient(130%_120%_at_25%_-10%,#7c2d4f_0%,#3d1630_45%,#0a0a0d_100%)]",
  // графит
  "bg-[radial-gradient(130%_120%_at_25%_-10%,#3f3f46_0%,#232327_45%,#0a0a0d_100%)]",
  // янтарь
  "bg-[radial-gradient(130%_120%_at_25%_-10%,#7c4a12_0%,#3a250e_45%,#0a0a0d_100%)]",
];

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Детерминированный пресет баннера по id канала (без записи в БД). */
export function channelBgPreset(channelId: string): string {
  const id = String(channelId ?? "");
  const index = hashString(id) % CHANNEL_BG_PRESETS.length;
  return CHANNEL_BG_PRESETS[index];
}

/* ─────────── Галерея постов ─────────── */

export interface GalleryMediaEntry {
  post: ChannelPost;
  media: ChannelMedia;
}

export interface GalleryFileEntry {
  post: ChannelPost;
  media: ChannelMedia;
}

export interface GalleryLinkEntry {
  url: string;
  title?: string | null;
  postId: string;
}

export interface ChannelGallery {
  media: GalleryMediaEntry[];
  files: GalleryFileEntry[];
  links: GalleryLinkEntry[];
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function trimUrlPunctuation(raw: string): string {
  let url = raw.trim();
  while (/[.,;:!?]+$/.test(url)) url = url.slice(0, -1);
  while (url.endsWith(")") && countChar(url, ")") > countChar(url, "(")) {
    url = url.slice(0, -1);
    while (/[.,;:!?]+$/.test(url)) url = url.slice(0, -1);
  }
  while (url.endsWith("]") && countChar(url, "]") > countChar(url, "[")) {
    url = url.slice(0, -1);
    while (/[.,;:!?]+$/.test(url)) url = url.slice(0, -1);
  }
  return url;
}

function countChar(value: string, char: string): number {
  let n = 0;
  for (let i = 0; i < value.length; i += 1) if (value[i] === char) n += 1;
  return n;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Достать медиа/файлы/ссылки из постов.
 * Посты обходятся от новых к старым, ссылки дедуплицируются по URL.
 */
export function extractGallery(posts: ChannelPost[] | null | undefined): ChannelGallery {
  const media: GalleryMediaEntry[] = [];
  const files: GalleryFileEntry[] = [];
  const links: GalleryLinkEntry[] = [];
  const seenUrls = new Set<string>();

  const ordered = [...(posts ?? [])]
    .filter((post): post is ChannelPost => Boolean(post) && !post.deleted_at)
    .sort((a, b) => (Number(b.seq_id) || 0) - (Number(a.seq_id) || 0));

  const addLink = (rawUrl: string, title: string | null, postId: string) => {
    const url = trimUrlPunctuation(rawUrl);
    if (!url || !isHttpUrl(url) || seenUrls.has(url)) return;
    seenUrls.add(url);
    links.push({ url, title, postId });
  };

  for (const post of ordered) {
    const postId = post.id || `seq-${post.seq_id}`;

    for (const item of post.media ?? []) {
      if (!item) continue;
      const mime = String(item.mime ?? "").toLowerCase();
      if (mime.startsWith("image/") || mime.startsWith("video/")) {
        media.push({ post, media: item });
      } else {
        files.push({ post, media: item });
      }
    }

    const preview = post.link_preview;
    if (preview && typeof preview === "object") {
      const rawUrl = (preview as Record<string, unknown>).url;
      const rawTitle = (preview as Record<string, unknown>).title;
      if (typeof rawUrl === "string") {
        addLink(
          rawUrl,
          typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : null,
          postId,
        );
      }
    }

    const content = typeof post.content === "string" ? post.content : "";
    if (content) {
      for (const match of content.matchAll(URL_RE)) {
        addLink(match[0], null, postId);
      }
    }
  }

  return { media, files, links };
}

/* ─────────── Файлы ─────────── */

export function fileNameFromPath(path: string | null | undefined): string {
  const clean = String(path ?? "").split("?")[0];
  const name = clean.split("/").pop() ?? "";
  if (!name) return "";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Читаемое имя файла: из path, иначе по mime. */
export function fileLabel(mime: string | null | undefined, path: string | null | undefined): string {
  const name = fileNameFromPath(path);
  if (name) return name;
  const m = String(mime ?? "").toLowerCase();
  if (m.startsWith("audio/")) return "Аудио";
  if (m.startsWith("image/")) return "Изображение";
  if (m.startsWith("video/")) return "Видео";
  if (m === "application/pdf") return "PDF";
  if (m.startsWith("text/")) return "Текст";
  return mime || "Файл";
}

/* ─────────── Даты и ошибки ─────────── */

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return date.toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * Человекочитаемый текст ошибки API/сети на русском.
 * Намеренно не импортирует класс ChannelApiError (duck-typing по code/status),
 * чтобы утилиты оставались лёгкими для unit-тестов.
 */
export function channelErrorMessage(error: unknown, fallback = "Что-то пошло не так"): string {
  const err = error as { code?: unknown; message?: unknown; status?: unknown } | null | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const status = typeof err?.status === "number" ? err.status : 0;
  const message = typeof err?.message === "string" ? err.message.trim() : "";

  if (code === "banned_from_channel") return "Вы забанены в этом канале";
  if (
    code === "channels_not_configured" ||
    code === "channels_v2_disabled" ||
    code === "channels_unavailable"
  ) {
    return "Сервис каналов не подключён";
  }
  if (code === "timeout" || code === "network_error") {
    return "Сервис каналов недоступен. Проверьте подключение";
  }
  if (code === "not_channel_owner" || code === "forbidden" || status === 403) {
    return "Недостаточно прав";
  }
  if (code === "channel_not_found" || code === "not_found" || status === 404) {
    return "Канал не найден";
  }
  if (code === "rate_limited" || status === 429) {
    return "Слишком много запросов, попробуйте позже";
  }
  if (message && /[а-яё]/i.test(message)) return message;
  return fallback;
}

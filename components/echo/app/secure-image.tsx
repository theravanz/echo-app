"use client";

import { useState } from "react";
import type { ShieldMediaV2Meta } from "@/lib/media";
import {
  invalidateSignedStorageUrl,
  publicUrlToStoragePath,
  useAvatarMediaV2,
  useSecureMediaUrl,
  useSignedStorageUrl,
} from "@/hooks/echo/use-secure-media";

/** Публичные bucket'ы — их URL можно рендерить напрямую, без signed-URL. */
const PUBLIC_BUCKETS = new Set(["channel-media"]);

/**
 * Является ли `url` ссылкой на объект ИМЕННО нашего bucket'а в Supabase
 * Storage. Ссылки на другие bucket'ы (например, публичный channel-media)
 * и внешние URL сюда не попадают.
 */
function isOurBucketStorageUrl(bucket: string, url: string): boolean {
  if (!url.includes("/storage/v1/object/")) return false;
  // /storage/v1/object/(public|sign|authenticated)/<bucket>/...
  const match = url.match(
    /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/?#]+)\//,
  );
  if (match) {
    try {
      return decodeURIComponent(match[1]) === bucket;
    } catch {
      return match[1] === bucket;
    }
  }
  // URL содержит /storage/v1/object/, но без явного bucket'а — считаем нашим,
  // только если он на нашем Supabase-хосте (или относительный).
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/+$/, "");
  if (base && url.startsWith(`${base}/storage/v1/object/`)) return true;
  try {
    const u = new URL(url);
    if (base) {
      const baseUrl = new URL(base);
      if (u.origin === baseUrl.origin) return true;
    }
    if (/(^|\.)supabase\.co$/i.test(u.hostname)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

const STATUS_TITLE: Record<string, string> = {
  loading: "Загрузка изображения…",
  offline: "Нет сети — изображение загрузится после подключения",
  denied: "Нет доступа к изображению",
  corrupted: "Файл повреждён — попробуйте открыть позже",
};

/**
 * SecureImage — универсальный <img> для медиа из ПРИВАТНЫХ bucket'ов.
 *
 * Логика:
 *   - если переданы v2-метаданные (`media`) — резолвим blob: URL через
 *     Shield Media v2 (release-media-key → decrypt в Rust) и НИКОГДА не
 *     откатываемся на старый путь/URL для той же версии;
 *   - legacy v1 (`path + nonce`) расшифровываем только если `legacyV1`
 *     разрешён (не-аватарные медиа или СВОЙ старый аватар владельца);
 *   - если `src` — незашифрованная ссылка на наш приватный bucket —
 *     достаём путь и открываем через короткоживущий signed-URL;
 *   - внешние URL рендерим как есть;
 *   - иначе рендерим `fallback`.
 *
 * Это компонент (не хук напрямую), поэтому безопасен внутри `.map()`
 * (сетка публикаций, списки обложек и т.п.) без нарушения правил хуков.
 */
export function SecureImage({
  src,
  bucket,
  path,
  nonce,
  mime,
  media,
  legacyV1 = true,
  fallback,
  className,
  alt,
  loading = "lazy",
  decoding = "async",
}: {
  src?: string | null;
  bucket: string;
  path?: string | null;
  nonce?: string | null;
  mime?: string | null;
  /** v2-метаданные аватара (приоритетнее legacy-полей). */
  media?: ShieldMediaV2Meta | null;
  /** Разрешить расшифровку legacy v1 (по умолчанию да; SecureAvatar — нет). */
  legacyV1?: boolean;
  fallback?: React.ReactNode;
  className?: string;
  alt?: string;
  loading?: "eager" | "lazy";
  decoding?: "async" | "sync" | "auto";
}) {
  const isPublicBucket = PUBLIC_BUCKETS.has(bucket);
  const hasV2 = Boolean(media && !isPublicBucket);
  const v2 = useAvatarMediaV2(media ?? null, hasV2);
  const hasPathNonce = Boolean(path && nonce) && !hasV2 && !isPublicBucket;
  const hasSecure = hasPathNonce && legacyV1;
  // Чужой legacy v1-аватар (path+nonce) НЕ расшифровываем ключом зрителя и
  // НЕ пытаемся грузить как обычный файл по src: сразу показываем fallback.
  const hasBlockedLegacyV1 = hasPathNonce && !legacyV1;
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshedKey, setRefreshedKey] = useState<string | null>(null);

  // Зашифрованное legacy-медиа (path + nonce) резолвим в blob:
  const secure = useSecureMediaUrl(
    bucket,
    path,
    nonce,
    (mime || "application/octet-stream") as string,
    hasSecure,
    refreshTick,
  );
  // Legacy: публичная ссылка на приватный bucket → signed-URL/object-URL.
  const legacySigned = useSignedStorageUrl(
    bucket,
    src,
    Boolean(
      src &&
        !hasV2 &&
        !hasSecure &&
        !hasBlockedLegacyV1 &&
        !isPublicBucket,
    ),
    refreshTick,
  );

  // Наш приватный публичный/подписанный URL нельзя показывать как есть:
  // до готовности blob/signed рендерим fallback. Внешние URL — сразу.
  const srcIsOurPrivateStorage =
    Boolean(src) &&
    !isPublicBucket &&
    (Boolean(publicUrlToStoragePath(bucket, src)) ||
      isOurBucketStorageUrl(bucket, src as string));

  // v2-метаданные — единственный источник для версионированного аватара.
  const v2Status = hasV2 ? v2.status : null;
  const effectiveSrc = hasV2
    ? v2.url
    : hasBlockedLegacyV1
      ? null
      : secure || legacySigned || (srcIsOurPrivateStorage ? null : src);

  const handleImageError = () => {
    if (!effectiveSrc) return;
    if (effectiveSrc.startsWith("blob:") || effectiveSrc.startsWith("data:")) {
      if (!hasV2) return;
      // blob: для v2 не должен ломаться; одна повторная попытка загрузки.
      const key = `${bucket}|${media?.mediaId ?? ""}|${media?.keyId ?? ""}`;
      if (refreshedKey === key) return;
      setRefreshedKey(key);
      v2.refresh();
      return;
    }
    // Refresh имеет смысл только для удалённого signed-URL.
    if (
      !effectiveSrc.includes("/storage/v1/object/") &&
      !effectiveSrc.includes("token=")
    ) {
      return;
    }
    const refreshKey = `${bucket}|${path ?? ""}|${nonce ?? ""}|${src ?? ""}`;
    if (refreshedKey === refreshKey) return;
    setRefreshedKey(refreshKey);
    invalidateSignedStorageUrl(bucket, effectiveSrc);
    if (src) invalidateSignedStorageUrl(bucket, src);
    setRefreshTick((t) => t + 1);
  };

  if (effectiveSrc) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={effectiveSrc}
        className={className || "w-full h-full object-cover"}
        alt={alt || ""}
        loading={loading}
        decoding={decoding}
        onError={handleImageError}
      />
    );
  }

  if (hasV2 && v2Status) {
    return (
      <span
        style={{ display: "contents" }}
        data-media-status={v2Status}
        title={STATUS_TITLE[v2Status]}
      >
        {fallback}
      </span>
    );
  }
  return <>{fallback}</>;
}

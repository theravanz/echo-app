"use client";

import { useState } from "react";
import {
  invalidateSignedStorageUrl,
  publicUrlToStoragePath,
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

/**
 * SecureImage — универсальный <img> для медиа из ПРИВАТНЫХ bucket'ов.
 *
 * Логика:
 *   - если есть `path + nonce` (новый зашифрованный формат) — резолвим blob:
 *     URL через приватный bucket (signed-URL + расшифровка в Rust);
 *   - если `src` — ПУБЛИЧНАЯ ссылка на наш (теперь приватный) bucket — достаём
 *     из неё путь и открываем через signed-URL/object-URL (legacy-медиа, без
 *     шифрования). Пока blob не готов — показываем fallback и НИКОГДА не
 *     рендерим публичный URL приватного bucket (он отдаёт 400);
 *   - если `src` — внешняя ссылка (giphy и т.п.) — показываем её как есть;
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
  fallback?: React.ReactNode;
  className?: string;
  alt?: string;
  loading?: "eager" | "lazy";
  decoding?: "async" | "sync" | "auto";
}) {
  const isPublicBucket = PUBLIC_BUCKETS.has(bucket);
  const hasSecure = Boolean(path && nonce);
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshedKey, setRefreshedKey] = useState<string | null>(null);

  // Зашифрованное медиа (path + nonce) резолвим в blob:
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
    Boolean(src && !hasSecure && !isPublicBucket),
    refreshTick,
  );

  // Наш приватный публичный/подписанный URL нельзя показывать как есть:
  // до готовности blob/signed рендерим fallback. Внешние URL — сразу.
  const srcIsOurPrivateStorage =
    Boolean(src) &&
    !isPublicBucket &&
    (Boolean(publicUrlToStoragePath(bucket, src)) ||
      isOurBucketStorageUrl(bucket, src as string));

  const effectiveSrc =
    secure || legacySigned || (srcIsOurPrivateStorage ? null : src);

  const handleImageError = () => {
    if (!effectiveSrc) return;
    if (effectiveSrc.startsWith("blob:") || effectiveSrc.startsWith("data:")) return;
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
  return <>{fallback}</>;
}

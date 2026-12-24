"use client";

import { useState, type CSSProperties, type ReactNode, type Ref, type SyntheticEvent } from "react";
import type { ShieldMediaV2Meta } from "@/lib/media";
import {
  invalidateAttachmentImage,
  invalidateSignedStorageUrl,
  publicUrlToStoragePath,
  useAttachmentImageUrl,
  useAvatarMediaV2,
  useSecureMediaUrl,
  useSignedStorageUrl,
} from "@/hooks/echo/use-secure-media";

/** Публичные bucket'ы — их URL можно рендерить напрямую, без signed-URL. */
const PUBLIC_BUCKETS = new Set(["channel-media"]);

function isOurBucketStorageUrl(bucket: string, url: string): boolean {
  if (!url.includes("/storage/v1/object/")) return false;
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
  unsupported: "Формат изображения не поддерживается",
};

export interface SecureImageAttachment {
  meta: any;
  keyUserId: string;
  groupKeyB64?: string | null;
}

export function SecureImage({
  src,
  bucket,
  path,
  nonce,
  mime,
  media,
  attachment,
  legacyV1 = true,
  fallback,
  className,
  alt,
  loading = "lazy",
  decoding = "async",
  fetchPriority,
  style,
  draggable,
  imgRef,
  onLoad,
  onDecoded,
  onError,
}: {
  src?: string | null;
  bucket: string;
  path?: string | null;
  nonce?: string | null;
  mime?: string | null;
  media?: ShieldMediaV2Meta | null;
  /** E2EE фото-вложение из чата (приоритетнее media/legacy/src). */
  attachment?: SecureImageAttachment | null;
  legacyV1?: boolean;
  fallback?: ReactNode;
  className?: string;
  alt?: string;
  loading?: "eager" | "lazy";
  decoding?: "async" | "sync" | "auto";
  fetchPriority?: "high" | "low" | "auto";
  style?: CSSProperties;
  draggable?: boolean;
  imgRef?: Ref<HTMLImageElement>;
  onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void;
  onDecoded?: (size: { width: number; height: number }) => void;
  /** Финальная ошибка загрузки/декодирования (после одной попытки refresh). */
  onError?: () => void;
}) {
  const isPublicBucket = PUBLIC_BUCKETS.has(bucket);
  const hasAttachment = Boolean(attachment?.meta?.path && attachment?.meta?.nonce && attachment?.keyUserId);
  const hasV2 = !hasAttachment && Boolean(media && !isPublicBucket);
  const v2 = useAvatarMediaV2(media ?? null, hasV2);
  const attachmentState = useAttachmentImageUrl(
    attachment?.meta ?? null,
    attachment?.keyUserId ?? "",
    attachment?.groupKeyB64,
    hasAttachment,
  );
  const hasPathNonce = !hasAttachment && Boolean(path && nonce) && !hasV2 && !isPublicBucket;
  const hasSecure = hasPathNonce && legacyV1;
  const hasBlockedLegacyV1 = hasPathNonce && !legacyV1;
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshedKey, setRefreshedKey] = useState<string | null>(null);

  const secure = useSecureMediaUrl(
    bucket,
    path,
    nonce,
    (mime || "application/octet-stream") as string,
    hasSecure,
    refreshTick,
  );
  const legacySigned = useSignedStorageUrl(
    bucket,
    src,
    Boolean(
      src &&
        !hasAttachment &&
        !hasV2 &&
        !hasSecure &&
        !hasBlockedLegacyV1 &&
        !isPublicBucket,
    ),
    refreshTick,
  );

  const srcIsOurPrivateStorage =
    Boolean(src) &&
    !isPublicBucket &&
    (Boolean(publicUrlToStoragePath(bucket, src)) ||
      isOurBucketStorageUrl(bucket, src as string));

  const v2Status = hasV2 ? v2.status : null;
  const effectiveSrc = hasAttachment
    ? attachmentState.url
    : hasV2
      ? v2.url
      : hasBlockedLegacyV1
        ? null
        : secure || legacySigned || (srcIsOurPrivateStorage ? null : src);

  const handleImageError = () => {
    if (!effectiveSrc) return;
    if (effectiveSrc.startsWith("blob:") || effectiveSrc.startsWith("data:")) {
      if (hasAttachment) {
        const key = `att|${attachment?.meta?.path ?? ""}|${attachment?.meta?.nonce ?? ""}`;
        if (refreshedKey === key) {
          onError?.();
          return;
        }
        setRefreshedKey(key);
        invalidateAttachmentImage(attachment?.meta);
        attachmentState.refresh();
        return;
      }
      if (!hasV2) {
        onError?.();
        return;
      }
      const key = `${bucket}|${media?.mediaId ?? ""}|${media?.keyId ?? ""}`;
      if (refreshedKey === key) {
        onError?.();
        return;
      }
      setRefreshedKey(key);
      v2.refresh();
      return;
    }
    if (
      !effectiveSrc.includes("/storage/v1/object/") &&
      !effectiveSrc.includes("token=")
    ) {
      onError?.();
      return;
    }
    const refreshKey = `${bucket}|${path ?? ""}|${nonce ?? ""}|${src ?? ""}`;
    if (refreshedKey === refreshKey) {
      onError?.();
      return;
    }
    setRefreshedKey(refreshKey);
    invalidateSignedStorageUrl(bucket, effectiveSrc);
    if (src) invalidateSignedStorageUrl(bucket, src);
    setRefreshTick((t) => t + 1);
  };

  const handleLoaded = (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const finish = () => {
      onLoad?.(e);
      if (onDecoded && img.naturalWidth > 0 && img.naturalHeight > 0) {
        onDecoded({ width: img.naturalWidth, height: img.naturalHeight });
      }
    };
    if (typeof img.decode === "function") {
      img.decode().then(finish, finish);
    } else {
      finish();
    }
  };

  if (effectiveSrc) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        ref={imgRef}
        src={effectiveSrc}
        className={className || "w-full h-full object-cover"}
        alt={alt || ""}
        loading={loading}
        decoding={decoding}
        fetchPriority={fetchPriority}
        style={style}
        draggable={draggable}
        onLoad={handleLoaded}
        onError={handleImageError}
      />
    );
  }

  const pendingStatus = hasAttachment ? attachmentState.status : v2Status;
  if (pendingStatus && pendingStatus !== "ready") {
    return (
      <span
        style={{ display: "contents" }}
        data-media-status={pendingStatus}
        title={STATUS_TITLE[pendingStatus]}
      >
        {fallback}
      </span>
    );
  }
  return <>{fallback}</>;
}

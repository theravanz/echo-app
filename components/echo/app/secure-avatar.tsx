"use client";

import type { ShieldMediaV2Meta } from "@/lib/media";
import { SecureImage } from "./secure-image";

/**
 * SecureAvatar — аватар, который умеет показывать ЗАШИФРОВАННОЕ медиа.
 * Тонкая обёртка над SecureImage с дефолтным bucket'ом "avatars".
 *
 * Логика:
 *   - v2-аватар (`media`) — через Shield Media v2 (release-media-key +
 *     расшифровка в Rust), без fallback на старый путь/URL;
 *   - незашифрованный legacy `src` из приватного bucket — через signed-URL;
 *   - legacy v1 (path + nonce) — ТОЛЬКО если `allowLegacyV1` (владелец
 *     своего аватара/миграция). Чужой v1 сразу показывает fallback и не
 *     пытается расшифровываться ключом зрителя;
 *   - иначе — `fallback` (инициалы/цвет).
 */
export function SecureAvatar({
  src,
  bucket = "avatars",
  path,
  nonce,
  mime,
  media,
  allowLegacyV1 = false,
  fallback,
  className,
  alt,
  loading = "lazy",
  decoding = "async",
}: {
  src?: string | null;
  bucket?: string;
  path?: string | null;
  nonce?: string | null;
  mime?: string | null;
  /** v2-метаданные аватара (Shield Media v2). */
  media?: ShieldMediaV2Meta | null;
  /** Разрешить расшифровку legacy v1 (только свой старый аватар). */
  allowLegacyV1?: boolean;
  fallback?: React.ReactNode;
  className?: string;
  alt?: string;
  loading?: "eager" | "lazy";
  decoding?: "async" | "sync" | "auto";
}) {
  return (
    <SecureImage
      src={src}
      bucket={bucket}
      path={path}
      nonce={nonce}
      mime={mime}
      media={media}
      legacyV1={allowLegacyV1}
      fallback={fallback}
      className={className}
      alt={alt}
      loading={loading}
      decoding={decoding}
    />
  );
}

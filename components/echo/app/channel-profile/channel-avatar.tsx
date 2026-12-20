"use client";

/**
 * Аватары для панели канала.
 *  - ChannelAvatar   — публичный аватар канала (скруглённый прямоугольник,
 *                      скругление задаётся через className вызывающего кода)
 *  - SubscriberAvatar — аватар подписчика (круг + SecureAvatar + avatar_color,
 *                       как MemberAvatar в панели группы)
 */
import { SecureAvatar } from "@/components/echo/app/secure-avatar";
import { cn, safeChar } from "@/lib/utils";
import {
  channelAvatarUrl,
  type Channel,
  type ChannelSubscriber,
} from "@/lib/channel-api";

interface ChannelAvatarProps {
  channel: Pick<Channel, "name" | "username" | "avatar_url" | "avatar_path">;
  preview?: string | null;
  size?: number;
  className?: string;
}

export function ChannelAvatar({
  channel,
  preview,
  size = 40,
  className,
}: ChannelAvatarProps) {
  const src = channelAvatarUrl(channel);
  const letter = safeChar(channel.name || channel.username || "C", "C");

  return (
    <div
      style={{ width: size, height: size }}
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden bg-primary/20 font-bold text-primary",
        className,
      )}
    >
      {preview || src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={preview || src || ""} alt="" className="h-full w-full object-cover" />
      ) : (
        <span style={{ fontSize: Math.max(10, size * 0.4) }}>{letter}</span>
      )}
    </div>
  );
}

type SubscriberAvatarSource = Pick<
  ChannelSubscriber,
  | "display_name"
  | "username"
  | "avatar_url"
  | "avatar_color"
  | "avatar_storage_path"
  | "avatar_nonce"
  | "avatar_mime"
  | "avatar_media"
>;

interface SubscriberAvatarProps {
  subscriber: SubscriberAvatarSource;
  size?: number;
  className?: string;
}

/**
 * SubscriberAvatar — как аватары в сайдбаре/пузырях: круг, реальное фото
 * (SecureAvatar: avatar_url либо зашифрованный avatar_storage_path+nonce),
 * фон — avatar_color профиля, фолбэк — первая буква имени (safeChar).
 */
export function SubscriberAvatar({
  subscriber,
  size = 38,
  className,
}: SubscriberAvatarProps) {
  const name = subscriber.display_name || subscriber.username || "Подписчик";
  const hasPhoto = Boolean(
    subscriber.avatar_url || subscriber.avatar_storage_path || subscriber.avatar_media,
  );
  const bg = subscriber.avatar_color || "oklch(0.2 0.02 280)";
  const fg = subscriber.avatar_color ? "#ffffff" : "var(--primary)";
  return (
    <div
      style={{ width: size, height: size, backgroundColor: bg, color: fg }}
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden rounded-full font-bold",
        className,
      )}
    >
      {hasPhoto ? (
        <SecureAvatar
          src={subscriber.avatar_url}
          bucket="avatars"
          path={subscriber.avatar_storage_path || undefined}
          nonce={subscriber.avatar_nonce}
          mime={subscriber.avatar_mime}
          media={subscriber.avatar_media}
          fallback={safeChar(name)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span style={{ fontSize: Math.max(10, size * 0.4) }}>{safeChar(name)}</span>
      )}
    </div>
  );
}

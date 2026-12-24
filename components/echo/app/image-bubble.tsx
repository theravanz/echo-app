"use client";

import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import {
  TbCheck as Check,
  TbChecks as CheckCheck,
  TbClock as Clock,
  TbFile,
  TbPlayerPlayFilled as Play,
  TbX as X,
  TbRotateClockwise as ResumeIcon,
} from "react-icons/tb";
import type { ForwardMeta } from "@/lib/forward-meta";
import type { ShieldMediaV2Meta } from "@/lib/media";
import type { ImageAttachment } from "@/lib/image-attachment";
import { computeMediaGeometry } from "@/lib/media-geometry";
import {
  getCachedMediaDimensions,
  rememberMediaDimensions,
} from "@/lib/media-dimensions";
import { useAttachmentImageUrl } from "@/hooks/echo/use-secure-media";
import { SecureImage } from "./secure-image";
import { SecureAvatar } from "./secure-avatar";
import { ForwardedHeader } from "./forwarded-header";
import { MediaLightbox } from "./media-lightbox";
import type { UploadUiState } from "./message-bubble";

export interface ImageBubbleProps {
  msg: any;
  isMe: boolean;
  attachment: ImageAttachment;
  upload?: UploadUiState;
  groupKeyB64?: string | null;
  showGroupSender?: boolean;
  groupSenderName?: string | null;
  groupSenderColor?: string | null;
  groupSenderAvatar?: {
    src?: string | null;
    path?: string | null;
    nonce?: string | null;
    mime?: string | null;
    media?: ShieldMediaV2Meta | null;
    color?: string | null;
    fallback?: string;
  } | null;
  onOpenSenderProfile?: (id: string) => void;
  onContextMenu?: (e: React.MouseEvent, msg: any, isMe: boolean, rect: DOMRect) => void;
  innerRef?: React.Ref<HTMLDivElement>;
  onOpenForwardSource?: (f: ForwardMeta) => void;
  onJumpToMessage?: (id: string) => void;
  resolveSenderName?: (msg: any) => string;
  localPreviewUrl?: string;
  onFileCancel?: (msg: any) => void;
  onFileResume?: (msg: any) => void;
  /** Открыть вложение системным приложением (fallback файла при ошибке фото). */
  onFileOpen?: (msg: any) => void;
  /** Готовый ReplyQuote самого MessageBubble (чтобы не дублировать логику). */
  replyNode?: React.ReactNode;
}

const isPendingStatus = (status?: string) => status === "pending" || status === "sending";

const formatBytes = (n: number) =>
  n < 1024 ? `${n} Б` : n < 1048576 ? `${(n / 1024).toFixed(1)} КБ` : `${(n / 1048576).toFixed(1)} МБ`;

function DeliveryIcons({ status, isMe, className }: { status?: string; isMe: boolean; className?: string }) {
  if (!isMe) return null;
  if (isPendingStatus(status)) return <Clock className={cn("w-3.5 h-3.5", className)} />;
  if (status === "read") return <CheckCheck className={cn("w-3.5 h-3.5", className)} />;
  if (status === "delivered") return <CheckCheck className={cn("w-3.5 h-3.5 opacity-70", className)} />;
  if (status === "sent") return <Check className={cn("w-3.5 h-3.5 opacity-70", className)} />;
  return null;
}

function ImageProgressRing({ progress, paused, onClick }: { progress: number; paused: boolean; onClick: () => void }) {
  const R = 13;
  const C = 2 * Math.PI * R;
  const indeterminate = !paused && progress <= 0;
  return (
    <div className="relative w-9 h-9 text-white">
      <svg viewBox="0 0 36 36" className="w-9 h-9 -rotate-90">
        <circle cx="18" cy="18" r={R} fill="none" strokeWidth="3" className="stroke-white/25" />
        {!indeterminate && (
          <circle
            cx="18"
            cy="18"
            r={R}
            fill="none"
            strokeWidth="3"
            strokeLinecap="round"
            className="stroke-white"
            strokeDasharray={C}
            strokeDashoffset={C * (1 - Math.min(1, Math.max(0, progress)))}
          />
        )}
      </svg>
      {indeterminate && (
        <svg viewBox="0 0 36 36" className="absolute inset-0 w-9 h-9 -rotate-90 animate-spin">
          <circle cx="18" cy="18" r={R} fill="none" strokeWidth="3" strokeLinecap="round" className="stroke-white" strokeDasharray={`${C * 0.3} ${C}`} />
        </svg>
      )}
      <button
        type="button"
        aria-label={paused ? "Продолжить отправку" : "Отменить отправку"}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className="absolute inset-0 flex items-center justify-center"
      >
        {paused ? <Play className="w-3.5 h-3.5" /> : <X className="w-4 h-4" />}
      </button>
    </div>
  );
}

export const ImageBubble = memo(function ImageBubble({
  msg,
  isMe,
  attachment,
  upload,
  groupKeyB64,
  showGroupSender,
  groupSenderName,
  groupSenderColor,
  groupSenderAvatar,
  onOpenSenderProfile,
  onContextMenu,
  innerRef,
  onOpenForwardSource,
  localPreviewUrl,
  onFileCancel,
  onFileResume,
  onFileOpen,
  replyNode,
}: ImageBubbleProps) {
  const meta = attachment.meta;
  const isFileBacked = msg?.type === "file";
  const caption = (attachment.caption || "").trim();
  const hasCaption = caption.length > 0;
  const time = msg?.created_at
    ? new Date(msg.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";

  const previewUrl =
    localPreviewUrl ?? (upload ? (msg as any)?._localPreviewUrl : undefined) ?? undefined;

  const metaW = Number(attachment.width) || 0;
  const metaH = Number(attachment.height) || 0;
  const cached = getCachedMediaDimensions(meta.path, meta.size);
  const fallbackDims = cached ?? getCachedMediaDimensions(meta.path, meta.size);
  const [measured, setMeasured] = useState<{ w: number; h: number } | null>(
    metaW > 0 && metaH > 0 ? { w: metaW, h: metaH } : null,
  );
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [imageLoadFailed, setImageLoadFailed] = useState(false);
  const sceneRef = useRef<HTMLDivElement>(null);
  const touchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);

  const clearTouchTimer = () => {
    if (touchTimerRef.current) {
      clearTimeout(touchTimerRef.current);
      touchTimerRef.current = null;
    }
  };
  const handleTouchStart = (e: React.TouchEvent) => {
    clearTouchTimer();
    touchTimerRef.current = setTimeout(() => {
      suppressClickRef.current = true;
      try {
        navigator.vibrate?.(30);
      } catch {
        /* ignore */
      }
      const rect = sceneRef.current?.getBoundingClientRect();
      if (rect) onContextMenu?.(e as unknown as React.MouseEvent, msg, isMe, rect);
    }, 500);
  };

  const knownDims =
    measured ??
    (metaW > 0 && metaH > 0
      ? { w: metaW, h: metaH }
      : previewUrl && (msg as any)?._localWidth
        ? { w: Number((msg as any)._localWidth), h: Number((msg as any)._localHeight) }
        : fallbackDims);

  const hasDims = Boolean(knownDims && knownDims.w > 0 && knownDims.h > 0);
  const resolvedBlob = useAttachmentImageUrl(
    meta,
    attachment.keyUserId,
    groupKeyB64,
    Boolean(!previewUrl && meta.path && meta.nonce),
  );
  const attachmentFailed =
    !previewUrl && (resolvedBlob.status === "corrupted" || resolvedBlob.status === "denied");
  const showFileFallback = isFileBacked && (imageLoadFailed || attachmentFailed);
  useEffect(() => {
    setImageLoadFailed(false);
  }, [meta.path, meta.nonce, previewUrl]);
  const lightboxSrc = previewUrl ?? (resolvedBlob.status === "ready" ? resolvedBlob.url : null);
  const geometry = useMemo(
    () =>
      computeMediaGeometry(
        hasDims ? { w: knownDims!.w, h: knownDims!.h } : { w: 4, h: 3 },
        { maxW: 420, maxH: 480, minW: 120 },
      ),
    [hasDims, knownDims?.w, knownDims?.h],
  );

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const rect = (sceneRef.current ?? (e.currentTarget as HTMLElement)).getBoundingClientRect();
    onContextMenu?.(e, msg, isMe, rect);
  };

  const handleDecoded = (size: { width: number; height: number }) => {
    if (size.width <= 0 || size.height <= 0) return;
    const same = knownDims && knownDims.w === size.width && knownDims.h === size.height;
    if (!same) {
      const sceneEl = sceneRef.current;
      let aboveViewport = false;
      let delta = 0;
      if (sceneEl) {
        const rect = sceneEl.getBoundingClientRect();
        if (rect.bottom < 0) {
          aboveViewport = true;
          const prevGeom = computeMediaGeometry(
            knownDims ?? { w: 4, h: 3 },
            { maxW: 420, maxH: 480, minW: 120 },
          );
          const nextGeom = computeMediaGeometry(
            { w: size.width, h: size.height },
            { maxW: 420, maxH: 480, minW: 120 },
          );
          delta = nextGeom.boxH - prevGeom.boxH;
        }
      }
      setMeasured({ w: size.width, h: size.height });
      rememberMediaDimensions(meta.path, meta.size, size.width, size.height);
      // Компенсация сдвига только если фото выше вьюпорта (родитель не ререндерится).
      if (aboveViewport && Math.abs(delta) > 0.5 && sceneEl) {
        requestAnimationFrame(() => {
          let node: HTMLElement | null = sceneEl.parentElement;
          while (node) {
            const style = getComputedStyle(node);
            if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
              node.scrollTop += delta;
              break;
            }
            node = node.parentElement;
          }
        });
      }
    } else {
      rememberMediaDimensions(meta.path, meta.size, size.width, size.height);
    }
  };

  const attachmentArg = previewUrl
    ? null
    : { meta, keyUserId: attachment.keyUserId, groupKeyB64 };

  const uploading = upload?.status === "uploading";
  const paused = upload?.status === "paused";
  const failed = upload?.status === "error";
  const progress = upload && upload.total > 0 ? upload.loaded / upload.total : 0;

  const hasBackdrop = hasCaption && geometry.mode === "fit" && geometry.boxW < 400;

  const sceneStyle: React.CSSProperties =
    geometry.mode === "tall"
      ? {
          height: "min(480px, 60dvh)",
          width: `min(${Math.round(geometry.boxW)}px, 100%)`,
        }
      : hasBackdrop
        ? {
            width: "100%",
            height: Math.round(geometry.boxH),
          }
        : {
            width: `min(${Math.round(geometry.boxW)}px, 100%)`,
            aspectRatio: `${geometry.boxW} / ${geometry.boxH}`,
          };

  return (
    <div
      data-message-id={String(msg.id ?? "")}
      onContextMenu={handleContextMenu}
      onTouchStart={handleTouchStart}
      onTouchEnd={clearTouchTimer}
      onTouchMove={clearTouchTimer}
      onTouchCancel={clearTouchTimer}
      className={cn(
        "flex items-end gap-2 group relative select-none [-webkit-touch-callout:none]",
        isMe ? "flex-row-reverse" : "flex-row",
      )}
    >
      {showGroupSender && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenSenderProfile?.(msg.sender_id);
          }}
          className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0 overflow-hidden mb-0.5 cursor-pointer hover:opacity-80 transition-opacity"
          style={{ backgroundColor: groupSenderAvatar?.color || "#27272a", color: "#fff" }}
          title={groupSenderName || undefined}
        >
          {groupSenderAvatar && (groupSenderAvatar.src || groupSenderAvatar.path || groupSenderAvatar.media) ? (
            <SecureAvatar
              src={groupSenderAvatar.src}
              bucket="avatars"
              path={groupSenderAvatar.path || undefined}
              nonce={groupSenderAvatar.nonce}
              mime={groupSenderAvatar.mime}
              media={groupSenderAvatar.media}
              fallback={groupSenderAvatar.fallback || groupSenderName?.[0]?.toUpperCase()}
              className="w-full h-full object-cover"
            />
          ) : (
            groupSenderAvatar?.fallback || groupSenderName?.[0]?.toUpperCase() || "?"
          )}
        </button>
      )}

      <div className={cn("flex flex-col min-w-0 max-w-full", isMe ? "items-end" : "items-start")}>
        {showGroupSender && groupSenderName && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenSenderProfile?.(msg.sender_id);
            }}
            className="block text-[12px] font-bold leading-tight truncate max-w-[220px] cursor-pointer hover:underline mb-1"
            style={{ color: groupSenderColor || "#4dabf7" }}
          >
            {groupSenderName}
          </button>
        )}
        {replyNode}

        <div
          ref={innerRef}
          data-image-bubble="true"
          className={cn(
            "relative w-fit max-w-[min(420px,100%)] rounded-2xl overflow-hidden shadow-sm",
            isMe ? "rounded-br-md" : "rounded-bl-md",
            hasCaption && (isMe ? "bg-primary text-primary-foreground" : "bg-zinc-800/80 border border-white/5 text-zinc-100"),
          )}
        >
          {msg.forward && (
            <div className="absolute top-0 inset-x-0 z-20">
              <div className="bg-black/35 backdrop-blur-sm text-white/80 px-3 py-1.5 text-xs">
                <ForwardedHeader forward={msg.forward} isMe={isMe} onOpen={onOpenForwardSource} />
              </div>
            </div>
          )}

          <div
            ref={sceneRef}
            data-image-scene="true"
            className="relative overflow-hidden bg-zinc-900/60 cursor-pointer"
            style={sceneStyle}
            onClick={() => {
              if (showFileFallback) {
                onFileOpen?.(msg);
                return;
              }
              if (suppressClickRef.current) {
                suppressClickRef.current = false;
                return;
              }
              if (!paused && !failed) setLightboxOpen(true);
            }}
          >
            {hasBackdrop && (
              <div
                aria-hidden="true"
                className="absolute inset-0 pointer-events-none"
                style={{
                  background:
                    "linear-gradient(135deg, #1b1b1f 0%, #0d0d10 100%)",
                }}
              />
            )}
            <div
              className={cn(
                "relative w-full h-full flex items-center justify-center",
                geometry.mode === "tall" && "justify-start",
              )}
            >
              {showFileFallback ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFileOpen?.(msg);
                  }}
                  className="w-full h-full min-h-[96px] flex flex-col items-center justify-center gap-1.5 p-3 bg-white/[0.04] text-center cursor-pointer"
                >
                  <TbFile className="w-6 h-6 text-white/60" />
                  <span className="max-w-full truncate text-xs font-medium text-white/85">
                    {meta.name || "Файл"}
                  </span>
                  <span className="text-[10px] text-white/50 tabular-nums">
                    {formatBytes(Number(meta.size) || 0)}
                  </span>
                  {onFileOpen && (
                    <span className="text-[11px] text-primary">Открыть файл</span>
                  )}
                </button>
              ) : previewUrl || (meta.path && meta.nonce) ? (
                <SecureImage
                  bucket="files"
                  attachment={attachmentArg}
                  src={previewUrl}
                  mime={meta.mime}
                  alt={caption || meta.name || "Фото"}
                  className={cn(
                    geometry.mode === "tall"
                      ? "w-full h-full object-cover"
                      : "max-w-full max-h-full object-contain",
                  )}
                  style={
                    geometry.mode === "tall"
                      ? { objectPosition: "50% 0%" }
                      : undefined
                  }
                  loading={msg?.id ? "lazy" : "eager"}
                  fetchPriority={uploading ? "high" : "auto"}
                  draggable={false}
                  onDecoded={handleDecoded}
                  onError={() => setImageLoadFailed(true)}
                  fallback={
                    <div
                      className="w-full h-full flex items-center justify-center bg-white/[0.04]"
                      style={{
                        aspectRatio: `${geometry.boxW} / ${geometry.boxH}`,
                        containIntrinsicSize: `${Math.round(geometry.boxW)}px ${Math.round(geometry.boxH)}px`,
                      }}
                    >
                      <span className="text-[11px] text-white/40">Загрузка фото…</span>
                    </div>
                  }
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-white/[0.04] text-[11px] text-white/40">
                  Изображение недоступно
                </div>
              )}
            </div>

            {uploading && (
              <div className="absolute bottom-2 right-2 z-10 rounded-full bg-black/45 backdrop-blur-sm p-0.5">
                <ImageProgressRing
                  progress={progress}
                  paused={false}
                  onClick={() => onFileCancel?.(msg)}
                />
              </div>
            )}

            {(paused || failed) && (
              <div
                className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-black/55 backdrop-blur-[2px]"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="text-[11px] text-white/85">
                  {failed ? "Ошибка отправки" : "Отправка приостановлена"}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="rounded-full bg-primary text-primary-foreground text-[11px] font-medium px-3 py-1.5 flex items-center gap-1"
                    onClick={() => onFileResume?.(msg)}
                  >
                    <ResumeIcon className="w-3.5 h-3.5" />
                    Продолжить
                  </button>
                  <button
                    type="button"
                    className="rounded-full bg-white/15 text-white text-[11px] font-medium px-3 py-1.5"
                    onClick={() => onFileCancel?.(msg)}
                  >
                    Отмена
                  </button>
                </div>
              </div>
            )}

            {!hasCaption && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-16 bg-gradient-to-t from-black/55 to-transparent"
              >
                <div className="absolute bottom-2 right-2 rounded-full bg-black/35 backdrop-blur-[6px] px-1.5 py-0.5 text-[10px] text-white flex items-center gap-1 tabular-nums">
                  <span>{time}</span>
                  <DeliveryIcons status={msg.status} isMe={isMe} className="w-3 h-3" />
                </div>
              </div>
            )}
          </div>

          {hasCaption && (
            <div
              className={cn(
                "px-3 py-2 text-[15px] leading-snug whitespace-pre-wrap break-words",
                isMe ? "bg-primary text-primary-foreground" : "bg-zinc-800/80 text-zinc-100",
              )}
            >
              {caption}
              <span
                className={cn(
                  "float-right inline-flex items-center gap-1 pl-2 translate-y-0.5",
                  isMe ? "text-primary-foreground/60" : "text-zinc-500",
                )}
              >
                {msg.delivery_path && msg.delivery_path !== "direct" && (
                  <span className="opacity-70 text-[10px]">{msg.delivery_path === "mesh" ? "mesh" : "relay"}</span>
                )}
                {msg.is_edited && <span className="text-[10px] opacity-80">изм.</span>}
                <span className="text-[10px] font-medium tabular-nums">{time}</span>
                <DeliveryIcons status={msg.status} isMe={isMe} className="w-3.5 h-3.5" />
              </span>
            </div>
          )}
        </div>
      </div>

      <MediaLightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        src={lightboxSrc}
        alt={caption || meta.name || "Фото"}
        caption={caption}
        time={time}
        status={msg?.status}
        isMe={isMe}
      />
    </div>
  );
});

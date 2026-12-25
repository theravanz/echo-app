"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AnimatePresence,
  motion,
  useDragControls,
  useReducedMotion,
} from "framer-motion";
import { toast } from "sonner";
import {
  TbCamera,
  TbFile,
  TbFolderOpen,
  TbLoader2,
  TbLock,
  TbPaperclip,
  TbPhoto,
  TbPlayerPlayFilled,
  TbRefresh,
  TbVideo,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import {
  MAX_MEDIA_BATCH,
  applyRangeSelection,
  partitionMediaFiles,
} from "@/lib/media-drafts";
import {
  addFallbackGalleryFiles,
  clearFallbackGallery,
  invalidateGalleryCache,
  isPlaceholderThumbnail,
  type MediaAsset,
} from "@/lib/gallery";
import { formatDurationMs } from "@/lib/image-edit";
import { useRecentMedia } from "@/hooks/echo/use-recent-media";
import { registerNavLayer } from "@/lib/back-nav";

export interface AttachmentSheetProps {
  open: boolean;
  isMobile: boolean;
  onClose: () => void;
  /** Не-медиа файлы из вкладки File уходят прежним путём (без сжатия). */
  onSendFile: (file: File, options?: { asDocument?: boolean }) => void;
  /** «Далее (N)»: прочитать выбранные assetId и открыть MediaPreviewModal. */
  onNextAssetIds: (ids: string[]) => Promise<void> | void;
  /** Медиа из вкладки File → черновики → MediaPreviewModal. */
  onMediaFilesFromFileTab: (files: File[]) => Promise<void> | void;
  /** Фото с камеры → сразу черновик и MediaPreviewModal. */
  onCameraCapture: (file: File) => Promise<void> | void;
}

const MAX_BATCH = MAX_MEDIA_BATCH;

type DragSelectMode = "select" | "deselect";

interface DragSelectGesture {
  pointerId: number;
  startIndex: number;
  currentIndex: number;
  mode: DragSelectMode;
  captureEl: HTMLElement | null;
}

/**
 * Мобильная (< 768px) выдвижная шторка вложений:
 * нижняя панель с вкладками Gallery / File, плитка камеры, сетка превью,
 * кружки мультивыбора 1..10 и переход выбранных фото в MediaPreviewModal.
 * Этап 2: Gallery работает на fallback-провайдере с контрактом list_recent_media.
 */
export function AttachmentSheet(props: AttachmentSheetProps) {
  const { open, isMobile } = props;
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="pointer-events-none fixed inset-0 z-[70]">
      <AnimatePresence>
        {open && isMobile ? <AttachmentSheetContent key="attachment-sheet" {...props} /> : null}
      </AnimatePresence>
    </div>,
    document.body,
  );
}

/** Дата/время создания ассета для доступного имени плитки. */
function formatAssetDate(createdAt: number): { date: string; time: string } {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return { date: "", time: "" };
  const ms = createdAt < 1e12 ? createdAt * 1000 : createdAt;
  try {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return { date: "", time: "" };
    const date = d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
    const time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return { date, time };
  } catch {
    return { date: "", time: "" };
  }
}

function AttachmentSheetContent({
  onClose,
  onSendFile,
  onNextAssetIds,
  onMediaFilesFromFileTab,
  onCameraCapture,
}: AttachmentSheetProps) {
  const [tab, setTab] = useState<"gallery" | "file">("gallery");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const selectedIdsRef = useRef<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [brokenThumbs, setBrokenThumbs] = useState<Set<string>>(new Set());
  const [dragSelectActive, setDragSelectActive] = useState(false);
  const dragSelectRef = useRef<DragSelectGesture | null>(null);
  const suppressClickUntilRef = useRef(0);

  const reduceMotion = useReducedMotion();
  const dragControls = useDragControls();

  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const fallbackInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const fileTabInputRef = useRef<HTMLInputElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const {
    items,
    permission,
    loading,
    loadingMore,
    error,
    hasMore,
    providerKind,
    refresh,
    loadMore,
    requestPermission,
  } = useRecentMedia({ enabled: true, limit: 30 });

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const fallbackMode = providerKind === "fallback";
  const selectedCount = selectedIds.length;

  const setSelection = useCallback((next: string[]) => {
    selectedIdsRef.current = next;
    setSelectedIds(next);
  }, []);

  const applySelectionRange = useCallback(
    (mode: DragSelectMode, startIndex: number, endIndex: number) => {
      const orderedIds = itemsRef.current.map((a) => a.id);
      const prev = selectedIdsRef.current;
      const next = applyRangeSelection(prev, orderedIds, startIndex, endIndex, mode);
      if (next === prev) return;
      setSelection(next);
    },
    [setSelection],
  );

  const resolveSelectIndexAtPoint = (x: number, y: number): number | null => {
    if (typeof document === "undefined") return null;
    const el = document.elementFromPoint(x, y);
    const cell = el?.closest<HTMLElement>("[data-media-index]");
    if (!cell) return null;
    const raw = cell.dataset.mediaIndex;
    if (raw == null) return null;
    const index = Number(raw);
    return Number.isInteger(index) && index >= 0 ? index : null;
  };

  const applyDragAtPoint = (gesture: DragSelectGesture, x: number, y: number) => {
    const index = resolveSelectIndexAtPoint(x, y);
    if (index === null || index === gesture.currentIndex) return;
    gesture.currentIndex = index;
    applySelectionRange(gesture.mode, gesture.startIndex, index);
  };

  const beginDragSelect = (
    e: React.PointerEvent<HTMLSpanElement>,
    index: number,
    assetId: string,
  ) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (dragSelectRef.current) return;
    if (!itemsRef.current[index]) return;
    e.stopPropagation();
    const mode: DragSelectMode = selectedIdsRef.current.includes(assetId)
      ? "deselect"
      : "select";
    const gesture: DragSelectGesture = {
      pointerId: e.pointerId,
      startIndex: index,
      currentIndex: index,
      mode,
      captureEl: e.currentTarget,
    };
    dragSelectRef.current = gesture;
    suppressClickUntilRef.current = Number.POSITIVE_INFINITY;
    setDragSelectActive(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    try {
      navigator.vibrate?.(10);
    } catch {
      /* ignore */
    }
    applySelectionRange(mode, index, index);
  };

  const moveDragSelect = (e: React.PointerEvent<HTMLSpanElement>) => {
    const gesture = dragSelectRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    applyDragAtPoint(gesture, e.clientX, e.clientY);
  };

  const finishDragSelect = (
    e: React.PointerEvent<HTMLSpanElement>,
    cancelled = false,
  ) => {
    const gesture = dragSelectRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    if (!cancelled) applyDragAtPoint(gesture, e.clientX, e.clientY);
    dragSelectRef.current = null;
    suppressClickUntilRef.current = Date.now() + 350;
    setDragSelectActive(false);
    const captureEl = gesture.captureEl;
    try {
      if (captureEl && captureEl.hasPointerCapture(e.pointerId)) {
        captureEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }
  };

  const handleLostDragCapture = (e: React.PointerEvent<HTMLSpanElement>) => {
    const gesture = dragSelectRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    dragSelectRef.current = null;
    suppressClickUntilRef.current = Date.now() + 350;
    setDragSelectActive(false);
  };

  // Фокус-возврат, блокировка скролла body и очистка fallback-превью.
  useEffect(() => {
    prevFocusRef.current =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const raf = requestAnimationFrame(() => {
      panelRef.current?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && document.contains(prev)) {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
      clearFallbackGallery();
      invalidateGalleryCache();
    };
  }, []);

  // Android back / edge-swipe закрывает верхний слой (шторку).
  useEffect(
    () =>
      registerNavLayer({
        id: "attachment-sheet",
        priority: 76,
        isOpen: () => true,
        close: onClose,
      }),
    [onClose],
  );

  // Если провайдер вернул unsupported — вкладка Gallery скрыта, стартуем с File.
  const galleryUnsupported = error?.code === "unsupported";
  useEffect(() => {
    if (galleryUnsupported && tab !== "file") setTab("file");
  }, [galleryUnsupported, tab]);

  // Бесконечная пагинация: sentinel в конце скролла.
  useEffect(() => {
    if (!hasMore || loading || loadingMore || error) return;
    const root = scrollRef.current;
    const el = sentinelRef.current;
    if (!root || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { root, rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, loadingMore, error, loadMore]);

  const switchTab = (next: "gallery" | "file") => {
    if (next === tab) {
      scrollRef.current?.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
      return;
    }
    setTab(next);
    requestAnimationFrame(() => scrollRef.current?.scrollTo({ top: 0 }));
  };

  const toggleSelect = (asset: MediaAsset) => {
    const prev = selectedIdsRef.current;
    if (prev.includes(asset.id)) {
      setSelection(prev.filter((id) => id !== asset.id));
      return;
    }
    if (prev.length >= MAX_BATCH) {
      toast(`Можно выбрать до ${MAX_BATCH} файлов`);
      return;
    }
    if (prev.length === 0) {
      try {
        navigator.vibrate?.(10);
      } catch {
        /* ignore */
      }
    }
    setSelection([...prev, asset.id]);
  };

  const handleFallbackFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.currentTarget.value = "";
    if (!files.length) return;
    setBusy(true);
    try {
      const assets = await addFallbackGalleryFiles(files);
      const ids = assets.map((a) => a.id);
      await refresh();
      if (ids.length) {
        const prev = selectedIdsRef.current;
        const next = [...prev];
        let overflow = false;
        for (const id of ids) {
          if (next.includes(id)) continue;
          if (next.length >= MAX_BATCH) {
            overflow = true;
            break;
          }
          next.push(id);
        }
        if (overflow) toast(`Можно выбрать до ${MAX_BATCH} файлов`);
        if (next.length !== prev.length) setSelection(next);
      }
    } catch (err) {
      console.error("[ATTACHMENT-SHEET] fallback pick failed:", err);
      toast.error("Не удалось добавить файлы");
    } finally {
      setBusy(false);
    }
  };

  const handleCameraChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.currentTarget.value = "";
    if (!file) return;
    setBusy(true);
    try {
      await onCameraCapture(file);
    } catch (err) {
      console.error("[ATTACHMENT-SHEET] camera capture failed:", err);
      toast.error("Не удалось открыть фото");
    } finally {
      setBusy(false);
    }
  };

  const handleFileTabChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.currentTarget.value = "";
    if (!files.length) return;
    const { media, other } = partitionMediaFiles(files);
    for (const file of other) onSendFile(file, { asDocument: true });
    if (!media.length) return;
    setBusy(true);
    void (async () => {
      try {
        await onMediaFilesFromFileTab(media);
      } catch (err) {
        console.error("[ATTACHMENT-SHEET] file-tab media failed:", err);
        toast.error("Не удалось добавить файлы");
      } finally {
        setBusy(false);
      }
    })();
  };

  const handleNext = async () => {
    const ids = selectedIdsRef.current;
    if (!ids.length || busy) return;
    setBusy(true);
    try {
      await onNextAssetIds(ids);
    } catch (err) {
      console.error("[ATTACHMENT-SHEET] next failed:", err);
      toast.error("Не удалось подготовить выбранные файлы");
    } finally {
      setBusy(false);
    }
  };

  const handlePermissionAction = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await requestPermission();
    } catch (err) {
      console.error("[ATTACHMENT-SHEET] permission request failed:", err);
    } finally {
      setBusy(false);
    }
  };

  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([type="hidden"]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <>
      <motion.div
        key="attachment-sheet-scrim"
        ref={scrimRef}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        className="pointer-events-auto absolute inset-0 z-[70] bg-black/60 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <motion.div
        key="attachment-sheet-panel"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Вложения"
        tabIndex={-1}
        initial={reduceMotion ? { opacity: 0 } : { y: "100%" }}
        animate={reduceMotion ? { opacity: 1 } : { y: 0 }}
        exit={reduceMotion ? { opacity: 0 } : { y: "100%" }}
        transition={reduceMotion ? { duration: 0.15 } : { type: "spring", damping: 30, stiffness: 300 }}
        drag={reduceMotion ? false : "y"}
        dragListener={false}
        dragControls={dragControls}
        dragConstraints={{ top: 0, bottom: 0 }}
        dragElastic={{ top: 0, bottom: 0.6 }}
        onDrag={(_, info) => {
          if (scrimRef.current) {
            scrimRef.current.style.opacity = String(Math.max(0.15, 1 - info.offset.y / 320));
          }
        }}
        onDragEnd={(_, info) => {
          if (scrimRef.current) scrimRef.current.style.opacity = "";
          if (info.offset.y > 120 || info.velocity.y > 600) onClose();
        }}
        onKeyDown={onPanelKeyDown}
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        className="pointer-events-auto absolute inset-x-0 bottom-0 z-[71] flex h-[min(78dvh,680px)] flex-col overflow-hidden rounded-t-[20px] border-t border-white/10 bg-zinc-950 shadow-2xl outline-none"
      >
        {/* Grabber (drag-to-dismiss) */}
        <div
          className="flex shrink-0 touch-none justify-center pb-1 pt-2.5"
          onPointerDown={(e) => dragControls.start(e)}
        >
          <div className="h-1 w-10 rounded-full bg-white/20" />
        </div>

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pb-2">
          <div className="min-w-0">
            <div className="truncate text-[15px] font-semibold text-zinc-100">
              {tab === "gallery" && selectedCount > 0 ? `Выбрано: ${selectedCount}` : "Вложения"}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {tab === "gallery" && (error || permission === "limited" || permission === "denied") && (
              <button
                type="button"
                aria-label="Обновить"
                disabled={busy || loading}
                onClick={() => void refresh()}
                className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-40"
              >
                <TbRefresh className="h-4 w-4" />
              </button>
            )}
            {tab === "gallery" && (
              <button
                type="button"
                disabled={selectedCount === 0 || busy}
                onClick={() => void handleNext()}
                className="flex h-9 items-center gap-1.5 rounded-full bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground transition-opacity disabled:opacity-40"
              >
                {busy && selectedCount > 0 && <TbLoader2 className="h-4 w-4 animate-spin" />}
                {`Далее (${selectedCount})`}
              </button>
            )}
          </div>
        </div>

        {/* Content */}
        {tab === "gallery" && !galleryUnsupported ? (
          <div
            id="attachment-sheet-gallery"
            role="tabpanel"
            aria-labelledby="attachment-sheet-tab-gallery"
            ref={scrollRef}
            onClickCapture={(e) => {
              if (Date.now() < suppressClickUntilRef.current) {
                suppressClickUntilRef.current = 0;
                e.preventDefault();
                e.stopPropagation();
              }
            }}
            className={cn(
              "min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3",
              dragSelectActive ? "touch-none" : "touch-pan-y",
            )}
          >
            {fallbackMode && (
              <div className="mx-2 mb-2 mt-1 flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] p-2">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <TbFolderOpen className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium text-zinc-200">
                    Выбрать из файлов
                  </div>
                  <div className="truncate text-[11px] text-zinc-500">
                    Фото и видео с устройства
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => fallbackInputRef.current?.click()}
                  className="h-8 shrink-0 rounded-lg bg-primary px-3 text-[12px] font-semibold text-primary-foreground disabled:opacity-50"
                >
                  Выбрать
                </button>
              </div>
            )}

            {permission === "denied" || permission === "restricted" ? (
              <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-white/[0.06] text-zinc-400">
                  <TbLock className="h-7 w-7" />
                </div>
                <div className="text-[13px] leading-relaxed text-zinc-300">
                  Разрешите доступ к фото и видео в настройках
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePermissionAction()}
                    className="h-9 rounded-full bg-primary px-4 text-[12px] font-semibold text-primary-foreground disabled:opacity-50"
                  >
                    Открыть настройки
                  </button>
                  <button
                    type="button"
                    disabled={busy || loading}
                    onClick={() => void refresh()}
                    className="h-9 rounded-full bg-white/10 px-4 text-[12px] font-semibold text-zinc-200 disabled:opacity-50"
                  >
                    Повторить
                  </button>
                </div>
              </div>
            ) : (
              <>
                {permission === "limited" && (
                  <div className="mx-2 mb-2 flex items-center gap-2 rounded-xl border border-amber-400/20 bg-amber-400/10 px-2.5 py-2 text-[12px] text-amber-200">
                    <span className="min-w-0 flex-1">Доступ к выбранным фото</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handlePermissionAction()}
                      className="shrink-0 font-semibold text-primary disabled:opacity-50"
                    >
                      Разрешить все
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-3 gap-[2px] px-[2px]">
                  {/* Камера */}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label="Сделать фото"
                    onClick={() => cameraInputRef.current?.click()}
                    className="flex aspect-square flex-col items-center justify-center gap-1.5 bg-white/[0.04] text-zinc-400 transition-colors active:bg-white/[0.08] disabled:opacity-50"
                  >
                    <TbCamera className="h-7 w-7" />
                    <span className="text-[11px] font-medium">Камера</span>
                  </button>

                  {loading
                    ? Array.from({ length: 8 }).map((_, i) => (
                        <div
                          key={`sheet-skeleton-${i}`}
                          className="aspect-square animate-pulse bg-white/[0.04]"
                        />
                      ))
                    : items.map((asset, index) => {
                        const number = selectedIds.indexOf(asset.id) + 1;
                        const selected = number > 0;
                        const broken =
                          brokenThumbs.has(asset.id) || isPlaceholderThumbnail(asset.thumbnailUrl);
                        const { date, time } = formatAssetDate(asset.createdAt);
                        const duration =
                          asset.durationMs !== null && asset.durationMs > 0
                            ? formatDurationMs(asset.durationMs)
                            : "";
                        const ariaLabel =
                          asset.mediaType === "video"
                            ? `Видео${duration ? `, ${duration}` : ""}${date ? `, ${date}` : ""}`
                            : `Фото${date ? `, ${date}` : ""}${time ? ` ${time}` : ""}`;
                        return (
                          <div
                            key={asset.id}
                            data-media-index={index}
                            role="checkbox"
                            aria-checked={selected}
                            aria-label={ariaLabel}
                            tabIndex={0}
                            onClick={() => toggleSelect(asset)}
                            onKeyDown={(e) => {
                              if (e.key === " " || e.key === "Enter") {
                                e.preventDefault();
                                toggleSelect(asset);
                              }
                            }}
                            className={cn(
                              "relative aspect-square cursor-pointer select-none overflow-hidden rounded-[2px] bg-zinc-900 transition-transform duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
                              selected && "scale-[0.96] ring-2 ring-primary/70",
                            )}
                            style={{ WebkitTouchCallout: "none" } as React.CSSProperties}
                          >
                            {broken ? (
                              <div className="flex h-full w-full items-center justify-center bg-zinc-900 text-zinc-600">
                                {asset.mediaType === "video" ? (
                                  <TbVideo className="h-7 w-7" />
                                ) : (
                                  <TbPhoto className="h-7 w-7" />
                                )}
                              </div>
                            ) : (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={asset.thumbnailUrl}
                                alt=""
                                loading="lazy"
                                decoding="async"
                                draggable={false}
                                onError={() =>
                                  setBrokenThumbs((prev) => {
                                    const next = new Set(prev);
                                    next.add(asset.id);
                                    return next;
                                  })
                                }
                                className="h-full w-full object-cover"
                              />
                            )}

                            <div
                              className={cn(
                                "pointer-events-none absolute inset-0 transition-colors",
                                selected ? "bg-black/20" : "bg-transparent",
                              )}
                            />

                            {asset.mediaType === "video" && (
                              <>
                                <span className="pointer-events-none absolute left-1 top-1 rounded-full bg-black/50 p-1 text-white">
                                  <TbPlayerPlayFilled className="h-3 w-3" />
                                </span>
                                {asset.durationMs !== null && asset.durationMs > 0 && (
                                  <span className="pointer-events-none absolute bottom-1 right-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] tabular-nums text-white">
                                    {formatDurationMs(asset.durationMs)}
                                  </span>
                                )}
                              </>
                            )}

                            <span
                              aria-hidden="true"
                              onPointerDown={(e) => beginDragSelect(e, index, asset.id)}
                              onPointerMove={moveDragSelect}
                              onPointerUp={(e) => finishDragSelect(e)}
                              onPointerCancel={(e) => finishDragSelect(e, true)}
                              onLostPointerCapture={handleLostDragCapture}
                              onClick={(e) => e.stopPropagation()}
                              style={{ WebkitTouchCallout: "none" } as React.CSSProperties}
                              className={cn(
                                "absolute right-1 top-1 flex h-7 w-7 touch-none cursor-pointer select-none items-center justify-center rounded-full border-2 text-[11px] font-semibold shadow-lg transition-colors",
                                selected
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-white bg-black/50 text-transparent",
                              )}
                            >
                              {selected ? number : ""}
                            </span>
                          </div>
                        );
                      })}
                </div>

                {!loading && items.length === 0 && !error && (
                  <div className="px-6 py-8 text-center text-[12px] leading-relaxed text-zinc-500">
                    {fallbackMode
                      ? "Нет выбранных файлов. Нажмите «Выбрать», чтобы добавить фото или видео."
                      : "Нет фото и видео"}
                  </div>
                )}

                {loadingMore && (
                  <div className="flex justify-center py-3 text-zinc-500">
                    <TbLoader2 className="h-4 w-4 animate-spin" />
                  </div>
                )}

                {error && !loading && (
                  <div className="flex flex-col items-center gap-2 py-3 text-center">
                    <div className="text-[12px] text-red-400">Не удалось загрузить галерею</div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void refresh()}
                      className="h-8 rounded-full bg-white/10 px-3.5 text-[12px] font-semibold text-zinc-200 disabled:opacity-50"
                    >
                      Повторить
                    </button>
                  </div>
                )}

                <div ref={sentinelRef} className="h-1 w-full" aria-hidden="true" />
              </>
            )}
          </div>
        ) : (
          <div
            id="attachment-sheet-file"
            role="tabpanel"
            aria-labelledby="attachment-sheet-tab-file"
            ref={scrollRef}
            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-3 py-2"
          >
            <button
              type="button"
              disabled={busy}
              onClick={() => fileTabInputRef.current?.click()}
              className="flex w-full items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.04] p-4 text-left transition-colors hover:bg-white/[0.07] active:scale-[0.99] disabled:opacity-50"
            >
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <TbPaperclip className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-zinc-100">Выбрать файл</div>
                <div className="text-[12px] text-zinc-500">
                  Документы, архивы и любые другие файлы
                </div>
              </div>
              {busy && <TbLoader2 className="h-4 w-4 shrink-0 animate-spin text-zinc-400" />}
            </button>
            <div className="mt-3 rounded-xl bg-white/[0.03] px-3 py-2 text-[11px] leading-relaxed text-zinc-500">
              Файлы до 10 МБ, шифруются E2EE. Изображения и видео откроются в редакторе.
            </div>
          </div>
        )}

        {/* Bottom tabs */}
        <div
          role="tablist"
          aria-label="Вложения"
          className="flex shrink-0 border-t border-white/10 bg-zinc-950/95 backdrop-blur"
        >
          {!galleryUnsupported && (
            <button
              id="attachment-sheet-tab-gallery"
              type="button"
              role="tab"
              aria-selected={tab === "gallery"}
              aria-controls="attachment-sheet-gallery"
              onClick={() => switchTab("gallery")}
              className={cn(
                "relative flex h-12 min-h-[44px] flex-1 items-center justify-center gap-2 text-[13px] font-semibold transition-colors",
                tab === "gallery" ? "text-primary" : "text-zinc-500",
              )}
            >
              {tab === "gallery" && (
                <span className="absolute left-1/2 top-0 h-0.5 w-8 -translate-x-1/2 rounded-full bg-primary" />
              )}
              <TbPhoto className="h-5 w-5" />
              Gallery
            </button>
          )}
          <button
            id="attachment-sheet-tab-file"
            type="button"
            role="tab"
            aria-selected={tab === "file"}
            aria-controls="attachment-sheet-file"
            onClick={() => switchTab("file")}
            className={cn(
              "relative flex h-12 min-h-[44px] flex-1 items-center justify-center gap-2 text-[13px] font-semibold transition-colors",
              tab === "file" ? "text-primary" : "text-zinc-500",
            )}
          >
            {tab === "file" && (
              <span className="absolute left-1/2 top-0 h-0.5 w-8 -translate-x-1/2 rounded-full bg-primary" />
            )}
            <TbFile className="h-5 w-5" />
            File
          </button>
        </div>

        {/* Hidden inputs: fallback gallery picker, camera capture, File tab */}
        <input
          ref={fallbackInputRef}
          type="file"
          accept="image/*,video/*"
          multiple
          className="hidden"
          onChange={(e) => void handleFallbackFiles(e)}
        />
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => void handleCameraChange(e)}
        />
        <input
          ref={fileTabInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileTabChange}
        />
      </motion.div>
    </>
  );
}

"use client";

import { memo, useId } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { TbPin } from "react-icons/tb";
import { cn } from "@/lib/utils";
import { parseFileMeta } from "@/lib/files";
import { forwardPreviewLabel } from "@/lib/forward-meta";
import type { Message } from "@/hooks/echo/types";

interface PinnedMessagesBarProps {
  pins: Message[];
  activeIndex: number;
  accentColor: string;
  onActivate: () => void;
  onOpenList: () => void;
  resolveSenderName?: (senderId: string) => string;
}

/** Короткое однострочное превью закрепа (текст/медиа). */
export function getPinnedMessagePreview(msg: Message): string {
  switch (msg.type) {
    case "voice":
      return "Голосовое сообщение";
    case "file": {
      const meta = parseFileMeta(msg.content);
      return meta?.name ? `Файл · ${meta.name}` : "Файл";
    }
    case "sticker":
      return "Стикер";
    case "gif":
      return "GIF";
    case "call_log":
      return msg.call_status === "missed" ? "Пропущенный звонок" : "Звонок";
    default: {
      const text = (msg.content || "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return text || (msg.forward ? forwardPreviewLabel(msg.forward) : "Сообщение");
    }
  }
}

function PinnedBarIcon() {
  return (
    <span className="flex items-center gap-1" aria-hidden="true">
      <TbPin className="w-[17px] h-[17px]" />
      <span className="flex flex-col justify-center gap-[2.5px] w-[9px]">
        <span className="h-[1.5px] w-full rounded-full bg-current" />
        <span className="h-[1.5px] w-full rounded-full bg-current" />
        <span className="h-[1.5px] w-[70%] rounded-full bg-current" />
      </span>
    </span>
  );
}

export const PinnedMessagesBar = memo(function PinnedMessagesBar({
  pins,
  activeIndex,
  accentColor,
  onActivate,
  onOpenList,
  resolveSenderName,
}: PinnedMessagesBarProps) {
  const layoutId = useId();
  if (pins.length === 0) return null;

  const normalizedIndex =
    ((activeIndex % pins.length) + pins.length) % pins.length;
  const activePin = pins[normalizedIndex];
  const overflow = pins.length > 3;
  const slots = overflow ? [0, 1, 2, 3] : pins.map((_, i) => i);
  // 4+ закрепов: индикатор ходит по трём полным сегментам, а четвёртый
  // (полупрозрачный обрезанный) остаётся подсказкой «есть ещё».
  const activeSlot = overflow ? normalizedIndex % 3 : normalizedIndex;
  const preview = getPinnedMessagePreview(activePin);
  const senderName = resolveSenderName?.(activePin.sender_id);
  const previewText = senderName ? `${senderName}: ${preview}` : preview;

  return (
    <motion.div
      initial={{ opacity: 0, y: -8, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -8, scale: 0.985 }}
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
      className="relative z-20 mx-3 mt-1.5 shrink-0"
    >
      <div
        className={cn(
          "flex items-center gap-2.5 rounded-2xl border border-white/10",
          "bg-zinc-950/70 backdrop-blur-xl shadow-lg shadow-black/25",
          "px-3 py-2.5",
        )}
      >
        {/* Сегментированный индикатор закрепов слева. */}
        <div
          className="relative shrink-0 self-stretch overflow-hidden rounded-full"
          style={{ width: 2.5, minHeight: 36 }}
          aria-hidden="true"
        >
          <div
            className="absolute inset-0 grid"
            style={{
              gap: 2,
              // Для 4+ закрепов: 3 полных сегмента + один обрезанный (½).
              gridTemplateRows: overflow
                ? "1fr 1fr 1fr 0.5fr"
                : `repeat(${Math.max(1, pins.length)}, 1fr)`,
            }}
          >
            {slots.map((slot) => {
              const cropped = overflow && slot === 3;
              // Обрезанный сегмент — всегда подсказка, а не позиция закрепа.
              const isActive = !cropped && activeSlot === slot;
              return (
                <div
                  key={slot}
                  className="relative min-h-0 overflow-hidden rounded-full"
                  style={{
                    background: isActive
                      ? "transparent"
                      : cropped
                        ? "rgba(255,255,255,0.09)"
                        : "rgba(255,255,255,0.18)",
                  }}
                >
                  {isActive && (
                    <motion.span
                      layoutId={`pinned-segment-${layoutId}`}
                      className="absolute inset-0 rounded-full"
                      style={{ backgroundColor: accentColor }}
                      transition={{ type: "spring", stiffness: 460, damping: 34 }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Контент: заголовок + превью, вертикальный перелистыватель. */}
        <button
          type="button"
          onClick={onActivate}
          className="relative flex-1 min-w-0 h-[37px] overflow-hidden text-left focus:outline-none"
          aria-label="Перейти к закреплённому сообщению"
        >
          <AnimatePresence initial={false} mode="popLayout">
            <motion.div
              key={activePin.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.16, ease: "easeOut" }}
              className="absolute inset-0 flex flex-col justify-center"
            >
              <span
                className="block truncate text-[9.5px] font-bold uppercase tracking-[0.14em]"
                style={{ color: accentColor }}
              >
                Закреплённое сообщение
                {pins.length > 1 && (
                  <span className="ml-1.5 font-medium tracking-normal opacity-70">
                    {normalizedIndex + 1}/{pins.length}
                  </span>
                )}
              </span>
              <span className="mt-0.5 block truncate text-[12.5px] font-medium leading-4 text-zinc-200/90">
                {previewText}
              </span>
            </motion.div>
          </AnimatePresence>
        </button>

        {/* Кнопка списка всех закрепов: булавка + три полоски. */}
        <button
          type="button"
          onClick={onOpenList}
          className={cn(
            "shrink-0 grid place-items-center w-9 h-9 rounded-xl",
            "text-zinc-300/80 hover:text-white hover:bg-white/10 active:scale-95",
            "transition-colors transition-transform",
          )}
          aria-label="Все закреплённые сообщения"
        >
          <PinnedBarIcon />
        </button>
      </div>
    </motion.div>
  );
});

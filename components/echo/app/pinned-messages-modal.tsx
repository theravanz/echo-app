"use client";

import { useEffect } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { TbPin, TbPinnedOff, TbX } from "react-icons/tb";
import { cn, formatRelativeTime } from "@/lib/utils";
import type { Message } from "@/hooks/echo/types";
import { getPinnedMessagePreview } from "./pinned-messages-bar";

interface PinnedMessagesModalProps {
  open: boolean;
  pins: Message[];
  accentColor: string;
  onClose: () => void;
  onSelect: (message: Message) => void;
  onUnpin: (message: Message) => void;
  resolveSenderName?: (senderId: string) => string;
}

export function PinnedMessagesModal({
  open,
  pins,
  accentColor,
  onClose,
  onSelect,
  onUnpin,
  resolveSenderName,
}: PinnedMessagesModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="pins-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-[10020] bg-black/55 backdrop-blur-sm"
            onClick={onClose}
          />
          <motion.div
            key="pins-panel"
            initial={{ opacity: 0, y: 18, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 420, damping: 34 }}
            className={cn(
              "fixed z-[10021] left-1/2 top-[7%] -translate-x-1/2",
              "w-[min(92vw,540px)] max-h-[80dvh] flex flex-col overflow-hidden",
              "rounded-3xl border border-white/10 bg-zinc-950/95 backdrop-blur-2xl",
              "shadow-2xl shadow-black/50",
            )}
            role="dialog"
            aria-modal="true"
            aria-label="Закреплённые сообщения"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3 px-5 pt-4 pb-3 border-b border-white/[0.06]">
              <span
                className="grid place-items-center w-9 h-9 rounded-xl"
                style={{
                  backgroundColor: `color-mix(in srgb, ${accentColor} 18%, transparent)`,
                  color: accentColor,
                }}
              >
                <TbPin className="w-[19px] h-[19px]" />
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-[15px] font-semibold text-white">
                  Закреплённые сообщения
                </div>
                <div className="text-[11px] text-zinc-500">
                  {pins.length}{" "}
                  {pins.length === 1
                    ? "закреп"
                    : pins.length < 5
                      ? "закрепа"
                      : "закрепов"}
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="grid place-items-center w-9 h-9 rounded-xl text-zinc-400 hover:text-white hover:bg-white/10 transition-colors"
                aria-label="Закрыть"
              >
                <TbX className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto scrollbar-hide p-2">
              {pins.length === 0 ? (
                <div className="py-12 text-center text-sm text-zinc-500">
                  В этом чате пока нет закреплённых сообщений
                </div>
              ) : (
                <div className="space-y-1">
                  {pins.map((pin) => {
                    const sender = resolveSenderName?.(pin.sender_id);
                    return (
                      <div
                        key={pin.id}
                        className={cn(
                          "group flex items-start gap-2 rounded-2xl",
                          "hover:bg-white/[0.055] transition-colors",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => onSelect(pin)}
                          className="flex-1 min-w-0 text-left px-3 py-2.5"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {sender && (
                              <span
                                className="text-[11px] font-semibold shrink-0 max-w-[35%] truncate"
                                style={{ color: accentColor }}
                              >
                                {sender}
                              </span>
                            )}
                            <span className="text-[10px] text-zinc-500 shrink-0">
                              {pin.created_at
                                ? formatRelativeTime(pin.created_at)
                                : ""}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[13px] leading-5 text-zinc-200/90 line-clamp-2 break-words">
                            {getPinnedMessagePreview(pin)}
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => onUnpin(pin)}
                          className={cn(
                            "shrink-0 grid place-items-center w-8 h-8 mt-2 mr-2 rounded-xl",
                            "text-zinc-500 hover:text-red-400 hover:bg-red-500/10",
                            "opacity-70 md:opacity-0 md:group-hover:opacity-100 transition-all",
                          )}
                          aria-label="Открепить сообщение"
                          title="Открепить"
                        >
                          <TbPinnedOff className="w-[17px] h-[17px]" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>,
    document.body,
  );
}

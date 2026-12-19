"use client";

import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { TbX as X, TbLoader2 as Loader, TbArrowForwardUp as Forward } from "react-icons/tb";
import { cn } from "@/lib/utils";
import { SecureAvatar } from "./secure-avatar";
import type { Chat } from "@/hooks/echo/types";

const safeChar = (value?: string | null) =>
  (value || "?").trim().slice(0, 1).toUpperCase() || "?";

/**
 * Пикер целевого чата для пересылки сообщения.
 *
 * Портал в body: `fixed` не должен зависеть от transform-предков чата.
 * Пока идёт пересылка, закрытие и повторные клики блокируются, а в строке
 * выбранного чата крутится спиннер.
 */
export function ForwardChatPicker({
  open,
  chats,
  busyChatId,
  onSelect,
  onClose,
}: {
  open: boolean;
  chats: Chat[];
  busyChatId: string | null;
  onSelect: (chat: Chat) => void;
  onClose: () => void;
}) {
  if (!open || typeof document === "undefined") return null;

  // Каналы пересылкой не поддерживаются: публичный контент → E2E.
  const targets = chats.filter((chat) => chat.type !== "channel");
  const busy = Boolean(busyChatId);

  return createPortal(
    <motion.div
      key="forward-picker"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!busy) onClose();
      }}
      role="presentation"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: "spring", damping: 28, stiffness: 380 }}
        className="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-border/50 bg-background shadow-2xl dark:border-white/10"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Переслать сообщение"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border/40 px-4 py-3 dark:border-white/5">
          <div className="flex items-center gap-2">
            <Forward className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-bold">Переслать сообщение</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-black/5 hover:text-foreground disabled:opacity-40 dark:hover:bg-white/5"
            aria-label="Закрыть"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {targets.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-muted-foreground">
              Нет доступных чатов
            </div>
          ) : (
            targets.map((chat) => {
              const name = chat.display_name || chat.username || "Чат";
              return (
                <button
                  key={chat.id}
                  type="button"
                  onClick={() => onSelect(chat)}
                  disabled={busy}
                  className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-black/5 disabled:opacity-60 dark:hover:bg-white/5"
                >
                  <span
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-bold",
                      "bg-primary/15 text-primary",
                    )}
                  >
                    {chat.avatar_url || chat.avatar_storage_path || chat.avatar_media ? (
                      <SecureAvatar
                        src={chat.avatar_url}
                        bucket="avatars"
                        path={chat.avatar_storage_path}
                        nonce={chat.avatar_nonce}
                        mime={chat.avatar_mime}
                        media={chat.avatar_media}
                        fallback={safeChar(name)}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      safeChar(name)
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">{name}</span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {chat.type === "group" ? "Группа" : "Личный чат"}
                    </span>
                  </span>
                  {busyChatId === chat.id && (
                    <Loader className="h-4 w-4 shrink-0 animate-spin text-primary" />
                  )}
                </button>
              );
            })
          )}
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}

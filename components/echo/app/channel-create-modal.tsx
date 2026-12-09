"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import {
  TbX as X,
  TbSpeakerphone as ChannelIcon,
  TbLoader2 as Loader,
  TbPhoto as PhotoIcon,
  TbTrash as Trash,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import { registerNavLayer } from "@/lib/back-nav";
import { supabase } from "@/lib/supabase";
import {
  CHANNEL_MEDIA_BUCKET,
  getChannelClient,
  type Channel,
} from "@/lib/channel-api";

export interface ChannelCreateModalProps {
  open: boolean;
  onClose: () => void;
  /** Успешное создание: отдаём канал, чтобы открыть его и перечитать список. */
  onCreated?: (channel: Channel) => void;
}

function normalizeUsername(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
}

/**
 * Создание публичного канала.
 *
 * Только `echo-channel-service`: `POST /v1/channels`. Никаких прямых вставок
 * в БД и никакой криптографии. Аватар (опционально) грузится в публичный
 * bucket `channel-media`.
 */
export function ChannelCreateModal({ open, onClose, onCreated }: ChannelCreateModalProps) {
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [description, setDescription] = useState("");
  const [allowInFeed, setAllowInFeed] = useState(true);
  const [isPublic, setIsPublic] = useState(true);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // SSR/static-export: document доступен только после монтирования.
  const [mounted, setMounted] = useState(false);

  const usernameValid = /^[a-z0-9_]{3,32}$/.test(username);
  const canSubmit = !sending && name.trim().length >= 1 && usernameValid;

  useEffect(() => {
    setMounted(true);
  }, []);

  // BACK-NAV: системный back / Esc закрывает модалку (как крестик).
  useEffect(() => {
    if (!open) return;
    return registerNavLayer({
      id: "channel-create",
      priority: 130,
      isOpen: () => true,
      close: () => onClose(),
    });
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    setName("");
    setUsername("");
    setDescription("");
    setAllowInFeed(true);
    setIsPublic(true);
    setAvatarFile(null);
    setAvatarPreview((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, [open]);

  useEffect(() => {
    if (!avatarFile) {
      setAvatarPreview((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      return;
    }
    const url = URL.createObjectURL(avatarFile);
    setAvatarPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [avatarFile]);

  const handlePickAvatar = (files: FileList | null) => {
    const file = files?.[0];
    if (!fileInputRef.current) return;
    fileInputRef.current.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Аватар должен быть изображением");
      return;
    }
    setAvatarFile(file);
  };

  const uploadAvatar = async (): Promise<{ avatar_path: string; avatar_mime: string } | null> => {
    if (!avatarFile) return null;
    const ext = (avatarFile.name.split(".").pop() || "img").toLowerCase().slice(0, 8);
    const path = `avatars/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const mime = avatarFile.type || "image/*";
    const { error } = await supabase.storage.from(CHANNEL_MEDIA_BUCKET).upload(path, avatarFile, {
      cacheControl: "31536000",
      contentType: mime,
      upsert: false,
    });
    if (error) throw error;
    return { avatar_path: path, avatar_mime: mime };
  };

  const handleCreate = async () => {
    if (!canSubmit) return;
    const client = getChannelClient();
    if (!client) {
      toast.error("Сервис каналов не сконфигурирован");
      return;
    }
    setSending(true);
    try {
      const avatar = await uploadAvatar();
      const channel = await client.createChannel({
        name: name.trim(),
        username,
        description: description.trim() || null,
        is_public: isPublic,
        allow_in_feed: allowInFeed,
        avatar_path: avatar?.avatar_path ?? null,
        avatar_mime: avatar?.avatar_mime ?? null,
      });
      toast.success("Канал создан");
      onCreated?.(channel);
      onClose();
    } catch (error: any) {
      console.error("[CHANNEL] create failed:", error);
      const message =
        error?.code === "username_taken"
          ? "Этот username уже занят"
          : error?.code === "invalid_username"
            ? "Недопустимый username"
            : error?.message || "Не удалось создать канал";
      toast.error(message);
    } finally {
      setSending(false);
    }
  };

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={onClose}
          role="presentation"
        >
          <motion.div
            initial={{ opacity: 0, y: 16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.96 }}
            transition={{ type: "spring", damping: 28, stiffness: 320 }}
            role="dialog"
            aria-modal="true"
            aria-label="Новый канал"
            className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-background shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-white/5 px-4 py-3">
              <div className="flex items-center gap-2">
                <ChannelIcon className="h-5 w-5 text-primary" />
                <h3 className="text-sm font-bold">Новый канал</h3>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1 text-muted-foreground hover:bg-white/5 hover:text-foreground"
                aria-label="Закрыть"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="mb-4 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="relative flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-full border border-white/10 bg-white/5 text-muted-foreground"
                  aria-label="Загрузить аватар"
                >
                  {avatarPreview ? (
                    <img src={avatarPreview} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <PhotoIcon className="h-6 w-6" />
                  )}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(event) => handlePickAvatar(event.target.files)}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-foreground">Аватар канала</div>
                  <div className="text-[11px] text-muted-foreground">Публичный, без шифрования</div>
                </div>
                {avatarFile && (
                  <button
                    type="button"
                    onClick={() => setAvatarFile(null)}
                    className="rounded-lg p-1.5 text-muted-foreground hover:bg-white/5 hover:text-foreground"
                    aria-label="Удалить аватар"
                  >
                    <Trash className="h-4 w-4" />
                  </button>
                )}
              </div>

              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Название
              </label>
              <input
                value={name}
                onChange={(event) => setName(event.target.value.slice(0, 64))}
                placeholder="Например, Echo News"
                className="mb-3 w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm outline-none placeholder:text-muted-foreground/50 focus:border-primary/40"
              />

              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Username
              </label>
              <div className="mb-1 flex items-center rounded-xl border border-white/10 bg-white/5 px-3 focus-within:border-primary/40">
                <span className="text-sm text-muted-foreground">@</span>
                <input
                  value={username}
                  onChange={(event) => setUsername(normalizeUsername(event.target.value))}
                  placeholder="echo_news"
                  className="w-full bg-transparent py-2 pl-1 text-sm outline-none placeholder:text-muted-foreground/50"
                />
              </div>
              {username && !usernameValid && (
                <div className="mb-3 text-[11px] text-amber-400">
                  3–32 символа: латиница, цифры и «_».
                </div>
              )}
              {(!username || usernameValid) && <div className="mb-3" />}

              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Описание
              </label>
              <textarea
                value={description}
                onChange={(event) => setDescription(event.target.value.slice(0, 512))}
                rows={3}
                placeholder="О чём канал?"
                className="mb-3 w-full resize-y rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm outline-none placeholder:text-muted-foreground/50 focus:border-primary/40"
              />

              <button
                type="button"
                onClick={() => setAllowInFeed((v) => !v)}
                className="mb-2 flex w-full items-center justify-between rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-left"
              >
                <span className="text-xs">
                  <span className="block font-medium text-foreground">Показывать в ленте</span>
                  <span className="text-[11px] text-muted-foreground">Посты попадут в общий feed</span>
                </span>
                <span
                  className={cn(
                    "relative h-5 w-9 shrink-0 rounded-full transition-colors",
                    allowInFeed ? "bg-primary" : "bg-white/15",
                  )}
                >
                  <span
                    className={cn(
                      "absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all",
                      allowInFeed ? "left-[18px]" : "left-0.5",
                    )}
                  />
                </span>
              </button>

              <button
                type="button"
                onClick={() => setIsPublic((v) => !v)}
                className="mb-1 flex w-full items-center justify-between rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-left"
              >
                <span className="text-xs">
                  <span className="block font-medium text-foreground">Публичный канал</span>
                  <span className="text-[11px] text-muted-foreground">Виден всем по @username</span>
                </span>
                <span
                  className={cn(
                    "relative h-5 w-9 shrink-0 rounded-full transition-colors",
                    isPublic ? "bg-primary" : "bg-white/15",
                  )}
                >
                  <span
                    className={cn(
                      "absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all",
                      isPublic ? "left-[18px]" : "left-0.5",
                    )}
                  />
                </span>
              </button>
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-white/5 px-4 py-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-white/5 hover:text-foreground"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => void handleCreate()}
                disabled={!canSubmit}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition-all",
                  canSubmit
                    ? "bg-primary text-primary-foreground hover:opacity-90"
                    : "bg-white/5 text-muted-foreground opacity-50",
                )}
              >
                {sending && <Loader className="h-3.5 w-3.5 animate-spin" />}
                Создать
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

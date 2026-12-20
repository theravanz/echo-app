"use client";

/**
 * Экран фото канала: загрузка / удаление публичного аватара.
 * Открытие: тап по аватару или баннеру в редакторе канала.
 */
import type { ChangeEvent } from "react";
import { useState } from "react";
import { motion } from "framer-motion";
import { toast } from "sonner";
import { TbLoader2, TbPhotoUp, TbTrash } from "react-icons/tb";
import { cn } from "@/lib/utils";
import { channelAvatarUrl, type Channel } from "@/lib/channel-api";
import { ScreenShell } from "../screen-shell";
import { ChannelAvatar } from "../channel-avatar";
import type { ChannelDraftState } from "../lib/channel-profile-utils";

interface AvatarEditorScreenProps {
  channel: Channel;
  draft: ChannelDraftState;
  onBack: () => void;
  onPatch: (patch: Partial<ChannelDraftState>) => void;
  /** Загрузка в bucket + PATCH /v1/channels/{id}. */
  onSaveAvatar: (file: File) => Promise<void>;
  /** Очистка avatar_* + PATCH /v1/channels/{id}. */
  onRemoveAvatar: () => Promise<void>;
}

export function AvatarEditorScreen({
  channel,
  draft,
  onBack,
  onPatch,
  onSaveAvatar,
  onRemoveAvatar,
}: AvatarEditorScreenProps) {
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState(false);
  const busy = uploading || removing;
  const hasAvatar = Boolean(channelAvatarUrl(channel) || channel.avatar_url || channel.avatar_path);

  const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || busy) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Файл должен быть изображением");
      e.target.value = "";
      return;
    }
    const preview = URL.createObjectURL(file);
    onPatch({ avatarPreview: preview });
    setUploading(true);
    try {
      await onSaveAvatar(file);
      onPatch({ avatarPreview: null });
    } catch {
      // Текст ошибки уже показан в ChannelProfilePanel; возвращаем старый аватар.
      onPatch({ avatarPreview: null });
    } finally {
      URL.revokeObjectURL(preview);
      setUploading(false);
      e.target.value = "";
    }
  };

  const handleRemove = async () => {
    if (busy) return;
    setRemoving(true);
    try {
      await onRemoveAvatar();
      onPatch({ avatarPreview: null });
    } catch {
      // Ошибка показана в ChannelProfilePanel.
    } finally {
      setRemoving(false);
    }
  };

  return (
    <ScreenShell title="Фото канала" onBack={onBack}>
      <div className="flex flex-col items-center pt-4">
        <div className="relative">
          <ChannelAvatar
            channel={channel}
            preview={draft.avatarPreview}
            size={112}
            className="rounded-[32px] shadow-xl ring-4 ring-background"
          />
          {(uploading || removing) && (
            <span className="absolute inset-0 grid place-items-center rounded-[32px] bg-black/45">
              <TbLoader2 size={24} className="animate-spin text-white" />
            </span>
          )}
        </div>

        <label
          className={cn(
            "mt-4 inline-flex cursor-pointer items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-[13px] font-bold text-primary-foreground transition hover:opacity-90",
            busy && "pointer-events-none opacity-60",
          )}
        >
          {uploading ? <TbLoader2 size={16} className="animate-spin" /> : <TbPhotoUp size={16} />}
          {uploading ? "Загрузка…" : "Загрузить фото"}
          <input
            type="file"
            accept="image/*"
            className="hidden"
            disabled={busy}
            onChange={(e) => void handleFile(e)}
          />
        </label>

        {hasAvatar && (
          <motion.button
            type="button"
            whileTap={busy ? undefined : { scale: 0.97 }}
            disabled={busy}
            onClick={() => void handleRemove()}
            className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-red-500/10 px-4 py-2 text-[12px] font-semibold text-red-400 transition hover:bg-red-500/15 disabled:opacity-50"
          >
            {removing ? <TbLoader2 size={14} className="animate-spin" /> : <TbTrash size={14} />}
            {removing ? "Удаление…" : "Удалить фото"}
          </motion.button>
        )}
      </div>

      <p className="px-5 pb-4 pt-4 text-center text-[11px] leading-relaxed text-muted-foreground">
        Фото канала публичное, без шифрования.
      </p>
    </ScreenShell>
  );
}

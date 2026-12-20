"use client";

/**
 * Редактор канала = профиль канала в режиме редактирования.
 *   • баннер            → тап: экран фото канала (фон у канала не меняется)
 *   • аватар по центру  → тап: смена фото
 *   • название          → тап: редактор названия (до 64)
 *   • описание          → тап: редактор описания (до 512 в UI)
 *   • @username         → только просмотр/копирование ссылки
 *   • «Управление»      → подписчики; удаление — только owner
 */
import { motion } from "framer-motion";
import { toast } from "sonner";
import {
  TbCopy,
  TbPencil,
  TbTrash,
  TbUsers,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import type { Channel } from "@/lib/channel-api";
import { ScreenRow, ScreenShell, SectionTitle } from "../screen-shell";
import { ChannelAvatar } from "../channel-avatar";
import {
  channelBgPreset,
  channelShareUrl,
  formatSubscribers,
  type ChannelDraftState,
  type ChannelPanelScreen,
} from "../lib/channel-profile-utils";

interface ChannelEditorScreenProps {
  channel: Channel;
  draft: ChannelDraftState;
  isOwner: boolean;
  subscriberCount: number;
  onBack: () => void;
  onNavigate: (screen: ChannelPanelScreen) => void;
  onOpenSubscribers: () => void;
  onRequestDelete: () => void;
}

export function ChannelEditorScreen({
  channel,
  draft,
  isOwner,
  subscriberCount,
  onBack,
  onNavigate,
  onOpenSubscribers,
  onRequestDelete,
}: ChannelEditorScreenProps) {
  const handleCopyUsername = async () => {
    if (!channel.username) return;
    try {
      await navigator.clipboard.writeText(channelShareUrl(channel.username));
      toast.success("Ссылка скопирована");
    } catch {
      toast.error("Не удалось скопировать ссылку");
    }
  };

  return (
    <ScreenShell title="Редактирование" onBack={onBack}>
      {/* ── баннер: тап → экран фото канала ── */}
      <motion.button
        type="button"
        whileTap={{ scale: 0.995 }}
        onClick={() => onNavigate("avatar")}
        aria-label="Сменить фото канала"
        className={cn("relative block h-44 w-full", channelBgPreset(channel.id))}
      >
        <div className="absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-black/40 to-transparent" />
        <span className="absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-full bg-black/40 backdrop-blur-md transition hover:bg-black/55">
          <TbPencil size={16} />
        </span>
      </motion.button>

      {/* ── аватар по центру, как в профиле ── */}
      <div className="flex flex-col items-center px-5">
        <motion.button
          type="button"
          whileTap={{ scale: 0.95 }}
          onClick={() => onNavigate("avatar")}
          aria-label="Сменить фото канала"
          className="relative -mt-11"
        >
          <ChannelAvatar
            channel={channel}
            preview={draft.avatarPreview}
            size={88}
            className="rounded-[24px] shadow-xl ring-4 ring-background"
          />
          <span className="absolute -bottom-1 -right-1 grid h-7 w-7 place-items-center rounded-full bg-primary text-primary-foreground shadow-lg">
            <TbPencil size={13} />
          </span>
        </motion.button>
        <p className="mt-2 text-[11px] text-muted-foreground">Нажми на фото, чтобы сменить</p>

        {/* ── название: тап → редактор названия ── */}
        <motion.button
          type="button"
          whileTap={{ scale: 0.98 }}
          onClick={() => onNavigate("name")}
          className="mt-2 max-w-full px-2"
        >
          <span className="inline-flex max-w-full items-center gap-1.5 border-b border-dashed border-white/30 pb-0.5 text-[19px] font-bold">
            <span className="truncate">{draft.name}</span>
            <TbPencil size={13} className="shrink-0 text-muted-foreground" />
          </span>
        </motion.button>

        {/* ── описание: тап → редактор описания ── */}
        <motion.button
          type="button"
          whileTap={{ scale: 0.99 }}
          onClick={() => onNavigate("description")}
          className="mt-2.5 max-w-[88%]"
        >
          {draft.description ? (
            <span className="inline-block whitespace-pre-wrap border-b border-dashed border-white/20 pb-0.5 text-center text-[13px] leading-relaxed text-muted-foreground">
              {draft.description}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 border-b border-dashed border-white/20 pb-0.5 text-[13px] text-muted-foreground/70">
              <TbPencil size={12} />
              Добавить описание
            </span>
          )}
        </motion.button>

        {/* ── @username: только просмотр/копирование ── */}
        {channel.username && (
          <motion.button
            type="button"
            whileTap={{ scale: 0.97 }}
            onClick={() => void handleCopyUsername()}
            title="Скопировать ссылку на канал"
            className="mt-3.5 inline-flex items-center gap-1.5 rounded-full bg-white/5 px-3.5 py-1.5 text-[12px] font-medium text-muted-foreground transition hover:bg-white/10"
          >
            @{channel.username}
            <TbCopy size={12} />
          </motion.button>
        )}
      </div>

      {/* ── управление ── */}
      <SectionTitle>Управление</SectionTitle>
      <div className="mx-5 divide-y divide-white/5 overflow-hidden rounded-[20px] bg-muted">
        <ScreenRow
          icon={<TbUsers size={18} />}
          title="Подписчики"
          sub={formatSubscribers(subscriberCount)}
          onClick={onOpenSubscribers}
        />
        {isOwner && (
          <ScreenRow
            icon={<TbTrash size={18} />}
            title="Удалить канал"
            sub="Посты, подписчики и история"
            danger
            onClick={onRequestDelete}
          />
        )}
      </div>
    </ScreenShell>
  );
}

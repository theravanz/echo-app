"use client";

import { useEffect, useRef, useState } from "react";
import {
  TbBan,
  TbDots,
  TbLoader2,
  TbRefresh,
  TbSearch,
  TbUserCheck,
  TbUserMinus,
} from "react-icons/tb";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { ChannelBan, ChannelSubscriber } from "@/lib/channel-api";
import type { SubscriberListMode } from "@/hooks/echo/use-channel-subscribers";
import { SubscriberAvatar } from "../channel-avatar";
import { formatShortDate } from "../lib/channel-profile-utils";

interface SubscribersTabProps {
  mode: SubscriberListMode;
  onModeChange: (mode: SubscriberListMode) => void;
  query: string;
  onQueryChange: (query: string) => void;
  subscribers: ChannelSubscriber[];
  bans: ChannelBan[];
  subscribersTotal: number;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  busyId: string | null;
  viewerId?: string | null;
  onLoadMore: () => void | Promise<void>;
  onRetry: () => void | Promise<void>;
  onKick: (subscriber: ChannelSubscriber) => void;
  onBan: (subscriber: ChannelSubscriber) => void;
  onUnban: (ban: ChannelBan) => void;
}

export function SubscribersTab({
  mode,
  onModeChange,
  query,
  onQueryChange,
  subscribers,
  bans,
  subscribersTotal,
  loading,
  loadingMore,
  error,
  hasMore,
  busyId,
  viewerId,
  onLoadMore,
  onRetry,
  onKick,
  onBan,
  onUnban,
}: SubscribersTabProps) {
  const [input, setInput] = useState(query);
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;

  useEffect(() => {
    setInput(query);
  }, [query]);

  useEffect(() => {
    if (input === query) return;
    const timer = setTimeout(() => onQueryChangeRef.current(input), 250);
    return () => clearTimeout(timer);
  }, [input, query]);

  const list: (ChannelSubscriber | ChannelBan)[] = mode === "bans" ? bans : subscribers;
  const total =
    mode === "bans" ? Math.max(bans.length, list.length) : Math.max(subscribersTotal, subscribers.length);

  return (
    <div>
      <div className="relative">
        <TbSearch
          size={16}
          className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground/70"
        />
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Поиск по имени или @username"
          className="w-full rounded-2xl bg-muted py-2.5 pl-10 pr-4 text-[14px] outline-none placeholder:text-muted-foreground/60"
        />
      </div>

      <div className="mt-2 flex gap-1 rounded-[20px] bg-muted p-1">
        <button
          type="button"
          onClick={() => onModeChange("subscribers")}
          className={cn(
            "flex-1 rounded-2xl py-1.5 text-[12px] font-semibold transition",
            mode === "subscribers"
              ? "bg-white/10 text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Подписчики
        </button>
        <button
          type="button"
          onClick={() => onModeChange("bans")}
          className={cn(
            "flex-1 rounded-2xl py-1.5 text-[12px] font-semibold transition",
            mode === "bans"
              ? "bg-white/10 text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Забаненные
        </button>
      </div>

      <p className="pb-2 pt-3 text-[12px] text-muted-foreground">
        {list.length} из {total}
      </p>

      {loading && list.length === 0 && (
        <div className="flex items-center justify-center py-10 text-muted-foreground">
          <TbLoader2 size={22} className="animate-spin" />
        </div>
      )}

      {!loading && error && list.length === 0 && (
        <div className="flex flex-col items-center gap-2.5 py-10 text-center">
          <p className="text-[13px] text-muted-foreground">{error}</p>
          <button
            type="button"
            onClick={() => void onRetry()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-white/5 px-3 py-1.5 text-[12px] font-medium text-muted-foreground transition hover:bg-white/10 hover:text-foreground"
          >
            <TbRefresh size={14} /> Повторить
          </button>
        </div>
      )}

      {!loading && !error && list.length === 0 && (
        <div className="rounded-[20px] bg-muted px-4 py-8 text-center text-[13px] text-muted-foreground">
          {mode === "bans" ? "Забаненных нет" : "Пока нет подписчиков"}
        </div>
      )}

      {list.length > 0 && (
        <div className="divide-y divide-white/5 overflow-hidden rounded-[20px] bg-muted">
          {mode === "bans"
            ? (list as ChannelBan[]).map((ban) => (
                <SubscriberRow
                  key={ban.user_id}
                  item={ban}
                  isBan
                  busy={busyId === ban.user_id}
                  canAct
                  viewerId={viewerId}
                  onKick={onKick}
                  onBan={onBan}
                  onUnban={onUnban}
                />
              ))
            : (list as ChannelSubscriber[]).map((subscriber) => (
                <SubscriberRow
                  key={subscriber.user_id}
                  item={subscriber}
                  isBan={false}
                  busy={busyId === subscriber.user_id}
                  canAct={subscriber.user_id !== viewerId}
                  viewerId={viewerId}
                  onKick={onKick}
                  onBan={onBan}
                  onUnban={onUnban}
                />
              ))}
        </div>
      )}

      {error && list.length > 0 && (
        <p className="mt-3 text-center text-[12px] text-muted-foreground">{error}</p>
      )}

      {hasMore && (
        <button
          type="button"
          disabled={loadingMore}
          onClick={() => void onLoadMore()}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-muted py-2.5 text-[12px] font-semibold text-muted-foreground transition hover:bg-white/10 hover:text-foreground disabled:opacity-60"
        >
          {loadingMore && <TbLoader2 size={14} className="animate-spin" />}
          {loadingMore ? "Загрузка…" : "Показать ещё"}
        </button>
      )}
    </div>
  );
}

function SubscriberRow({
  item,
  isBan,
  busy,
  canAct,
  viewerId,
  onKick,
  onBan,
  onUnban,
}: {
  item: ChannelSubscriber | ChannelBan;
  isBan: boolean;
  busy: boolean;
  canAct: boolean;
  viewerId?: string | null;
  onKick: (subscriber: ChannelSubscriber) => void;
  onBan: (subscriber: ChannelSubscriber) => void;
  onUnban: (ban: ChannelBan) => void;
}) {
  const name = item.display_name || item.username || "Подписчик";
  const handle = item.username ? `@${item.username}` : null;
  const dateText = isBan
    ? `Забанен ${formatShortDate((item as ChannelBan).banned_at)}`
    : `Подписан ${formatShortDate((item as ChannelSubscriber).subscribed_at)}`;
  const reason = isBan ? (item as ChannelBan).reason : null;
  const isSelf = Boolean(viewerId && item.user_id === viewerId);
  const canUseMenu = canAct && !(isBan && isSelf);

  return (
    <div className="flex items-center gap-3 px-4 py-2.5">
      <SubscriberAvatar subscriber={item} size={38} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14px] font-semibold">{name}</p>
        <p className="truncate text-[11px] text-muted-foreground">
          {handle ? `${handle} · ${dateText}` : dateText}
        </p>
        {reason && (
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground/80">
            Причина: {reason}
          </p>
        )}
      </div>

      {canUseMenu && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={busy}
              aria-label="Действия с подписчиком"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground transition hover:bg-white/5 hover:text-foreground disabled:opacity-50"
            >
              {busy ? <TbLoader2 size={15} className="animate-spin" /> : <TbDots size={16} />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="rounded-2xl border-white/10 bg-background/95 p-2 backdrop-blur-3xl"
          >
            {isBan ? (
              <DropdownMenuItem
                onClick={() => onUnban(item as ChannelBan)}
                className="gap-2"
              >
                <TbUserCheck size={15} />
                Разбанить
              </DropdownMenuItem>
            ) : (
              <>
                <DropdownMenuItem
                  onClick={() => onKick(item as ChannelSubscriber)}
                  className="gap-2"
                >
                  <TbUserMinus size={15} />
                  Исключить
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => onBan(item as ChannelSubscriber)}
                  className="gap-2 text-red-400 focus:bg-red-500/10 focus:text-red-400"
                >
                  <TbBan size={15} />
                  Забанить
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

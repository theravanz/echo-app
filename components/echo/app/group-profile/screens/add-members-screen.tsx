"use client";

/**
 * Добавление участников в уже существующую группу.
 *
 * Кандидаты — только прямые чаты (люди, с которыми есть переписка), которых
 * ещё нет в группе. Приватность каждого проверяется через RPC
 * group_invite_check: «все», «только взаимные контакты» или «никто».
 * Сервер перепроверяет политику в group_add_members — UI лишь показывает
 * причину, по которой человек недоступен.
 */
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  TbCheck as Check,
  TbLock as Lock,
  TbSearch as Search,
  TbUserPlus as UserPlus,
  TbUsers as Users,
  TbWorld as World,
  TbX as X,
} from "react-icons/tb";
import { cn, safeChar } from "@/lib/utils";
import { SecureAvatar } from "../../secure-avatar";
import type { Chat } from "@/hooks/echo/types";
import {
  fetchGroupInviteStatuses,
  type GroupInvitePolicy,
  type GroupInviteStatus,
} from "@/lib/groups";
import { ScreenShell } from "../screen-shell";

interface AddMembersScreenProps {
  chats: Chat[];
  existingMemberIds: string[];
  myId: string | null;
  busy?: boolean;
  onBack: () => void;
  onSubmit: (ids: string[]) => Promise<void>;
}

function policyReason(status?: GroupInviteStatus): string {
  if (!status) return "Проверяем доступность…";
  if (status.allowed) return "";
  if (status.policy === "nobody") return "Запретил добавлять в группы";
  if (status.policy === "contacts") return "Нет взаимного контакта (сохраните друг друга в профиле)";
  return "Недоступен для приглашения";
}

function policyIcon(policy?: GroupInvitePolicy) {
  if (policy === "nobody") return Lock;
  if (policy === "everyone") return World;
  return Users;
}

export function AddMembersScreen({
  chats,
  existingMemberIds,
  myId,
  busy,
  onBack,
  onSubmit,
}: AddMembersScreenProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<Record<string, GroupInviteStatus>>({});
  const [checking, setChecking] = useState(false);

  const existing = useMemo(() => new Set(existingMemberIds), [existingMemberIds]);

  // Только люди (не группы), которых ещё нет в группе.
  const candidates = useMemo(
    () =>
      chats.filter(
        (c) => c.type !== "group" && c.id !== myId && !existing.has(c.id),
      ),
    [chats, myId, existing],
  );

  const candidateIdsKey = useMemo(
    () => candidates.map((c) => c.id).sort().join(","),
    [candidates],
  );

  useEffect(() => {
    if (!candidateIdsKey) {
      setStatuses({});
      return;
    }
    let cancelled = false;
    setChecking(true);
    void fetchGroupInviteStatuses(candidateIdsKey.split(","))
      .then((map) => {
        if (!cancelled) setStatuses(map);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [candidateIdsKey]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) =>
      (c.display_name || "").toLowerCase().includes(q) ||
      (c.username || "").toLowerCase().includes(q),
    );
  }, [candidates, query]);

  const allowedCount = candidates.filter((c) => statuses[c.id]?.allowed !== false).length;
  const selectedSet = new Set(selected);

  const toggle = (chat: Chat) => {
    const status = statuses[chat.id];
    if (status && !status.allowed) {
      toast.error("Нельзя добавить", { description: policyReason(status) });
      return;
    }
    setSelected((prev) =>
      prev.includes(chat.id) ? prev.filter((id) => id !== chat.id) : [...prev, chat.id],
    );
  };

  const selectAll = () => {
    const visibleAllowed = filtered
      .filter((c) => statuses[c.id]?.allowed !== false)
      .map((c) => c.id);
    setSelected((prev) => Array.from(new Set([...prev, ...visibleAllowed])));
  };

  const clearAll = () => setSelected([]);

  const submit = async () => {
    if (selected.length === 0 || busy) return;
    try {
      await onSubmit(selected);
    } catch {
      // Ошибку показывает вызывающая сторона (toast), здесь только не
      // закрываем экран — пользователь может поправить выбор.
    }
  };

  return (
    <ScreenShell
      title="Добавить участников"
      onBack={onBack}
      right={
        <button
          onClick={() => void submit()}
          disabled={selected.length === 0 || busy}
          className="rounded-full bg-primary px-3.5 py-1.5 text-[12px] font-bold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-40"
        >
          {busy ? "Добавляем…" : `Добавить${selected.length ? ` · ${selected.length}` : ""}`}
        </button>
      }
    >
      <div className="px-5 pb-3">
        <div className="relative">
          <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground/70" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Найти человека"
            className="w-full rounded-2xl bg-muted py-2.5 pl-10 pr-10 text-[14px] outline-none placeholder:text-muted-foreground/60"
          />
          {query && (
            <button
              onClick={() => setQuery("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground/70 hover:text-foreground"
              aria-label="Очистить"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between px-5 pb-2 text-[12px] text-muted-foreground">
        <span>
          {filtered.length} из {candidates.length}
          {checking ? " · проверяем…" : ""}
        </span>
        <div className="flex items-center gap-3">
          <button
            onClick={selectAll}
            disabled={allowedCount === 0}
            className="font-semibold text-primary transition hover:text-primary/80 disabled:opacity-40"
          >
            Выбрать всех
          </button>
          {selected.length > 0 && (
            <button onClick={clearAll} className="transition hover:text-foreground">
              Снять
            </button>
          )}
        </div>
      </div>

      {selected.length > 0 && (
        <div className="flex flex-wrap gap-2 px-5 pb-3">
          {selected.map((id) => {
            const c = candidates.find((x) => x.id === id);
            if (!c) return null;
            return (
              <span
                key={id}
                className="inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/10 py-1 pl-1 pr-2 text-xs font-medium"
              >
                <span
                  className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-full text-[10px] font-bold"
                  style={{ backgroundColor: c.avatar_color || "oklch(0.2 0.02 280)" }}
                >
                  {c.avatar_url || c.avatar_storage_path || c.avatar_media ? (
                    <SecureAvatar
                      src={c.avatar_url}
                      bucket="avatars"
                      path={c.avatar_storage_path || undefined}
                      nonce={c.avatar_nonce}
                      mime={c.avatar_mime}
                      media={c.avatar_media}
                      fallback={safeChar(c.display_name || c.username)}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    safeChar(c.display_name || c.username)
                  )}
                </span>
                <span className="max-w-[120px] truncate">{c.display_name || c.username}</span>
                <button
                  onClick={() => setSelected((prev) => prev.filter((x) => x !== id))}
                  className="text-white/40 transition hover:text-white"
                  aria-label={`Убрать ${c.display_name || c.username}`}
                >
                  <X size={13} />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="mx-5 divide-y divide-white/5 overflow-hidden rounded-[20px] bg-muted">
        {filtered.map((c) => {
          const status = statuses[c.id];
          const blocked = status?.allowed === false;
          const checked = selectedSet.has(c.id);
          const PolicyIcon = policyIcon(status?.policy);
          return (
            <button
              key={c.id}
              onClick={() => toggle(c)}
              disabled={blocked}
              className={cn(
                "flex w-full items-center gap-3 px-4 py-2.5 text-left transition",
                blocked ? "cursor-not-allowed opacity-55" : "hover:bg-white/[0.03]",
                checked && "bg-primary/10",
              )}
            >
              <span
                className={cn(
                  "flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition",
                  checked ? "border-primary bg-primary" : "border-white/20 bg-transparent",
                )}
              >
                {checked && <Check size={14} className="text-primary-foreground" />}
              </span>
              <span
                className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-bold"
                style={{ backgroundColor: c.avatar_color || "oklch(0.2 0.02 280)" }}
              >
                {c.avatar_url || c.avatar_storage_path || c.avatar_media ? (
                  <SecureAvatar
                    src={c.avatar_url}
                    bucket="avatars"
                    path={c.avatar_storage_path || undefined}
                    nonce={c.avatar_nonce}
                    mime={c.avatar_mime}
                    media={c.avatar_media}
                    fallback={safeChar(c.display_name || c.username)}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  safeChar(c.display_name || c.username)
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold">
                  {c.display_name || c.username}
                </span>
                <span className="block truncate text-[12px] text-muted-foreground">
                  {blocked ? policyReason(status) : c.username ? `@${c.username}` : "Есть чат"}
                </span>
              </span>
              {status && !status.allowed ? (
                <PolicyIcon size={16} className="shrink-0 text-muted-foreground/60" />
              ) : null}
            </button>
          );
        })}
        {filtered.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-[13px] text-muted-foreground">
            <UserPlus size={22} className="text-muted-foreground/50" />
            <p>{candidates.length === 0 ? "Все, с кем у тебя есть чат, уже в группе" : "Никого не нашлось"}</p>
          </div>
        )}
      </div>

      <p className="px-5 pt-4 text-[11px] leading-relaxed text-muted-foreground">
        Приглашать можно только людей, с которыми у тебя есть личный чат. Если человек
        запретил добавлять его в группы или разрешил только взаимным контактам, сервер
        не даст его добавить. Чтобы стать взаимными контактами, сохраните друг друга
        в профиле.
      </p>
    </ScreenShell>
  );
}

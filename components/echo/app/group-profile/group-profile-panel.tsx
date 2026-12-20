"use client";

/**
 * GroupProfilePanel — профиль группы (главная панель).
 * Монтируй как ProfileViewPanel; если ставишь внутрь контейнера —
 * замени `fixed inset-0` на `absolute inset-0` в корневом div.
 *
 * СТРУКТУРА ПАПКИ (всё лежит рядом):
 *   group-profile-panel.tsx   ← главная панель (этот файл)
 *   screen-shell.tsx          оболочка экранов + SectionTitle + ScreenRow
 *   group-avatar.tsx          GroupAvatar (прямоугольный) + MemberAvatar
 *   lib/group-profile-utils   типы, форматы, пресеты фона, генератор кодов
 *   screens/                  меню редактора и все под-экраны
 *   dialogs/                  подтверждение вводом названия + выбор владельца
 *
 * НАВИГАЦИЯ — стек: openScreen() кладёт экран, back() снимает верхний.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { toast } from "sonner";
import {
  TbArrowLeft,
  TbBellOff,
  TbLogout,
  TbPencil,
  TbShare2,
  TbUserPlus,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import { registerNavLayer } from "@/lib/back-nav";
import {
  addGroupMembers,
  deleteGroup,
  transferGroupOwner,
  updateGroupMetadata,
  type GroupMetadataResult,
} from "@/lib/groups";
import type { Chat, GroupMember, GroupRole } from "@/hooks/echo/types";
import {
  GROUP_BG_PRESETS,
  ROLE_BADGE_CLASS,
  ROLE_LABEL,
  formatMembersOnline,
  getMemberName,
  isMemberOnline,
  readGroupMeta,
  type GroupDraftState,
  type GroupPanelScreen,
} from "./lib/group-profile-utils";
import { GroupAvatar, MemberAvatar } from "./group-avatar";
import { ScreenDirectionContext } from "./screen-shell";
import { GroupEditorScreen } from "./screens/group-editor-screen";
import { AvatarEditorScreen } from "./screens/avatar-editor-screen";
import { TextEditorScreen } from "./screens/text-editor-screen";
import { LinkEditorScreen } from "./screens/link-editor-screen";
import { TempLinksScreen } from "./screens/temp-links-screen";
import { MembersManageScreen } from "./screens/members-manage-screen";
import { AddMembersScreen } from "./screens/add-members-screen";
import { AdminsManageScreen } from "./screens/admins-manage-screen";
import { ConfirmNameDialog } from "./dialogs/confirm-name-dialog";
import { OwnerExitDialog } from "./dialogs/owner-exit-dialog";

export interface GroupProfilePanelProps {
  chat: Chat;
  /** Все чаты пользователя — кандидаты для приглашения в группу. */
  chats?: Chat[];
  myId: string | null;
  members: GroupMember[];
  myRole: GroupRole | null;
  isOwner: boolean;
  isAdmin: boolean;
  onClose: () => void;
  /** Успешный выход/удаление: чат нужно убрать из списка и закрыть. */
  onExited?: () => void;
  /** Новые метаданные (имя/описание/аватар) — обновить Chat в списке. */
  onGroupUpdated?: (patch: Partial<Chat>) => void;
  /** Реальный RPC выхода (useGroupMembers().leaveGroup). */
  leaveGroup: (groupId: string) => Promise<void>;
  /** Перечитать состав после передачи владельца. */
  onRefreshMembers?: () => void | Promise<void>;
}

export function GroupProfilePanel({
  chat,
  chats = [],
  myId,
  members,
  myRole,
  isOwner,
  isAdmin,
  onClose,
  onExited,
  onGroupUpdated,
  leaveGroup,
  onRefreshMembers,
}: GroupProfilePanelProps) {
  const meta = useMemo(() => readGroupMeta(chat), [chat]);

  const [draft, setDraft] = useState<GroupDraftState>({
    name: meta.name,
    description: meta.description,
    username: meta.username,
    bgIndex: 0,
    avatarPreview: null,
  });
  const [stack, setStack] = useState<GroupPanelScreen[]>([]);
  const [dir, setDir] = useState(1);
  const [dialog, setDialog] = useState<"leave" | "ownerExit" | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);

  const current = stack.length ? stack[stack.length - 1] : null;
  const canManage = isOwner || isAdmin;

  const patchDraft = (patch: Partial<GroupDraftState>) => setDraft((d) => ({ ...d, ...patch }));
  const openScreen = (s: GroupPanelScreen) => {
    setDir(1);
    setStack((prev) => [...prev, s]);
  };
  const back = useCallback(() => {
    setDir(-1);
    setStack((prev) => prev.slice(0, -1));
  }, []);

  // ─── BACK-NAV: внутренний стек панели ───
  // Системный back обязан снимать ровно один экран (редактор → профиль),
  // а не закрывать весь чат: слои выше "chat-right-panel" (80).
  useEffect(() => {
    if (!current) return;
    return registerNavLayer({
      id: "group-profile-screen",
      priority: 85,
      isOpen: () => true,
      close: back,
    });
  }, [current, back]);

  // Диалоги панели (выход из группы / передача владельца) закрываются первыми.
  useEffect(() => {
    if (!dialog) return;
    return registerNavLayer({
      id: "group-profile-dialog",
      priority: 105,
      isOpen: () => true,
      close: () => setDialog(null),
    });
  }, [dialog]);

  const sortedMembers = useMemo(() => {
    const weight: Record<GroupRole, number> = { owner: 0, admin: 1, member: 2 };
    return [...members].sort(
      (a, b) => weight[a.role] - weight[b.role] || getMemberName(a).localeCompare(getMemberName(b)),
    );
  }, [members]);

  const adminsCount = members.filter((m) => m.role === "admin" || m.role === "owner").length;
  const showAdd = !meta.isPrivate || canManage;

  const errorText = (e: unknown) => (e as Error)?.message || "Что-то пошло не так";

  /** Новые метаданные — в чат (список/выбранный чат) и в локальный черновик. */
  const applyMetadata = (result: GroupMetadataResult) => {
    patchDraft({ name: result.name, description: result.bio });
    const prevVer = Number((chat as any)?.avatar_version ?? 0) || 0;
    const nextVer = Number(result.avatar_version ?? 0) || 0;
    // Legacy/более старая версия не должна затирать уже известные v2-поля.
    if (nextVer < prevVer) {
      onGroupUpdated?.({
        display_name: result.name,
        bio: result.bio,
      });
      return;
    }
    onGroupUpdated?.({
      display_name: result.name,
      bio: result.bio,
      avatar_storage_path: result.avatar_url || null,
      avatar_nonce: result.avatar_nonce || null,
      avatar_mime: result.avatar_mime ?? (result.avatar_url ? "image/webp" : null),
      avatar_version: result.avatar_version,
      avatar_media_id: result.avatar_media_id,
      avatar_key_id: result.avatar_key_id,
      avatar_format: result.avatar_format,
      avatar_media: result.avatar_media,
      avatar_url: undefined,
    });
  };

  /** Перешифровать метаданные с текущим info_key и сохранить RPC. */
  const saveMetadata = async (patch: {
    name?: string;
    description?: string;
    avatarFile?: File;
  }) => {
    if (!myId) throw new Error("Нужно войти в аккаунт");
    const result = await updateGroupMetadata(myId, meta.id, {
      name: patch.name ?? draft.name,
      bio: patch.description ?? draft.description,
      nameExplicit: patch.name !== undefined,
      bioExplicit: patch.description !== undefined,
      avatarUrl: meta.avatar.path,
      avatarNonce: meta.avatar.nonce,
      avatarMime: meta.avatar.mime,
      avatarMedia: meta.avatar.media ?? null,
      avatarFile: patch.avatarFile ?? null,
    });
    applyMetadata(result);
    return result;
  };

  const handleSaveName = async (value: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await saveMetadata({ name: value });
      toast.success("Название обновлено");
      back();
    } catch (e) {
      toast.error(errorText(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDescription = async (value: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await saveMetadata({ description: value });
      toast.success("Описание обновлено");
      back();
    } catch (e) {
      toast.error(errorText(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAvatar = async (file: File) => {
    if (busy) return;
    setBusy(true);
    try {
      await saveMetadata({ avatarFile: file });
      toast.success("Аватар обновлён");
    } catch (e) {
      toast.error(errorText(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleLeave = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await leaveGroup(meta.id);
      setDialog(null);
      toast.success("Ты вышел из группы");
      onExited?.();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  /** Пригласить людей из личных чатов в текущую группу. */
  const handleAddMembers = async (ids: string[]) => {
    if (!myId) {
      toast.error("Нужно войти в аккаунт");
      throw new Error("Нужно войти в аккаунт");
    }
    if (busy) return;
    setBusy(true);
    try {
      const memberPubkeys = new Map<string, string>();
      for (const c of chats) {
        if (c.type !== "group" && c.id && c.public_key) {
          memberPubkeys.set(c.id, c.public_key);
        }
      }

      const added = await addGroupMembers({
        inviterId: myId,
        groupId: meta.id,
        memberIds: ids,
        memberPubkeys,
      });

      await onRefreshMembers?.();
      toast.success(
        added === 1 ? "Участник добавлен" : `Добавлено участников: ${added}`,
      );
      back();
    } catch (e) {
      toast.error(errorText(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleOwnerExit = async (mode: "transfer" | "delete", memberId?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      if (mode === "delete") {
        await deleteGroup(meta.id);
        setDialog(null);
        toast.success("Группа удалена");
        onExited?.();
        return;
      }
      if (!memberId) throw new Error("Выбери участника");
      await transferGroupOwner(meta.id, memberId);
      setDialog(null);
      await onRefreshMembers?.();
      toast.success("Права владельца переданы");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScreenDirectionContext.Provider value={dir}>
      <div className="absolute inset-0 z-50 flex min-w-0 flex-col overflow-hidden bg-background text-foreground safe-top safe-bottom">
        {/* Внутренний слой — как контент в SettingsModal: absolute-экраны и
            диалоги позиционируются уже внутри Safe Area, а не под системными
            панелями телефона. */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* плавающие кнопки поверх баннера */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between p-4">
          <motion.button
            whileTap={{ scale: 0.9 }}
            onClick={onClose}
            className="pointer-events-auto grid h-9 w-9 place-items-center rounded-full bg-black/40 backdrop-blur-md transition hover:bg-black/55"
          >
            <TbArrowLeft size={18} />
          </motion.button>
          {canManage && (
            <motion.button
              whileTap={{ scale: 0.9 }}
              onClick={() => openScreen("editor")}
              title="Редактировать"
              className="pointer-events-auto grid h-9 w-9 place-items-center rounded-full bg-black/40 backdrop-blur-md transition hover:bg-black/55"
            >
              <TbPencil size={16} />
            </motion.button>
          )}
        </div>

        {/* контент панели */}
        <div
          className="scrollbar-hide flex-1 overflow-y-auto"
          onScroll={(e) => setCollapsed(e.currentTarget.scrollTop > 48)}
        >
          <motion.div
            animate={{ height: collapsed ? 190 : 280 }}
            transition={{ type: "spring", stiffness: 260, damping: 30 }}
            className={cn(
              "relative w-full shrink-0",
              GROUP_BG_PRESETS[draft.bgIndex % GROUP_BG_PRESETS.length],
            )}
          >
            <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/45 to-transparent" />
          </motion.div>

          <div className="relative -mt-12 px-5 pb-8">
            <GroupAvatar
              chat={chat}
              preview={draft.avatarPreview}
              size={84}
              className="rounded-[24px] shadow-xl ring-4 ring-background"
            />
            <h1 className="mt-3 truncate text-[20px] font-bold">{draft.name}</h1>
            <p className="mt-1 text-[12px] text-muted-foreground">
              {formatMembersOnline(meta.membersCount ?? members.length, meta.onlineCount)}
            </p>
            {draft.username && (
              <motion.button
                whileTap={{ scale: 0.97 }}
                onClick={() => toast.info("Поделиться группой — в разработке")}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-white/5 px-3 py-1 text-[12px] font-medium text-muted-foreground transition hover:bg-white/10"
              >
                @{draft.username}
                <TbShare2 size={12} />
              </motion.button>
            )}
            {draft.description && (
              <p className="mt-3 whitespace-pre-wrap text-[13px] leading-relaxed text-muted-foreground">
                {draft.description}
              </p>
            )}

            {/* быстрые действия */}
            <div className="mt-4 flex gap-1 rounded-[20px] bg-muted p-1.5">
              {showAdd && (
                <QuickAction
                  icon={<TbUserPlus size={20} />}
                  label="Добавить"
                  onClick={() => openScreen("addMembers")}
                />
              )}
              <QuickAction
                icon={<TbBellOff size={20} />}
                label="Звук"
                onClick={() => toast.info("Настройка звука — в разработке")}
              />
              <QuickAction
                danger
                icon={<TbLogout size={20} />}
                label="Выйти"
                onClick={() => setDialog(isOwner ? "ownerExit" : "leave")}
              />
            </div>

            {/* участники */}
            <div className="flex items-baseline justify-between pb-2 pt-6">
              <h3 className="text-[13px] font-bold">Участники</h3>
              <button
                onClick={() => openScreen("members")}
                className="text-[12px] text-muted-foreground transition hover:text-foreground"
              >
                Все · {members.length}
              </button>
            </div>
            <div className="divide-y divide-white/5 overflow-hidden rounded-[20px] bg-muted">
              {sortedMembers.slice(0, 8).map((m) => (
                <MemberRow key={m.user_id} member={m} />
              ))}
            </div>
          </div>
        </div>

        {/* ─── экраны (стек) ─── */}
        <AnimatePresence custom={dir}>
          {current === "editor" && (
            <GroupEditorScreen
              chat={chat}
              draft={draft}
              membersCount={members.length}
              adminsCount={adminsCount}
              isOwner={isOwner}
              isAdmin={isAdmin}
              onBack={back}
              onNavigate={openScreen}
            />
          )}
          {current === "avatar" && (
            <AvatarEditorScreen
              chat={chat}
              draft={draft}
              onBack={back}
              onPatch={patchDraft}
              onSaveAvatar={handleSaveAvatar}
            />
          )}
          {current === "name" && (
            <TextEditorScreen
              title="Название группы"
              value={draft.name}
              placeholder="Название группы"
              maxLength={64}
              onBack={back}
              onSubmit={handleSaveName}
            />
          )}
          {current === "description" && (
            <TextEditorScreen
              title="Описание"
              value={draft.description}
              placeholder="Расскажи, о чём группа"
              multiline
              maxLength={500}
              allowEmpty
              submitLabel="Готово"
              onBack={back}
              onSubmit={handleSaveDescription}
            />
          )}
          {current === "link" && (
            <LinkEditorScreen draft={draft} onBack={back} onPatch={patchDraft} onNavigate={openScreen} />
          )}
          {current === "tempLinks" && <TempLinksScreen onBack={back} />}
          {current === "members" && (
            <MembersManageScreen
              members={members}
              myId={myId}
              canManage={canManage}
              onBack={back}
              onAdd={showAdd ? () => openScreen("addMembers") : undefined}
            />
          )}
          {current === "addMembers" && (
            <AddMembersScreen
              chats={chats}
              existingMemberIds={members.map((m) => m.user_id)}
              myId={myId}
              busy={busy}
              onBack={back}
              onSubmit={handleAddMembers}
            />
          )}
          {current === "admins" && (
            <AdminsManageScreen members={members} isOwner={isOwner} onBack={back} />
          )}
        </AnimatePresence>

        {/* ─── диалоги ─── */}
        <AnimatePresence>
          {dialog === "leave" && (
            <ConfirmNameDialog
              title="Выйти из группы?"
              description={
                myRole === "admin"
                  ? `Ты администратор — для подтверждения введи название группы «${draft.name}».`
                  : "Ты сможешь вернуться по ссылке или через участников."
              }
              expectedName={myRole === "admin" ? draft.name : null}
              confirmLabel="Выйти"
              danger
              onConfirm={handleLeave}
              onCancel={() => setDialog(null)}
            />
          )}
          {dialog === "ownerExit" && (
            <OwnerExitDialog
              groupName={draft.name}
              members={members.filter((m) => m.role !== "owner")}
              onConfirm={handleOwnerExit}
              onCancel={() => setDialog(null)}
            />
          )}
        </AnimatePresence>
        </div>
      </div>
    </ScreenDirectionContext.Provider>
  );
}

function QuickAction({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <motion.button
      whileTap={{ scale: 0.96 }}
      onClick={onClick}
      className={cn(
        "flex flex-1 flex-col items-center gap-1.5 rounded-2xl py-2.5 transition",
        danger ? "text-red-400 hover:bg-red-500/10" : "hover:bg-white/5",
      )}
    >
      {icon}
      <span className="text-[11px] font-medium">{label}</span>
    </motion.button>
  );
}

function MemberRow({ member }: { member: GroupMember }) {
  const role: GroupRole = member.role ?? "member";
  return (
    <div className="flex items-center gap-3 px-4 py-2.5">
      <div className="relative shrink-0">
        <MemberAvatar member={member} size={38} />
        {isMemberOnline(member) && (
          <span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-muted bg-emerald-500" />
        )}
      </div>
      <p className="min-w-0 flex-1 truncate text-[15px] font-semibold">{getMemberName(member)}</p>
      <span
        className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold", ROLE_BADGE_CLASS[role])}
      >
        {ROLE_LABEL[role]}
      </span>
    </div>
  );
}

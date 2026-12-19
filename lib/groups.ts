"use client";

import { invoke } from "@tauri-apps/api/core";
import { supabase } from "@/lib/supabase";
import { bytesToBase64, type ShieldMediaV2Meta } from "@/lib/media";
import {
  avatarErrorMessage,
  avatarMetaFromGroupRow,
  recoverLegacyAvatarBlob,
  uploadAvatarV2,
} from "@/lib/avatar-service";
import { fetchProfiles } from "@/hooks/echo/profile-cache";

/**
 * Группы (Zero-Knowledge): клиентский криптопайплайн + вызов Edge Function.
 *
 * Сервер — «слепой» ретранслятор: Name/Bio и групповые сиды он видит только
 * в шифротексте. Вся криптография — в Rust (KeyStore, ключи не покидают backend):
 *   1. group_gen_seed → Group Master Seed (32B OsRng) + Info_Key
 *      (HKDF "echo/group/info") + Message_Key_0 (HKDF "echo/group/msg0").
 *   2. group_seal_metadata(info_key, metadata_json_b64) → encrypted_metadata.
 *   3. group_seal_key_packet(recipient_pub, seed, info_key, msg_key_0) × N →
 *      encrypted_keys[] для Edge Function. Пакет создаётся и для самого
 *      создателя (self-packet): так остальные устройства того же аккаунта
 *      открывают группу, ведь X25519-ключ деривируется из мнемоники.
 *   4. supabase.functions.invoke('create-group', { body }) → 201 { group_id }.
 */

export interface GroupSeedBundle {
  seed: string;
  info_key: string;
  msg_key_0: string;
}

export interface GroupSealedBox {
  ciphertext: string;
  nonce: string;
  eph_pub: string;
}

export interface GroupKeyPacket {
  user_id: string;
  encrypted_payload: string;
  nonce: string;
}

/** Кто может добавлять меня в группы (profiles.group_invite_policy). */
export type GroupInvitePolicy = "everyone" | "contacts" | "nobody";

/** Результат пакетной проверки приглашения (RPC group_invite_check). */
export interface GroupInviteStatus {
  allowed: boolean;
  policy: GroupInvitePolicy;
}

export interface GroupCreateInput {
  name: string;
  bio: string;
  memberIds: string[];
  avatarFile: File | null;
  /** Публичные X25519-ключи участников (base64), включая создателя. */
  memberPubkeys: Map<string, string>;
  /** id создателя (auth.uid). */
  creatorId: string;
  groupId?: string;
}

export interface GroupCreateResult {
  group_id: string;
  /** Локальная копия сида — сохранить в зашифрованное хранилище. */
  seed: GroupSeedBundle;
}

const TAG = "[GroupCreate]";

/** UTF-8 строка → base64 (для metadata_json перед group_seal_metadata). */
function utf8ToB64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  return bytesToBase64(bytes);
}

interface GroupMetaPlain {
  name: string;
  bio: string;
  avatar_url: string;
  avatar_nonce: string;
  avatar_mime?: string | null;
  avatar_format?: number;
  avatar_version?: number;
}

/** Запечатать метаданные группы (name/bio/avatar) ключом info_key. */
async function sealGroupMetadata(
  infoKeyB64: string,
  payload: GroupMetaPlain,
): Promise<GroupSealedBox> {
  try {
    return await invoke<GroupSealedBox>("group_seal_metadata", {
      infoKeyB64,
      metadataB64: utf8ToB64(JSON.stringify(payload)),
    });
  } catch (e) {
    throw new Error(`Не удалось зашифровать метаданные: ${(e as Error)?.message ?? e}`);
  }
}

/**
 * Достать HTTP-статус и текст ошибки Edge Function.
 * У supabase-js тело ответа лежит в error.context (Response), а не в message.
 */
async function readFunctionError(error: unknown): Promise<{ status?: number; message: string }> {
  const err = error as {
    message?: string;
    status?: number;
    context?: { status?: number; json?: () => Promise<unknown> };
  };
  let message = String(err?.message ?? "");
  try {
    const body = await err?.context?.json?.();
    const bodyMessage = (body as { error?: string } | null)?.error;
    if (bodyMessage) message = bodyMessage;
  } catch {
    // context уже прочитан или это не JSON — оставляем message как есть.
  }
  return { status: err?.status ?? err?.context?.status, message };
}

/**
 * Полный пайплайн создания обычной группы (is_ultra_private = false).
 *
 * Шаги:
 *  1. group_id (client-generated) + members (creator обязан входить).
 *  2. Аватар (если есть) → приватный bucket, path идёт в метаданные.
 *  3. group_gen_seed → seed/info_key/msg_key_0.
 *  4. group_seal_metadata(info_key, { name, bio, avatar_url }) →
 *     encrypted_metadata/metadata_nonce.
 *  5. Цикл по участникам (кроме создателя): публичный ключ из memberPubkeys
 *     (fallback — profiles.public_key) → group_seal_key_packet →
 *     encrypted_keys[].
 *  6. functions.invoke('create-group', { body }) → 201 / 400 / 409 / 500.
 *
 * Ошибки Edge Function маппятся в человекочитаемые сообщения (дизайн-система:
 * toast.error/toast.success на вызывающей стороне).
 */
export async function createStandardGroup(input: GroupCreateInput): Promise<GroupCreateResult> {
  const groupId = input.groupId ?? crypto.randomUUID();
  const name = input.name.trim();
  if (!name) throw new Error("Введите название группы");

  const members = Array.from(new Set(input.memberIds));
  if (!members.includes(input.creatorId)) members.unshift(input.creatorId);

  // 1. Group Master Seed + KDF (Rust, OsRng + HKDF-SHA256).
  let seed: GroupSeedBundle;
  try {
    seed = await invoke<GroupSeedBundle>("group_gen_seed");
  } catch (e) {
    throw new Error(`Не удалось сгенерировать ключи группы: ${(e as Error)?.message ?? e}`);
  }
  if (!seed?.seed || !seed?.info_key || !seed?.msg_key_0) {
    throw new Error("group_gen_seed вернул пустой бандл (E2EE-ключ не загружен?)");
  }

  // 2. Метаданные { name, bio } → Info_Key (XSalsa20-Poly1305).
  //    Аватар (Shield Media v2) публикуется после создания группы: draft →
  //    upload → register key → commit, который атомарно перезаписывает
  //    запечатанный blob метаданных с новым immutable path/nonce.
  const sealedMeta = await sealGroupMetadata(seed.info_key, {
    name,
    bio: input.bio.trim(),
    avatar_url: "",
    avatar_nonce: "",
  });

  // 4. Пакеты ключей участникам (X25519 DH + SalsaBox, Rust KeyStore).
  //    Создателю тоже кладём self-packet: сид нужен всем устройствам
  //    аккаунта, а не только тому, где группа создана.
  const encryptedKeys: GroupKeyPacket[] = [];
  for (const memberId of members) {
    const isCreator = memberId === input.creatorId;
    let pubkey = input.memberPubkeys.get(memberId) ?? null;
    if (!pubkey) {
      // Fallback: публичный ключ из метаданных профиля (как в use-e2ee).
      try {
        const { data } = await supabase
          .from("profiles")
          .select("public_key")
          .eq("id", memberId)
          .maybeSingle();
        pubkey = data?.public_key ?? null;
      } catch {
        pubkey = null;
      }
    }
    if (!pubkey && isCreator) {
      // Rust KeyStore знает свой публичный ключ даже если профиль устарел.
      pubkey = await getOwnPublicKey();
    }
    if (!pubkey) {
      if (isCreator) {
        // Без self-packet группа будет видна только на этом устройстве —
        // не блокируем создание, но пишем причину в лог.
        console.warn(`${TAG} creator public key not found; self key packet skipped`);
        continue;
      }
      throw new Error("Нет публичного ключа участника — invite невозможен");
    }
    try {
      const sealed = await invoke<GroupSealedBox>("group_seal_key_packet", {
        recipientPubkey: pubkey,
        seedB64: seed.seed,
        infoKeyB64: seed.info_key,
        msgKey0B64: seed.msg_key_0,
      });
      encryptedKeys.push({ user_id: memberId, encrypted_payload: sealed.ciphertext, nonce: sealed.nonce });
    } catch (e) {
      throw new Error(`Не удалось упаковать ключ для участника: ${(e as Error)?.message ?? e}`);
    }
  }

  // 5. Edge Function: атомарная запись (группа → участники → mailbox).
  const invokeCreate = (keys: GroupKeyPacket[]) =>
    supabase.functions.invoke("create-group", {
      body: {
        group_id: groupId,
        creator_id: input.creatorId,
        encrypted_metadata: sealedMeta.ciphertext,
        metadata_nonce: sealedMeta.nonce,
        members,
        encrypted_keys: keys,
      },
    });

  let { data, error } = await invokeCreate(encryptedKeys);

  // Во время раскатки Edge Function/RPC могут ещё отвергать self-packet
  // создателя. Не блокируем создание: повторяем без него. Группа будет
  // видна на этом устройстве, а на остальных — после деплоя миграции 0019.
  if (error) {
    const first = await readFunctionError(error);
    if (/key packet for creator|for creator is not allowed/i.test(first.message)) {
      console.warn(`${TAG} creator self-packet rejected by server; retrying without it`);
      const fallback = encryptedKeys.filter((k) => k.user_id !== input.creatorId);
      const retry = await invokeCreate(fallback);
      data = retry.data;
      error = retry.error;
    }
  }

  if (error) {
    // supabase-js FunctionsError: status и тело ответа лежат в error/context.
    const { status, message: msg } = await readFunctionError(error);
    if (/invite blocked by recipient privacy|recipient privacy/i.test(msg)) {
      throw new Error("Кто-то из выбранных запретил добавлять его в группы");
    }
    if (/already a group member/i.test(msg)) {
      throw new Error("Кто-то из выбранных уже состоит в группе");
    }
    if (/public key not found/i.test(msg)) {
      throw new Error("Не найден публичный ключ — обновите профиль и попробуйте снова");
    }
    if (status === 400 || /limit exceeded|must|not a group member|duplicates|empty/i.test(msg)) {
      throw new Error(`Некорректные данные группы (400): ${msg || "проверьте участников и название"}`);
    }
    if (status === 409 || /already exists/i.test(msg)) {
      throw new Error("Группа с таким id уже существует (409) — попробуйте ещё раз");
    }
    throw new Error(`Не удалось создать группу${status ? ` (${status})` : ""}: ${msg || "ошибка сервера"}`);
  }

  const createdId = (data as { group_id?: string } | null)?.group_id ?? groupId;

  // 3. Аватар группы (если выбран) — единый сервис Shield Media v2.
  if (input.avatarFile) {
    try {
      await uploadAvatarV2({
        scope: "group",
        targetId: createdId,
        file: input.avatarFile,
        prepareGroupCommit: async (info) => {
          const sealed = await sealGroupMetadata(seed.info_key, {
            name,
            bio: input.bio.trim(),
            avatar_url: info.path,
            avatar_nonce: info.nonce,
            avatar_mime: info.mime,
            avatar_format: 2,
            avatar_version: info.version,
          });
          return {
            encryptedMetadata: sealed.ciphertext,
            metadataNonce: sealed.nonce,
            senderPub: sealed.eph_pub,
          };
        },
      });
    } catch (e) {
      throw new Error(
        `Группа создана, но не удалось загрузить фото группы: ${
          avatarErrorMessage(e, (e as Error)?.message ?? String(e))
        }`,
      );
    }
  }

  return { group_id: createdId, seed };
}

// ── Управление группой (метаданные / выход / передача / удаление) ────

/** Человекочитаемые ошибки RPC групп (PostgREST отдаёт текст исключения). */
function groupRpcError(error: unknown, fallback: string): Error {
  const msg = String((error as { message?: string })?.message ?? error ?? "").trim();
  if (/Требуется обновление/i.test(msg)) return new Error("Требуется обновление приложения");
  if (/group avatar changed/i.test(msg)) {
    return new Error("Аватар группы уже изменён на другом устройстве — попробуйте снова");
  }
  if (/not authenticated/i.test(msg)) return new Error("Нужно войти в аккаунт");
  if (/not a group member/i.test(msg)) return new Error("Ты не участник этой группы");
  if (/owner must transfer/i.test(msg)) {
    return new Error("Сначала передай права владельца или удали группу");
  }
  if (/only owner can transfer/i.test(msg)) return new Error("Передать владельца может только владелец");
  if (/only owner can delete/i.test(msg)) return new Error("Удалить группу может только владелец");
  if (/only owner or admin/i.test(msg)) return new Error("Это может сделать только владелец или админ");
  if (/target is not a group member/i.test(msg)) return new Error("Этого участника нет в группе");
  if (/invalid ownership target/i.test(msg)) return new Error("Выбери другого участника");
  if (/group not found/i.test(msg)) return new Error("Группа не найдена");
  if (/invite blocked by recipient privacy|recipient privacy/i.test(msg)) {
    return new Error("Кто-то из выбранных запретил добавлять его в группы");
  }
  if (/already a group member/i.test(msg)) return new Error("Кто-то из выбранных уже состоит в группе");
  if (/missing key packet/i.test(msg)) {
    return new Error("Не удалось упаковать ключи для новых участников");
  }
  if (/group member limit exceeded/i.test(msg)) return new Error("Лимит участников группы превышен");
  if (/invalid group invite policy/i.test(msg)) return new Error("Некорректная настройка приватности");
  if (/profile not found/i.test(msg)) return new Error("Профиль не найден");
  if (/public key not found/i.test(msg)) {
    return new Error("Не найден публичный ключ — обновите профиль и попробуйте снова");
  }
  return new Error(msg || fallback);
}

// ── Пакеты ключей: self-packet для остальных устройств аккаунта ─────

/** Публичный ключ текущей сессии из Rust KeyStore ("" если ключ не загружен). */
export async function getOwnPublicKey(): Promise<string> {
  try {
    const pub = await invoke<string>("crypto_get_public_key");
    return pub || "";
  } catch {
    return "";
  }
}

/** Запечатать пакет ключей для получателя (включая себя). */
export async function sealGroupKeyPacket(
  recipientPubkey: string,
  keys: GroupSeedBundle,
): Promise<GroupSealedBox> {
  return invoke<GroupSealedBox>("group_seal_key_packet", {
    recipientPubkey,
    seedB64: keys.seed,
    infoKeyB64: keys.info_key,
    msgKey0B64: keys.msg_key_0,
  });
}

/**
 * Положить/обновить СВОЙ пакет ключей в group_key_mailbox.
 * Другие устройства аккаунта прочитают его и откроют группу.
 */
export async function putOwnGroupKeyPacket(
  groupId: string,
  sealed: GroupSealedBox,
  senderPub: string,
): Promise<void> {
  const { error } = await supabase.rpc("group_put_key_packet", {
    p_group_id: groupId,
    p_encrypted_payload: sealed.ciphertext,
    p_nonce: sealed.nonce,
    p_sender_pub: senderPub || sealed.eph_pub,
  });
  if (error) throw groupRpcError(error, "Не удалось сохранить ключи группы");
}

/**
 * Дослать self-packet для уже существующей группы: устройство, у которого
 * ключи лежат в локальном кэше, публикует их для остальных устройств.
 * Идемпотентно (RPC делает upsert).
 */
export async function syncOwnGroupKeyPacket(
  groupId: string,
  keys: GroupSeedBundle,
): Promise<void> {
  const ownPub = await getOwnPublicKey();
  if (!ownPub) throw new Error("E2EE-ключ не загружен");
  const sealed = await sealGroupKeyPacket(ownPub, keys);
  await putOwnGroupKeyPacket(groupId, sealed, ownPub);
}

/** Сменить «кто может добавлять меня в группы» (только для себя). */
export async function setGroupInvitePolicy(policy: GroupInvitePolicy): Promise<void> {
  const { error } = await supabase.rpc("set_group_invite_policy", { p_policy: policy });
  if (error) throw groupRpcError(error, "Не удалось сохранить настройку приватности");
}

/**
 * Пакетная проверка: кого текущий пользователь может пригласить.
 * Сервер всё равно перепроверит при создании/добавлении — это только UX.
 */
export async function fetchGroupInviteStatuses(
  userIds: string[],
): Promise<Record<string, GroupInviteStatus>> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return {};

  const { data, error } = await supabase.rpc("group_invite_check", { p_user_ids: ids });
  if (error) {
    // Миграция ещё не применена / RPC недоступен: не блокируем UI,
    // окончательное решение примет сервер при отправке.
    console.warn("[Groups] group_invite_check failed:", error.message);
    return {};
  }

  const out: Record<string, GroupInviteStatus> = {};
  for (const row of (data ?? []) as Array<{ user_id: string; allowed: boolean; policy: string }>) {
    if (!row?.user_id) continue;
    out[row.user_id] = {
      allowed: Boolean(row.allowed),
      policy:
        row.policy === "everyone" || row.policy === "nobody" || row.policy === "contacts"
          ? row.policy
          : "contacts",
    };
  }
  return out;
}

export interface GroupAddMembersInput {
  /** Кто добавляет (auth.uid) — его локальным ключом пакуются пакеты. */
  inviterId: string;
  groupId: string;
  memberIds: string[];
  /** Публичные X25519-ключи новых участников (base64). */
  memberPubkeys: Map<string, string>;
  /** Ключи группы; если нет — берём из локального кэша. */
  keys?: GroupSeedBundle;
}

/**
 * Добавить участников в существующую группу.
 *
 * Пакеты ключей пакует ТОТ, КТО ДОБАВЛЯЕТ: получатель восстановит DH по
 * profiles.public_key[inviter] (сервер сохраняет его в
 * group_key_mailbox.sender_pub). Поэтому добавлять может любой участник,
 * у которого уже есть групповой seed.
 */
export async function addGroupMembers(input: GroupAddMembersInput): Promise<number> {
  const memberIds = Array.from(new Set(input.memberIds)).filter((id) => id && id !== input.inviterId);
  if (memberIds.length === 0) throw new Error("Выбери хотя бы одного участника");

  const keys =
    input.keys ??
    (await loadGroupKeys(input.inviterId))[input.groupId];
  if (!keys?.seed || !keys?.info_key || !keys?.msg_key_0) {
    throw new Error("Ключи группы не найдены — откройте группу заново");
  }

  const encryptedKeys: GroupKeyPacket[] = [];
  for (const memberId of memberIds) {
    let pubkey = input.memberPubkeys.get(memberId) ?? null;
    if (!pubkey) {
      try {
        const { data } = await supabase
          .from("profiles")
          .select("public_key")
          .eq("id", memberId)
          .maybeSingle();
        pubkey = data?.public_key ?? null;
      } catch {
        pubkey = null;
      }
    }
    if (!pubkey) {
      throw new Error("Нет публичного ключа участника — приглашение невозможно");
    }

    try {
      const sealed = await invoke<GroupSealedBox>("group_seal_key_packet", {
        recipientPubkey: pubkey,
        seedB64: keys.seed,
        infoKeyB64: keys.info_key,
        msgKey0B64: keys.msg_key_0,
      });
      encryptedKeys.push({
        user_id: memberId,
        encrypted_payload: sealed.ciphertext,
        nonce: sealed.nonce,
      });
    } catch (e) {
      throw new Error(`Не удалось упаковать ключ для участника: ${(e as Error)?.message ?? e}`);
    }
  }

  const { data, error } = await supabase.rpc("group_add_members", {
    p_group_id: input.groupId,
    p_member_ids: memberIds,
    p_key_user_ids: encryptedKeys.map((k) => k.user_id),
    p_key_payloads: encryptedKeys.map((k) => k.encrypted_payload),
    p_key_nonces: encryptedKeys.map((k) => k.nonce),
  });
  if (error) throw groupRpcError(error, "Не удалось добавить участников");

  return typeof data === "number" ? data : memberIds.length;
}

export interface GroupMetadataInput {
  name: string;
  bio: string;
  /**
   * Явно ли пользователь менял текст в этой операции. Если false, при
   * коммите аватара берётся актуальное значение из свежих метаданных группы,
   * чтобы не перезаписать параллельную правку с другого устройства.
   * По умолчанию true (обратная совместимость).
   */
  nameExplicit?: boolean;
  bioExplicit?: boolean;
  /** Текущий путь аватара в bucket avatars (если фото не меняем). */
  avatarUrl?: string | null;
  /** Nonce текущего аватара (нужен для расшифровки SecureAvatar). */
  avatarNonce?: string | null;
  /** MIME текущего аватара (legacy-метаданные). */
  avatarMime?: string | null;
  /** Текущие v2-метаданные аватара (если уже опубликован v2). */
  avatarMedia?: ShieldMediaV2Meta | null;
  /** Новое фото: сжимается, шифруется и загружается перед сохранением. */
  avatarFile?: File | null;
}

export interface GroupMetadataResult {
  name: string;
  bio: string;
  avatar_url: string;
  avatar_nonce: string;
  avatar_mime?: string | null;
  avatar_version: number;
  avatar_media_id: string | null;
  avatar_key_id: string | null;
  avatar_format: number;
  avatar_media: ShieldMediaV2Meta | null;
}

/**
 * Обновить зашифрованные метаданные группы (название / описание / аватар).
 *
 * Текстовые поля и аватар разделены:
 *   • без нового фото — перешифровываем метаданные с текущим аватаром и
 *     вызываем group_update_metadata(p_v2=true) (старый клиент после cutover
 *     получит «Требуется обновление»);
 *   • с новым фото — единый сервис Shield Media v2 (begin → upload →
 *     register key → commit); commit атомарно переключает запечатанный blob
 *     метаданных на новый immutable path/nonce.
 */
export async function updateGroupMetadata(
  userId: string,
  groupId: string,
  input: GroupMetadataInput,
): Promise<GroupMetadataResult> {
  const name = input.name.trim();
  if (!name) throw new Error("Введите название группы");
  const bio = input.bio.trim();
  const nameExplicit = input.nameExplicit !== false;
  const bioExplicit = input.bioExplicit !== false;
  let finalName = name;
  let finalBio = bio;

  const cached = await loadGroupKeys(userId);
  const keys = cached[groupId];
  if (!keys?.info_key) {
    throw new Error("Ключи группы не найдены — откройте группу заново");
  }

  let avatarUrl = input.avatarUrl ?? "";
  let avatarNonce = input.avatarNonce ?? "";
  let avatarMime = input.avatarMime ?? (avatarUrl ? "image/webp" : null);
  let media: ShieldMediaV2Meta | null = input.avatarMedia ?? null;

  /**
   * Свежие name/bio из БД для полей, которые пользователь не менял в этой
   * операции. Защищает от перезаписи параллельного переименования на другом
   * устройстве во время загрузки нового аватара (серверного version-контроля
   * для текстовых метаданных нет).
   */
  const resolveLatestText = async (): Promise<{ name: string; bio: string }> => {
    if (nameExplicit && bioExplicit) return { name, bio };
    try {
      const { data: row, error: rowError } = await supabase
        .from("groups")
        .select(
          "created_at, creator_id, metadata_sender_pub, encrypted_metadata, metadata_nonce",
        )
        .eq("id", groupId)
        .maybeSingle();
      if (rowError || !row) return { name, bio };
      const r = row as any;
      if (!r.encrypted_metadata || !r.metadata_nonce) return { name, bio };
      let senderPub = (r.metadata_sender_pub as string | null) || "";
      if (!senderPub) {
        const creatorId = (r.creator_id as string | null) || "";
        if (creatorId) {
          try {
            const senderMap = await fetchProfiles([creatorId]);
            senderPub = senderMap.get(creatorId)?.public_key ?? "";
          } catch {
            senderPub = "";
          }
        }
      }
      if (!senderPub) return { name, bio };
      const fresh = await openGroupMetadata(
        keys.info_key,
        senderPub,
        String(r.encrypted_metadata),
        String(r.metadata_nonce),
      );
      const freshName =
        typeof fresh.name === "string" ? fresh.name.trim() : "";
      return {
        name: nameExplicit || !freshName ? name : freshName,
        bio:
          bioExplicit || typeof fresh.bio !== "string"
            ? bio
            : fresh.bio.trim(),
      };
    } catch (e) {
      console.warn("[Groups] fresh metadata merge failed:", e);
      return { name, bio };
    }
  };

  const commitAvatar = async (file: Blob): Promise<ShieldMediaV2Meta> => {
    return uploadAvatarV2({
      scope: "group",
      targetId: groupId,
      file,
      prepareGroupCommit: async (info) => {
        const text = await resolveLatestText();
        finalName = text.name;
        finalBio = text.bio;
        const sealed = await sealGroupMetadata(keys.info_key, {
          name: text.name,
          bio: text.bio,
          avatar_url: info.path,
          avatar_nonce: info.nonce,
          avatar_mime: info.mime,
          avatar_format: 2,
          avatar_version: info.version,
        });
        return {
          encryptedMetadata: sealed.ciphertext,
          metadataNonce: sealed.nonce,
          senderPub: sealed.eph_pub,
        };
      },
    });
  };

  let committedV2 = false;
  if (input.avatarFile) {
    try {
      media = await commitAvatar(input.avatarFile);
      avatarUrl = media.path;
      avatarNonce = media.nonce;
      avatarMime = media.mime;
      committedV2 = true;
    } catch (e) {
      throw new Error(
        `Не удалось загрузить фото группы: ${
          avatarErrorMessage(e, (e as Error)?.message ?? String(e))
        }`,
      );
    }
  } else {
    // Текстовая правка / ленивая миграция: берём актуальный аватар из
    // свежей строки groups + расшифрованного blob, чтобы не перезаписать
    // аватар, обновлённый параллельно на другом устройстве.
    const { data: row, error: rowErr } = await supabase
      .from("groups")
      .select(
        "id, avatar_version, avatar_media_id, avatar_key_id, avatar_format, encrypted_metadata, metadata_nonce, created_at, creator_id, metadata_sender_pub",
      )
      .eq("id", groupId)
      .maybeSingle();
    if (rowErr) throw new Error("Не удалось прочитать настройки группы");
    if (!row) throw new Error("Группа не найдена");

    const rowVer = Number((row as any).avatar_version ?? 0) || 0;
    // metadata_sender_pub — это X25519-публичный ключ того, кто запечатал
    // metadata (eph_pub из group_seal_metadata), а не user id. Для старых
    // строк колонка NULL — тогда автором был создатель группы.
    let senderPub = ((row as any).metadata_sender_pub as string | null) || "";
    if (!senderPub) {
      const creatorId = ((row as any).creator_id as string | null) || "";
      if (creatorId) {
        try {
          const senderMap = await fetchProfiles([creatorId]);
          senderPub = senderMap.get(creatorId)?.public_key ?? "";
        } catch {
          senderPub = "";
        }
      }
    }
    let freshMeta: {
      name?: string;
      bio?: string;
      avatar_url?: string;
      avatar_nonce?: string;
      avatar_mime?: string | null;
    } | null = null;
    if ((row as any).encrypted_metadata && (row as any).metadata_nonce && senderPub) {
      try {
        freshMeta = await openGroupMetadata(
          keys.info_key,
          senderPub,
          (row as any).encrypted_metadata,
          (row as any).metadata_nonce,
        );
      } catch (e) {
        console.warn("[Groups] fresh metadata open failed:", e);
      }
    }
    if (!freshMeta) {
      throw new Error(
        "Не удалось прочитать метаданные группы — откройте группу заново",
      );
    }

    // Поля, которые пользователь не менял, берём из свежих метаданных.
    finalName = nameExplicit
      ? name
      : typeof freshMeta.name === "string" && freshMeta.name.trim()
        ? freshMeta.name.trim()
        : name;
    finalBio = bioExplicit
      ? bio
      : typeof freshMeta.bio === "string"
        ? freshMeta.bio.trim()
        : bio;

    const rowFormat = Number((row as any).avatar_format ?? 1) || 1;
    if (rowFormat === 2) {
      const freshMedia = avatarMetaFromGroupRow(row as any, freshMeta);
      if (!freshMedia) {
        throw new Error(
          "Не удалось прочитать фото группы — откройте группу заново",
        );
      }
      media = freshMedia;
      avatarUrl = freshMedia.path;
      avatarNonce = freshMedia.nonce;
      avatarMime = freshMedia.mime;
    } else {
      media = null;
      avatarUrl = freshMeta.avatar_url ?? "";
      avatarNonce = freshMeta.avatar_nonce ?? "";
      avatarMime =
        freshMeta.avatar_mime ?? (avatarUrl ? "image/webp" : null);
    }

    if (!media && (avatarNonce || avatarUrl)) {
      // Ленивый перевод старого v1-аватара владельцем/админом: если старый
      // ключ доступен — расшифровываем и переопубликовываем как v2. Если
      // нет — сохраняем текстовые поля с текущим legacy-аватаром.
      try {
        const legacyBlob = await recoverLegacyAvatarBlob({
          bucket: "avatars",
          path: avatarUrl,
          nonce: avatarNonce || null,
          mime: avatarMime || "image/webp",
          src: null,
        });
        if (legacyBlob) {
          media = await commitAvatar(legacyBlob);
          avatarUrl = media.path;
          avatarNonce = media.nonce;
          avatarMime = media.mime;
          committedV2 = true;
        }
      } catch (e) {
        console.warn("[Groups] legacy avatar migration skipped:", e);
      }
    }

    if (!committedV2) {
      // Сохраняем только текстовые поля; v2-указатели при этом не меняются.
      // expected-версия защищает от гонки с параллельной сменой аватара.
      const sealed = await sealGroupMetadata(keys.info_key, {
        name: finalName,
        bio: finalBio,
        avatar_url: avatarUrl,
        avatar_nonce: avatarNonce,
        avatar_mime: avatarMime,
        avatar_format: media?.format ?? (avatarNonce ? 1 : undefined),
        avatar_version: media?.version,
      });
      const { error } = await supabase.rpc("group_update_metadata", {
        p_group_id: groupId,
        p_encrypted_metadata: sealed.ciphertext,
        p_metadata_nonce: sealed.nonce,
        p_sender_pub: sealed.eph_pub,
        p_v2: true,
        p_expected_avatar_version: rowVer,
      });
      if (error) throw groupRpcError(error, "Не удалось сохранить настройки группы");
    }
  }

  if (committedV2) {
    avatarUrl = media?.path ?? avatarUrl;
    avatarNonce = media?.nonce ?? avatarNonce;
    avatarMime = media?.mime ?? avatarMime;
  }

  return {
    name: finalName,
    bio: finalBio,
    avatar_url: avatarUrl,
    avatar_nonce: avatarNonce,
    avatar_mime: avatarMime,
    avatar_version: media?.version ?? 0,
    avatar_media_id: media?.mediaId ?? null,
    avatar_key_id: media?.keyId ?? null,
    avatar_format: media?.format ?? (avatarNonce ? 1 : 0),
    avatar_media: media,
  };
}

/** Выйти из группы (owner должен сначала передать права или удалить её). */
export async function leaveGroup(groupId: string): Promise<void> {
  const { error } = await supabase.rpc("group_leave", { p_group_id: groupId });
  if (error) throw groupRpcError(error, "Не удалось выйти из группы");
}

/** Передать роль владельца другому участнику. */
export async function transferGroupOwner(groupId: string, targetId: string): Promise<void> {
  const { error } = await supabase.rpc("group_transfer_owner", {
    p_group_id: groupId,
    p_target: targetId,
  });
  if (error) throw groupRpcError(error, "Не удалось передать владельца");
}

/** Удалить группу (только владелец). */
export async function deleteGroup(groupId: string): Promise<void> {
  const { error } = await supabase.rpc("group_delete", { p_group_id: groupId });
  if (error) throw groupRpcError(error, "Не удалось удалить группу");
}

// ── Расшифровка (сторона получателя / список чатов) ─────────────────

/** Расшифровать пакет ключей из group_key_mailbox (Rust KeyStore, X25519 DH). */
export async function openGroupKeyPacket(
  senderPubB64: string,
  ciphertextB64: string,
  nonceB64: string,
): Promise<GroupSeedBundle> {
  return invoke<GroupSeedBundle>("group_open_key_packet", {
    senderPubB64,
    ciphertextB64,
    nonceB64,
  });
}

/** Расшифровать метаданные группы (Info_Key → XSalsa20-Poly1305).
 * avatar_url = путь в bucket avatars, avatar_nonce — для SecureAvatar. */
export async function openGroupMetadata(
  infoKeyB64: string,
  senderPubB64: string,
  metadataCtB64: string,
  nonceB64: string,
): Promise<{
  name: string;
  bio: string;
  avatar_url: string;
  avatar_nonce?: string;
  avatar_mime?: string;
}> {
  const json = await invoke<string>("group_open_metadata", {
    infoKeyB64,
    senderPubB64,
    metadataCtB64,
    nonceB64,
  });
  try {
    return JSON.parse(json);
  } catch {
    throw new Error("Групповые метаданные — невалидный JSON");
  }
}

// ── Локальный кэш групповых ключей (SQLCipher через chat-cache) ────
// После первого раскрытия пакета info_key/seed/msg_key_0 сохраняем ЗДЕСЬ,
// чтобы при следующем fetchChats не лезть в mailbox и не гонять DH.
import { cacheGetBounded, cacheSetBounded } from "@/hooks/echo/chat-cache";

function groupKeysCacheKey(userId: string): string {
  return `echo_group_keys_${userId}`;
}

/** Прочитать локальный кэш групповых ключей: { [groupId]: GroupSeedBundle }. */
export async function loadGroupKeys(userId: string): Promise<Record<string, GroupSeedBundle>> {
  try {
    const raw = await cacheGetBounded(groupKeysCacheKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Сохранить/обновить ключ одной группы в локальном кэше (fire-and-forget). */
export async function saveGroupKey(userId: string, groupId: string, keys: GroupSeedBundle): Promise<void> {
  const all = await loadGroupKeys(userId);
  all[groupId] = keys;
  await cacheSetBounded(groupKeysCacheKey(userId), JSON.stringify(all));
}

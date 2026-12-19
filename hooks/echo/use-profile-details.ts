// hooks/echo/use-profile-details.ts
import { useState, useEffect, useRef } from "react";
import { supabase } from "@/lib/supabase";
import { avatarMetaFromProfileRow } from "@/lib/avatar-service";
import { AVATAR_META_STALE_EVENT } from "./use-secure-media";
import { cacheGetBounded, cacheSetBounded } from "./chat-cache";
import { getCachedProfile, primeProfileCache, rememberProfile } from "./profile-cache";
import type { ViewedProfile } from "@/components/echo/app/profile-view-panel";

const VIEWED_PROFILE_PREFIX = "echo_viewed_profile_v1_";
const VIEWED_TTL_MS = 10 * 60 * 1000;

const memoryCache = new Map<string, { profile: ViewedProfile; at: number }>();
const inFlight = new Map<string, Promise<ViewedProfile | null>>();

function toViewedProfile(p: any, channel: any, gifts: any[], pubs: any[]): ViewedProfile {
  return {
    id: p.id,
    display_name: p.display_name || p.username,
    username: p.username,
    avatar_url: p.avatar_url,
    avatar_storage_path: p.avatar_storage_path,
    avatar_nonce: p.avatar_nonce,
    avatar_mime: p.avatar_mime,
    avatar_version: p.avatar_version ?? null,
    avatar_media_id: p.avatar_media_id ?? null,
    avatar_key_id: p.avatar_key_id ?? null,
    avatar_format: p.avatar_format ?? null,
    avatar_media: p.avatar_media ?? avatarMetaFromProfileRow(p),
    avatar_color: p.avatar_color,
    bio: p.bio,
    background: p.background,
    status_emoji: p.status_emoji,
    is_online: false, // подставь из onlineUsers снаружи
    last_seen_label: null, // подставь formatRelativeTime(p.last_seen_at) снаружи
    activity_type: p.share_listening_activity ? p.activity_type : null,
    activity_title: p.share_listening_activity ? p.activity_title : null,
    activity_subtitle: p.share_listening_activity ? p.activity_subtitle : null,
    activity_cover_url: p.share_listening_activity ? p.activity_cover_url : null,
    activity_cover_path: p.share_listening_activity ? p.activity_cover_path : null,
    activity_cover_nonce: p.share_listening_activity ? p.activity_cover_nonce : null,
    activity_audio_path: p.share_listening_activity ? p.activity_audio_path : null,
    activity_audio_nonce: p.share_listening_activity ? p.activity_audio_nonce : null,
    activity_file_url: p.share_listening_activity ? p.activity_file_url : null,
    channel_name: channel?.name ?? null,
    channel_username: channel?.username ?? null,
    channel_subscribers: channel?.subscribers_count ?? null,
    gifts: gifts ?? [],
    publications: pubs ?? [],
  };
}

async function loadProfileDetails(userId: string): Promise<ViewedProfile | null> {
  const [{ data: p }, { data: channel }, { data: gifts }, { data: pubs }] = await Promise.all([
    supabase.from("profiles").select("*").eq("id", userId).maybeSingle(),
    supabase.from("channels").select("*").eq("owner_id", userId).maybeSingle(),
    supabase.from("gifts").select("*").eq("owner_id", userId),
    supabase
      .from("publications")
      .select("*")
      .eq("owner_id", userId)
      .order("created_at", { ascending: false })
      .limit(9),
  ]);
  if (!p) return null;
  // Профиль дублируем в общий кэш: тот же человек в списке чатов,
  // упоминаниях и групповых отправителях больше не будет запрашиваться.
  // rememberProfile сам защищает от отката avatar_version и нормализует media.
  rememberProfile(p);
  const merged = getCachedProfile(p.id) ?? p;
  return toViewedProfile(merged, channel, gifts ?? [], pubs ?? []);
}

function avatarVer(p: { avatar_version?: number | null } | null | undefined): number {
  const n = Number(p?.avatar_version ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function mergeSharedProfile(prev: ViewedProfile, next: any): ViewedProfile {
  const base = toViewedProfile(next, null, prev.gifts, prev.publications);
  return {
    ...base,
    is_online: prev.is_online,
    last_seen_label: prev.last_seen_label,
    channel_name: prev.channel_name,
    channel_username: prev.channel_username,
    channel_subscribers: prev.channel_subscribers,
    gifts: prev.gifts,
    publications: prev.publications,
    stories: prev.stories,
  };
}

/**
 * Профиль для правой панели. Cache-first:
 *   1) память (мгновенно при повторном открытии);
 *   2) SQLCipher (офлайн после перезапуска);
 *   3) сеть — только если кэша нет или он старше TTL.
 * Ошибка сети никогда не стирает уже показанный кэш.
 */
export function useProfileDetails(userId: string | null) {
  const [profile, setProfile] = useState<ViewedProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const forceNextRef = useRef(false);

  // Событие «метаданные аватара устарели» (403/новая версия): сверяем
  // общий кэш профилей и перечитываем строку, не откатывая версию.
  useEffect(() => {
    if (!userId) return;
    const onStale = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: string; targetId?: string }>).detail;
      if (detail?.scope !== "profile" || detail?.targetId !== userId) return;
      const shared = getCachedProfile(userId);
      const current = memoryCache.get(userId)?.profile ?? null;
      if (shared && avatarVer(shared) >= avatarVer(current)) {
        const next = current ? mergeSharedProfile(current, shared) : toViewedProfile(shared, null, [], []);
        memoryCache.set(userId, { profile: next, at: memoryCache.get(userId)?.at ?? 0 });
        setProfile(next);
      }
      forceNextRef.current = true;
      setTick((t) => t + 1);
    };
    window.addEventListener(AVATAR_META_STALE_EVENT, onStale);
    return () => window.removeEventListener(AVATAR_META_STALE_EVENT, onStale);
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      setProfile(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const cacheKey = `${VIEWED_PROFILE_PREFIX}${userId}`;
    const forceNetwork = forceNextRef.current;
    forceNextRef.current = false;

    (async () => {
      // 1. Память — отдаём сразу, без мигания пустой панелью.
      const mem = memoryCache.get(userId);
      if (mem) {
        setProfile(mem.profile);
        setLoading(false);
      } else {
        // Сброс прошлого профиля, пока грузим новый.
        setProfile(null);
        setLoading(true);
      }

      // 2. Персист — если в памяти ещё нет.
      if (!mem) {
        try {
          const raw = await cacheGetBounded(cacheKey);
          if (cancelled) return;
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.profile) {
              const cached = { profile: parsed.profile as ViewedProfile, at: Number(parsed.at) || 0 };
              memoryCache.set(userId, cached);
              setProfile(cached.profile);
              setLoading(false);
            }
          }
        } catch (e) {
          console.warn("[PROFILE-CACHE] viewed profile read failed:", e);
        }
      }

      if (cancelled) return;

      // 2.5. Общий кэш профилей: синхронизируем ВСЕГДА, даже если в памяти
      // уже есть просмотренный профиль. Иначе после смены аватара на другом
      // устройстве старый viewed-кэш с свежим TTL перекрывал бы более новую
      // версию из profile-cache (list/realtime обновили только его).
      try {
        await primeProfileCache();
        if (cancelled) return;
        const shared = getCachedProfile(userId);
        if (shared) {
          const current = memoryCache.get(userId)?.profile ?? null;
          if (!current) {
            const seeded = toViewedProfile(shared, null, [], []);
            memoryCache.set(userId, { profile: seeded, at: 0 });
            setProfile(seeded);
            setLoading(false);
          } else if (avatarVer(shared) > avatarVer(current)) {
            // Берём только avatar-поля (остальные поля viewed-профиля могут
            // быть свежее, чем частичный/старый снимок из общего кэша).
            const next: ViewedProfile = {
              ...current,
              avatar_url: shared.avatar_url ?? null,
              avatar_storage_path: shared.avatar_storage_path ?? null,
              avatar_nonce: shared.avatar_nonce ?? null,
              avatar_mime: shared.avatar_mime ?? null,
              avatar_version: shared.avatar_version ?? null,
              avatar_media_id: shared.avatar_media_id ?? null,
              avatar_key_id: shared.avatar_key_id ?? null,
              avatar_format: shared.avatar_format ?? null,
              avatar_media:
                shared.avatar_media ?? avatarMetaFromProfileRow(shared),
            };
            const at = Date.now();
            memoryCache.set(userId, { profile: next, at });
            setProfile(next);
            void cacheSetBounded(
              cacheKey,
              JSON.stringify({ profile: next, at }),
            ).catch(() => {});
          }
        }
      } catch {
        /* ignore — ниже попробуем сеть */
      }

      if (cancelled) return;

      // 3. Свежесть: моложе TTL — сеть не трогаем (кроме force-сверки).
      const at = memoryCache.get(userId)?.at ?? 0;
      const hasFresh = !forceNetwork && Date.now() - at < VIEWED_TTL_MS;
      if (hasFresh) {
        setLoading(false);
        return;
      }

      // 4. Сеть — single-flight на пользователя (панель могут открыть
      // повторно, пока первый запрос ещё летит).
      let request = inFlight.get(userId);
      if (!request) {
        const created: Promise<ViewedProfile | null> = loadProfileDetails(userId);
        const cleanup = () => {
          if (inFlight.get(userId) === created) inFlight.delete(userId);
        };
        // both-ветки: не оставляем unhandled rejection при офлайне.
        void created.then(cleanup, cleanup);
        inFlight.set(userId, created);
        request = created;
      }

      let fresh: ViewedProfile | null = null;
      try {
        fresh = await request;
      } catch (e) {
        // Офлайн: уже показанный кэш (memory/SQLCipher/общий профиль)
        // остаётся на экране, панель не зависает в загрузке.
        console.warn("[PROFILE-CACHE] viewed profile fetch failed:", e);
      }
      if (cancelled || !fresh) {
        if (!cancelled) setLoading(false);
        return;
      }

      // Не применяем ответ с версией аватара меньше уже известной.
      const knownVer = Math.max(
        avatarVer(memoryCache.get(userId)?.profile),
        avatarVer(getCachedProfile(userId)),
      );
      if (avatarVer(fresh) < knownVer) {
        setLoading(false);
        return;
      }

      memoryCache.set(userId, { profile: fresh, at: Date.now() });
      setProfile(fresh);
      setLoading(false);
      void cacheSetBounded(
        cacheKey,
        JSON.stringify({ profile: fresh, at: Date.now() }),
      ).catch((e) => console.warn("[PROFILE-CACHE] viewed profile write failed:", e));
    })();

    return () => {
      cancelled = true;
    };
  }, [userId, tick]);

  return { profile, loading };
}

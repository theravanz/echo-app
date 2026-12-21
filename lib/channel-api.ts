"use client";

/**
 * ChannelServiceClient — typed client for `echo-channel-service`.
 *
 * Channel posts are PUBLIC content. This module must never touch the E2E
 * pipeline (`crypto_encrypt` / `crypto_decrypt`, `nonce`, `e2ee_keys`,
 * `crypto.rs`). It only talks to the Rust service over HTTP/WebSocket and
 * optionally uploads public files into the `channel-media` bucket.
 *
 * Env (client, build-time):
 *   NEXT_PUBLIC_CHANNEL_SERVICE_URL=https://channels.example.com
 *   NEXT_PUBLIC_CHANNELS_V2=true
 *   NEXT_PUBLIC_FEED_RANKING_ENABLED=true
 *   NEXT_PUBLIC_FEED_SERVICE_URL=        (optional direct feed endpoint;
 *                                         by default requests go through the
 *                                         channel-service proxy backed by
 *                                         server-side FEED_SERVICE_URL)
 */

import { supabase } from "@/lib/supabase";
import type { ShieldMediaV2Meta } from "@/lib/media";

export const CHANNEL_MEDIA_BUCKET = "channel-media";
const HTTP_TIMEOUT_MS = 15_000;
const WS_HEARTBEAT_MS = 25_000;
const WS_STALE_MS = 75_000;
const WS_AUTH_TIMEOUT_MS = 9_000;
const WS_MAX_BACKOFF_MS = 30_000;

// ─── DTOs (mirror echo-channel-service/src/models.rs) ───

export interface Channel {
  id: string;
  owner_id: string | null;
  name: string;
  username: string;
  avatar_url: string | null;
  subscribers_count: number;
  description: string | null;
  avatar_path: string | null;
  avatar_mime: string | null;
  is_public: boolean;
  allow_in_feed: boolean;
  last_post_seq: number;
  posts_count: number;
  created_at: string;
  updated_at: string;
}

export interface MeChannel extends Channel {
  last_read_seq: number;
  muted: boolean;
  subscribed_at: string;
  unread: number;
}

export interface ChannelMedia {
  bucket: string;
  path: string;
  mime: string;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  /** Optional precomputed public URL; normally derived from bucket+path. */
  url?: string | null;
}

export interface ChannelPost {
  channel_id: string;
  seq_id: number;
  id: string;
  author_id: string | null;
  content: string;
  content_format: "plain" | "markdown" | string;
  media: ChannelMedia[] | null;
  link_preview: Record<string, unknown> | null;
  in_feed: boolean;
  is_edited: boolean;
  edited_at: string | null;
  deleted_at: string | null;
  views_count: number;
  forwards_count: number;
  reactions_count: number;
  comments_count: number;
  created_at: string;
  /** Local-only optimistic flag (never sent to the service). */
  _pending?: boolean;
}

export interface PostsPage {
  posts: ChannelPost[];
  next_before_seq: number | null;
  next_after_seq: number | null;
  has_more: boolean;
}

export interface MeChannelsResponse {
  channels: MeChannel[];
  next_cursor: string | null;
}

export type FeedSource =
  | "subscriptions"
  | "collaborative"
  | "trending"
  | "discovery"
  | "fallback"
  | string;

export interface FeedItem {
  post: ChannelPost;
  channel: Channel;
  /** Ranking source (debug/analytics hint; the UI must not depend on it). */
  source?: FeedSource;
  /** Optional ranking score; never used for client-side sorting. */
  score?: number;
}

export interface FeedResponse {
  items: FeedItem[];
  next_cursor: string | null;
  /** Local-only marker: the service reset an expired cursor and replayed page 1. */
  cursor_reset?: boolean;
}

export interface ForYouFeedResponse extends FeedResponse {
  generated_at?: string;
}

export type ChannelPostEvent =
  | { type: "view" }
  | { type: "dwell_time"; metadata: { dwell_ms: number; completed?: boolean } }
  | { type: "reaction"; metadata?: { emoji?: string } }
  | { type: "forward"; metadata?: { target?: string } }
  | { type: "share" }
  | { type: "click" }
  | { type: "hide"; metadata?: { reason?: string } };

export type ChannelPostEventType = ChannelPostEvent["type"];

export interface PostSignalItem {
  postId: string;
  event: ChannelPostEvent;
}

export interface PostEventOptions {
  keepalive?: boolean;
  auth?: boolean;
}

export interface PostEventsBatchResult {
  ok: PostSignalItem[];
  failed: PostSignalItem[];
}

export interface SubscribeResponse {
  channel_id: string;
  subscribed: boolean;
  created: boolean;
  last_read_seq: number;
  muted: boolean;
}

export interface MarkReadResponse {
  channel_id: string;
  last_read_seq: number;
}

export interface ChannelSubscriber {
  user_id: string;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
  avatar_color: string | null;
  avatar_storage_path: string | null;
  avatar_nonce: string | null;
  avatar_mime: string | null;
  avatar_version: number | null;
  avatar_media_id: string | null;
  avatar_key_id: string | null;
  avatar_format: number | null;
  avatar_media: ShieldMediaV2Meta | null;
  subscribed_at: string;
  banned?: boolean;
}

export interface ChannelBan extends Omit<ChannelSubscriber, "subscribed_at" | "banned"> {
  banned_at: string;
  reason: string | null;
}

export interface SubscribersPage {
  subscribers: ChannelSubscriber[];
  next_cursor: string | null;
}

export interface BansPage {
  bans: ChannelBan[];
  next_cursor: string | null;
}

export interface CreateChannelInput {
  name: string;
  username: string;
  description?: string | null;
  avatar_url?: string | null;
  avatar_path?: string | null;
  avatar_mime?: string | null;
  is_public?: boolean;
  allow_in_feed?: boolean;
}

export interface PublishPostInput {
  content: string;
  content_format?: "plain" | "markdown";
  media?: ChannelMedia[] | null;
}

export class ChannelApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter?: number;

  constructor(code: string, message: string, status = 0, retryAfter?: number) {
    super(message || code);
    this.name = "ChannelApiError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// ─── Config helpers ───

function trimUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function channelServiceBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_CHANNEL_SERVICE_URL;
  if (!raw || !raw.trim()) return null;
  return trimUrl(raw);
}

/** `CHANNELS_V2` feature flag on the client. Off unless explicitly enabled. */
export function channelsV2Enabled(): boolean {
  const flag = (process.env.NEXT_PUBLIC_CHANNELS_V2 ?? "").trim().toLowerCase();
  if (flag === "true" || flag === "1" || flag === "on") return true;
  if (flag === "false" || flag === "0" || flag === "off") return false;
  // Не задан — включаем только если сервис сконфигурирован.
  return Boolean(channelServiceBaseUrl());
}

/**
 * `NEXT_PUBLIC_FEED_RANKING_ENABLED` — client flag for the ranked "Для вас"
 * tab. Off by default to match server-side `FEED_RANKING_ENABLED=false`.
 * When disabled the client falls back to the chronological feed.
 */
export function feedRankingEnabled(): boolean {
  const flag = (process.env.NEXT_PUBLIC_FEED_RANKING_ENABLED ?? "").trim().toLowerCase();
  return flag === "true" || flag === "1" || flag === "on";
}

/**
 * Feed endpoints normally go through `echo-channel-service`
 * (`NEXT_PUBLIC_CHANNEL_SERVICE_URL`), which proxies to `feed-service` via
 * server-side `FEED_SERVICE_URL`. A direct public override is optional.
 */
export function feedServiceBaseUrl(): string | null {
  const direct = process.env.NEXT_PUBLIC_FEED_SERVICE_URL;
  if (direct && direct.trim()) return trimUrl(direct);
  return channelServiceBaseUrl();
}

function serializePostEvent(event: ChannelPostEvent): Record<string, unknown> {
  if (event.type === "dwell_time") {
    const dwellMs = Math.max(0, Math.min(180_000, Math.round(Number(event.metadata?.dwell_ms) || 0)));
    return {
      type: event.type,
      dwell_ms: dwellMs,
      metadata: { ...event.metadata, dwell_ms: dwellMs },
    };
  }
  if ("metadata" in event && event.metadata && Object.keys(event.metadata).length > 0) {
    return { type: event.type, metadata: event.metadata };
  }
  return { type: event.type };
}

export function channelWebSocketUrl(): string | null {
  const base = channelServiceBaseUrl();
  if (!base) return null;
  try {
    const url = new URL(base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/ws`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

async function getAccessToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

function buildQuery(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

// ─── HTTP client ───

export class ChannelServiceClient {
  private readonly baseUrl: string;
  private readonly feedBaseUrl: string;
  /** `null` — ещё не проверяли; `false` — старый сервер (404/405), шлём per-event. */
  private batchEventsSupported: boolean | null = null;

  constructor(baseUrl = channelServiceBaseUrl()) {
    if (!baseUrl) {
      throw new ChannelApiError(
        "channels_not_configured",
        "NEXT_PUBLIC_CHANNEL_SERVICE_URL is not set",
      );
    }
    this.baseUrl = trimUrl(baseUrl);
    try {
      this.feedBaseUrl = feedServiceBaseUrl() ?? this.baseUrl;
    } catch {
      this.feedBaseUrl = this.baseUrl;
    }
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    options: { auth?: boolean; baseUrl?: string } = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    headers.set("accept", "application/json");

    if (options.auth !== false) {
      const token = await getAccessToken();
      if (token) headers.set("authorization", `Bearer ${token}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(`${options.baseUrl ?? this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if ((error as Error)?.name === "AbortError") {
        throw new ChannelApiError("timeout", "channel service request timed out");
      }
      throw new ChannelApiError("network_error", "channel service is unreachable");
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    let payload: any = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }

    if (!response.ok) {
      const error = payload?.error ?? {};
      const retryAfterRaw = response.headers.get("retry-after");
      const retryAfter = retryAfterRaw ? Number(retryAfterRaw) : undefined;
      throw new ChannelApiError(
        String(error.code || `http_${response.status}`),
        String(error.message || response.statusText || "channel service error"),
        response.status,
        Number.isFinite(retryAfter) ? retryAfter : undefined,
      );
    }

    return payload as T;
  }

  // ── Channels ──

  getChannel(channelId: string): Promise<Channel> {
    return this.request<Channel>(`/v1/channels/${encodeURIComponent(channelId)}`, {}, { auth: false });
  }

  getChannelByUsername(username: string): Promise<Channel> {
    const clean = username.trim().replace(/^@/, "");
    return this.request<Channel>(
      `/v1/channels/by-username/${encodeURIComponent(clean)}`,
      {},
      { auth: false },
    );
  }

  createChannel(input: CreateChannelInput): Promise<Channel> {
    return this.request<Channel>("/v1/channels", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  updateChannel(
    channelId: string,
    patch: Partial<Pick<Channel, "name" | "description" | "avatar_url" | "avatar_path" | "avatar_mime" | "is_public" | "allow_in_feed">>,
  ): Promise<Channel> {
    return this.request<Channel>(`/v1/channels/${encodeURIComponent(channelId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deleteChannel(channelId: string): Promise<void> {
    return this.request<void>(`/v1/channels/${encodeURIComponent(channelId)}`, {
      method: "DELETE",
    });
  }

  // ── Posts ──

  listPosts(
    channelId: string,
    opts: { before_seq?: number; after_seq?: number; limit?: number } = {},
  ): Promise<PostsPage> {
    const query = buildQuery({
      before_seq: opts.before_seq,
      after_seq: opts.after_seq,
      limit: opts.limit,
    });
    return this.request<PostsPage>(
      `/v1/channels/${encodeURIComponent(channelId)}/posts${query}`,
      {},
      { auth: false },
    );
  }

  /** Gap-fill after a WebSocket hint / reconnect. Ascending order, max 100. */
  postsAfter(channelId: string, afterSeq: number, limit = 100): Promise<PostsPage> {
    const query = buildQuery({ after_seq: afterSeq, limit });
    return this.request<PostsPage>(
      `/v1/channels/${encodeURIComponent(channelId)}/posts/after${query}`,
      {},
      { auth: false },
    );
  }

  publishPost(channelId: string, input: PublishPostInput): Promise<ChannelPost> {
    return this.request<ChannelPost>(
      `/v1/channels/${encodeURIComponent(channelId)}/posts`,
      {
        method: "POST",
        body: JSON.stringify({
          content: input.content,
          content_format: input.content_format ?? "plain",
          media: input.media ?? null,
        }),
      },
    );
  }

  deletePost(channelId: string, seqId: number): Promise<void> {
    return this.request<void>(
      `/v1/channels/${encodeURIComponent(channelId)}/posts/${seqId}`,
      { method: "DELETE" },
    );
  }

  // ── Subscriptions ──

  subscribe(channelId: string): Promise<SubscribeResponse> {
    return this.request<SubscribeResponse>(
      `/v1/channels/${encodeURIComponent(channelId)}/subscribe`,
      { method: "POST" },
    );
  }

  unsubscribe(channelId: string): Promise<void> {
    return this.request<void>(
      `/v1/channels/${encodeURIComponent(channelId)}/subscribe`,
      { method: "DELETE" },
    );
  }

  /** Toggle notification muting for an existing subscription. */
  setMuted(channelId: string, muted: boolean): Promise<SubscribeResponse> {
    return this.request<SubscribeResponse>(
      `/v1/channels/${encodeURIComponent(channelId)}/subscribe`,
      { method: "PATCH", body: JSON.stringify({ muted }) },
    );
  }

  markRead(channelId: string, seq: number): Promise<MarkReadResponse> {
    return this.request<MarkReadResponse>(
      `/v1/channels/${encodeURIComponent(channelId)}/read`,
      { method: "POST", body: JSON.stringify({ seq }) },
    );
  }

  myChannels(cursor?: string | null, limit = 100): Promise<MeChannelsResponse> {
    const query = buildQuery({ cursor, limit });
    return this.request<MeChannelsResponse>(`/v1/me/channels${query}`);
  }

  // ── Moderation (owner/admin) ──

  listSubscribers(
    channelId: string,
    opts: { cursor?: string | null; limit?: number; q?: string } = {},
  ): Promise<SubscribersPage> {
    const query = buildQuery({ cursor: opts.cursor, limit: opts.limit, q: opts.q });
    return this.request<SubscribersPage>(
      `/v1/channels/${encodeURIComponent(channelId)}/subscribers${query}`,
    );
  }

  kickSubscriber(channelId: string, userId: string): Promise<void> {
    return this.request<void>(
      `/v1/channels/${encodeURIComponent(channelId)}/subscribers/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  }

  listBans(
    channelId: string,
    opts: { cursor?: string | null; limit?: number; q?: string } = {},
  ): Promise<BansPage> {
    const query = buildQuery({ cursor: opts.cursor, limit: opts.limit, q: opts.q });
    return this.request<BansPage>(
      `/v1/channels/${encodeURIComponent(channelId)}/bans${query}`,
    );
  }

  banSubscriber(channelId: string, userId: string, reason?: string | null): Promise<void> {
    return this.request<void>(
      `/v1/channels/${encodeURIComponent(channelId)}/bans`,
      {
        method: "POST",
        body: JSON.stringify({ user_id: userId, reason: reason ?? null }),
      },
    );
  }

  unbanSubscriber(channelId: string, userId: string): Promise<void> {
    return this.request<void>(
      `/v1/channels/${encodeURIComponent(channelId)}/bans/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  }

  feed(cursor?: string | null, limit = 50): Promise<FeedResponse> {
    const query = buildQuery({ cursor, limit });
    return this.request<FeedResponse>(`/v1/feed${query}`, {}, { auth: false });
  }

  /**
   * Ranked "Для вас" feed (`GET /v1/feed/for-you`).
   *
   * An expired snapshot cursor (`410 feed_cursor_expired`) automatically
   * resets to the first page; the returned response is marked with
   * `cursor_reset: true` so callers can replace their list instead of
   * appending.
   */
  async getForYouFeed(
    cursor?: string | null,
    limit = 20,
    refresh = false,
  ): Promise<ForYouFeedResponse> {
    const fetchPage = (nextCursor?: string | null) => {
      const query = buildQuery({
        cursor: nextCursor,
        limit,
        refresh: refresh ? 1 : undefined,
      });
      return this.request<ForYouFeedResponse>(
        `/v1/feed/for-you${query}`,
        {},
        { baseUrl: this.feedBaseUrl },
      );
    };

    try {
      return await fetchPage(cursor);
    } catch (error) {
      const expired =
        error instanceof ChannelApiError &&
        (error.status === 410 || error.code === "feed_cursor_expired");
      if (expired && cursor) {
        const page = await fetchPage(null);
        return { ...page, cursor_reset: true };
      }
      throw error;
    }
  }

  /** Chronological subscriptions feed (`GET /v1/feed/following`, JWT required). */
  async getFollowingFeed(cursor?: string | null, limit = 50): Promise<FeedResponse> {
    const fetchPage = (nextCursor?: string | null) => {
      const query = buildQuery({ cursor: nextCursor, limit });
      return this.request<FeedResponse>(
        `/v1/feed/following${query}`,
        {},
        { baseUrl: this.feedBaseUrl },
      );
    };

    try {
      return await fetchPage(cursor);
    } catch (error) {
      const expired =
        error instanceof ChannelApiError &&
        (error.status === 410 || error.code === "feed_cursor_expired");
      if (expired && cursor) {
        const page = await fetchPage(null);
        return { ...page, cursor_reset: true };
      }
      throw error;
    }
  }

  /** Backward-compatible aliases matching the client integration spec. */
  forYouFeed(cursor?: string | null, limit = 20, refresh = false): Promise<ForYouFeedResponse> {
    return this.getForYouFeed(cursor, limit, refresh);
  }

  followingFeed(cursor?: string | null, limit = 50): Promise<FeedResponse> {
    return this.getFollowingFeed(cursor, limit);
  }

  private async sendPostEvent(
    postId: string,
    event: ChannelPostEvent | ChannelPostEventType,
    options: PostEventOptions = {},
  ): Promise<void> {
    const normalized: ChannelPostEvent =
      typeof event === "string" ? ({ type: event } as ChannelPostEvent) : event;
    const keepalive = options.keepalive ?? (
      normalized.type === "dwell_time" || normalized.type === "hide"
    );
    await this.request<void>(
      `/v1/posts/${encodeURIComponent(postId)}/events`,
      {
        method: "POST",
        body: JSON.stringify(serializePostEvent(normalized)),
        keepalive,
      },
      { auth: options.auth },
    );
  }

  /** Best-effort post signal (`view`, `dwell_time`, `reaction`, `forward`, `share`, `click`, `hide`). */
  async postEvent(
    postId: string,
    event: ChannelPostEvent | ChannelPostEventType,
    options: PostEventOptions = {},
  ): Promise<void> {
    try {
      await this.sendPostEvent(postId, event, options);
    } catch {
      /* events are non-critical and may not be deployed yet */
    }
  }

  private async sendBatchRequest(
    items: PostSignalItem[],
    options: PostEventOptions = {},
  ): Promise<PostEventsBatchResult> {
    const payload = await this.request<any>(
      "/v1/events/batch",
      {
        method: "POST",
        body: JSON.stringify({
          events: items.map((item) => ({
            post_id: item.postId,
            ...serializePostEvent(item.event),
          })),
        }),
        keepalive: options.keepalive ?? false,
      },
      { auth: options.auth },
    );
    const results: any[] = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.results)
        ? payload.results
        : Array.isArray(payload?.items)
          ? payload.items
          : [];
    const ok: PostSignalItem[] = [];
    const failed: PostSignalItem[] = [];
    items.forEach((item, index) => {
      const result = results[index];
      if (result && result.accepted !== false && !result.error) ok.push(item);
      else failed.push(item);
    });
    return { ok, failed };
  }

  /**
   * Best-effort batch: tries `POST /v1/events/batch` (single request) and
   * falls back to one request per event on old servers (404/405). Returns
   * which items were accepted and which failed so callers can release claims.
   */
  async postEventsBatch(
    items: PostSignalItem[],
    options: PostEventOptions = {},
  ): Promise<PostEventsBatchResult> {
    if (!items?.length) return { ok: [], failed: [] };

    if (this.batchEventsSupported !== false) {
      try {
        const result = await this.sendBatchRequest(items, options);
        this.batchEventsSupported = true;
        return result;
      } catch (error) {
        if (
          error instanceof ChannelApiError &&
          (error.status === 404 || error.status === 405)
        ) {
          this.batchEventsSupported = false;
        } else {
          // 401/403/400/network/5xx: весь батч не принят, но per-event
          // повторять не нужно (кроме 404/405 — старый сервер без роута).
          return { ok: [], failed: [...items] };
        }
      }
    }

    const settled = await Promise.allSettled(
      items.map((item) => this.sendPostEvent(item.postId, item.event, options)),
    );
    const ok: PostSignalItem[] = [];
    const failed: PostSignalItem[] = [];
    settled.forEach((result, index) => {
      if (result.status === "fulfilled") ok.push(items[index]);
      else failed.push(items[index]);
    });
    return { ok, failed };
  }
}

let sharedClient: ChannelServiceClient | null = null;

/** Lazy singleton. Returns null when channels are disabled/unconfigured. */
export function getChannelClient(): ChannelServiceClient | null {
  if (!channelsV2Enabled()) return null;
  if (!channelServiceBaseUrl()) return null;
  if (!sharedClient) sharedClient = new ChannelServiceClient();
  return sharedClient;
}

// ─── Public media ───

/**
 * Resolve a public `channel-media` object to a URL.
 *
 * Channel media is not encrypted and has no `nonce`; this intentionally does
 * not call signed URLs or the Rust crypto layer.
 */
export function channelMediaUrl(media: ChannelMedia | null | undefined): string | null {
  if (!media) return null;
  if (media.url) return media.url;
  if (!media.path) return null;
  const bucket = media.bucket || CHANNEL_MEDIA_BUCKET;
  try {
    return supabase.storage.from(bucket).getPublicUrl(media.path).data.publicUrl;
  } catch {
    return null;
  }
}

/** Upload a public channel avatar into the `channel-media` bucket. */
export async function uploadChannelAvatar(
  file: File,
): Promise<{ avatar_path: string; avatar_mime: string }> {
  const ext = (file.name.split(".").pop() || "img").toLowerCase().slice(0, 8);
  const path = `avatars/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const mime = file.type || "image/*";
  const { error } = await supabase.storage.from(CHANNEL_MEDIA_BUCKET).upload(path, file, {
    cacheControl: "31536000",
    contentType: mime,
    upsert: false,
  });
  if (error) throw error;
  return { avatar_path: path, avatar_mime: mime };
}

export function channelAvatarUrl(channel: Pick<Channel, "avatar_url" | "avatar_path"> | null | undefined): string | null {
  if (!channel) return null;
  if (channel.avatar_url) return channel.avatar_url;
  if (channel.avatar_path) {
    return channelMediaUrl({ bucket: CHANNEL_MEDIA_BUCKET, path: channel.avatar_path, mime: "image/*" });
  }
  return null;
}

// ─── WebSocket ───

export type ChannelSocketStatus =
  | "idle"
  | "connecting"
  | "open"
  | "authenticated"
  | "reconnecting"
  | "closed";

export type ChannelSocketEvent =
  | { type: "status"; status: ChannelSocketStatus }
  | { type: "authenticated" }
  | { type: "hint"; channel_id: string; seq_id: number }
  | { type: "lagged"; skipped: number }
  | { type: "subscribed"; channel_id: string }
  | { type: "unsubscribed"; channel_id: string }
  | { type: "error"; code?: string; message?: string };

type ChannelSocketListener = (event: ChannelSocketEvent) => void;

/**
 * One multiplexed `/v1/ws` connection per application.
 *
 * - first-frame JWT auth (`{"op":"auth","token"}`);
 * - dynamic `sub` / `unsub` with local ref-counting;
 * - `ping`/`pong` application heartbeat;
 * - exponential backoff reconnect and automatic resubscription.
 */
export class ChannelSocket {
  private socket: WebSocket | null = null;
  private status: ChannelSocketStatus = "idle";
  private readonly desired = new Map<string, number>();
  private readonly listeners = new Set<ChannelSocketListener>();
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPongAt = 0;
  private authenticated = false;
  private stopped = false;
  private onlineHandler: (() => void) | null = null;
  private visibilityHandler: (() => void) | null = null;

  private readonly tokenProvider: () => Promise<string | null>;

  constructor(tokenProvider: () => Promise<string | null> = getAccessToken) {
    this.tokenProvider = tokenProvider;
  }

  getStatus(): ChannelSocketStatus {
    return this.status;
  }

  addListener(listener: ChannelSocketListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Ref-counted subscription. The returned function releases one reference;
   * the server `unsub` is sent only when the last local reference is gone.
   */
  subscribe(channelId: string): () => void {
    if (!channelId) return () => {};
    this.desired.set(channelId, (this.desired.get(channelId) ?? 0) + 1);
    this.connect();
    this.sendSub(channelId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.desired.get(channelId) ?? 1) - 1;
      if (next <= 0) {
        this.desired.delete(channelId);
        this.sendFrame({ op: "unsub", channel_id: channelId });
      } else {
        this.desired.set(channelId, next);
      }
    };
  }

  ensureConnected(): void {
    if (!channelsV2Enabled() || !channelWebSocketUrl()) return;
    this.stopped = false;
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.connect();
  }

  private connect(): void {
    if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
    if (!channelsV2Enabled()) return;
    const url = channelWebSocketUrl();
    if (!url) return;
    if (this.socket) return;

    this.stopped = false;
    this.clearReconnectTimer();
    this.attachBrowserHooks();
    this.setStatus(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.authenticated = false;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.lastPongAt = Date.now();
      this.setStatus("open");
      void (async () => {
        const token = await this.tokenProvider();
        if (this.socket !== socket) return;
        if (!token) {
          // Unauthenticated sockets cannot subscribe; reconnect later.
          this.scheduleReconnect();
          try { socket.close(); } catch { /* ignore */ }
          return;
        }
        this.sendFrame({ op: "auth", token });
        this.authTimer = setTimeout(() => {
          if (!this.authenticated && this.socket === socket) {
            try { socket.close(); } catch { /* ignore */ }
          }
        }, WS_AUTH_TIMEOUT_MS);
        this.startHeartbeat();
      })();
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      let frame: any;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      this.handleFrame(frame);
    };

    socket.onerror = () => {
      try { socket.close(); } catch { /* ignore */ }
    };

    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.authenticated = false;
      this.stopHeartbeat();
      this.clearAuthTimer();
      this.setStatus("closed");
      if (!this.stopped) this.scheduleReconnect();
    };
  }

  private handleFrame(frame: any): void {
    switch (frame?.type) {
      case "authenticated":
        this.authenticated = true;
        this.reconnectAttempts = 0;
        this.clearAuthTimer();
        this.setStatus("authenticated");
        this.emit({ type: "authenticated" });
        // Restore every active subscription after (re)connect.
        for (const channelId of this.desired.keys()) this.sendSub(channelId);
        break;
      case "hint": {
        const channelId = String(frame.channel_id || "");
        const seq = Number(frame.seq_id);
        if (!channelId || !Number.isFinite(seq)) return;
        this.emit({ type: "hint", channel_id: channelId, seq_id: seq });
        break;
      }
      case "pong":
        this.lastPongAt = Date.now();
        break;
      case "lagged":
        this.emit({ type: "lagged", skipped: Number(frame.skipped) || 0 });
        break;
      case "subscribed":
        this.emit({ type: "subscribed", channel_id: String(frame.channel_id || "") });
        break;
      case "unsubscribed":
        this.emit({ type: "unsubscribed", channel_id: String(frame.channel_id || "") });
        break;
      case "error":
        this.emit({ type: "error", code: frame.code, message: frame.message });
        break;
      default:
        break;
    }
  }

  private sendSub(channelId: string): void {
    if (!this.authenticated) return;
    if ((this.desired.get(channelId) ?? 0) <= 0) return;
    this.sendFrame({ op: "sub", channel_id: channelId });
  }

  private sendFrame(frame: Record<string, unknown>): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      /* reconnect will restore subscriptions */
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastPongAt > WS_STALE_MS) {
        try { this.socket?.close(); } catch { /* ignore */ }
        return;
      }
      this.sendFrame({ op: "ping" });
    }, WS_HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearAuthTimer(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const attempt = Math.min(this.reconnectAttempts, 10);
    const base = Math.min(500 * 2 ** attempt, WS_MAX_BACKOFF_MS);
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectAttempts += 1;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, base + jitter);
  }

  private attachBrowserHooks(): void {
    if (typeof window === "undefined" || this.onlineHandler) return;
    this.onlineHandler = () => this.ensureConnected();
    this.visibilityHandler = () => {
      if (document.visibilityState === "visible") this.ensureConnected();
    };
    window.addEventListener("online", this.onlineHandler);
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  private setStatus(status: ChannelSocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ type: "status", status });
  }

  private emit(event: ChannelSocketEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        console.warn("[CHANNEL-WS] listener failed:", error);
      }
    }
  }
}

let sharedSocket: ChannelSocket | null = null;

export function getChannelSocket(): ChannelSocket {
  if (!sharedSocket) sharedSocket = new ChannelSocket();
  return sharedSocket;
}

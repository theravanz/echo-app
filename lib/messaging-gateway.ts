"use client";

/**
 * Client for `echo-messaging-service` (Phase 6 Stage 2).
 *
 * Transport for realtime message hints and ephemeral statuses:
 *   - WebSocket `/v1/ws` (multiplexed chat subscriptions, ref-counted);
 *   - HTTP endpoints for typing/presence/read and keyset gap-fill.
 *
 * E2EE is untouched: the gateway returns the same ciphertext rows as the
 * RPCs, and decryption stays in `useE2EE` / `crypto.rs`.
 *
 * Env (client, build-time):
 *   NEXT_PUBLIC_MESSAGING_GATEWAY_URL=https://messaging.example.com
 *   NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED=true|false
 * If the URL is set and the flag is unset, the gateway is enabled.
 */

import { supabase } from "@/lib/supabase";

const HTTP_TIMEOUT_MS = 15_000;
const WS_HEARTBEAT_MS = 25_000;
const WS_STALE_MS = 75_000;
const WS_AUTH_TIMEOUT_MS = 9_000;
const WS_MAX_BACKOFF_MS = 30_000;

function trimUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function messagingGatewayBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_URL;
  if (!raw || !raw.trim()) return null;
  return trimUrl(raw);
}

export function messagingGatewayEnabled(): boolean {
  const flag = (process.env.NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED ?? "")
    .trim()
    .toLowerCase();
  if (flag === "true" || flag === "1" || flag === "on") return true;
  if (flag === "false" || flag === "0" || flag === "off") return false;
  return Boolean(messagingGatewayBaseUrl());
}

export function messagingGatewayWebSocketUrl(): string | null {
  const base = messagingGatewayBaseUrl();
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

/** Conversation id for gateway endpoints (`chat.chat_id`; groups use id). */
export function gatewayChatId(chat: {
  id: string;
  type?: string | null;
  chat_id?: string | null;
}): string | null {
  if (chat.chat_id && String(chat.chat_id).trim()) return String(chat.chat_id);
  if (chat.type === "group") return chat.id;
  return null;
}

export type MessagingGatewayStatus =
  | "idle"
  | "connecting"
  | "open"
  | "authenticated"
  | "reconnecting"
  | "closed";

export type MessagingGatewayEvent =
  | { type: "status"; status: MessagingGatewayStatus }
  | { type: "authenticated"; user_id?: string }
  | {
      type: "hint";
      chat_id: string;
      seq_id: number;
      message_id?: string;
      event?: "insert" | "update" | "delete" | string;
      sender_id?: string;
    }
  | { type: "typing"; chat_id: string; user_id: string; ttl_ms: number }
  | {
      type: "presence";
      chat_id: string;
      user_id: string;
      online: boolean;
      last_seen?: string | null;
    }
  | { type: "read"; chat_id: string; user_id: string; seq_id: number }
  | {
      type: "delivery";
      chat_id: string;
      message_id: string;
      user_id?: string;
      state: string;
    }
  | { type: "lagged"; skipped: number }
  | { type: "subscribed"; chat_id: string }
  | { type: "unsubscribed"; chat_id: string }
  | { type: "error"; code?: string; message?: string };

type MessagingGatewayListener = (event: MessagingGatewayEvent) => void;

/** Parses one server frame into a typed event (null for unknown/pong). */
export function parseGatewayFrame(raw: unknown): MessagingGatewayEvent | null {
  let frame: any = raw;
  if (typeof raw === "string") {
    try {
      frame = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!frame || typeof frame !== "object") return null;

  switch (frame.type) {
    case "authenticated":
      return {
        type: "authenticated",
        user_id: typeof frame.user_id === "string" ? frame.user_id : undefined,
      };
    case "hint": {
      const chatId = String(frame.chat_id || "");
      const seq = Number(frame.seq_id);
      if (!chatId || !Number.isFinite(seq)) return null;
      return {
        type: "hint",
        chat_id: chatId,
        seq_id: seq,
        ...(typeof frame.message_id === "string"
          ? { message_id: frame.message_id }
          : {}),
        ...(typeof frame.event === "string" ? { event: frame.event } : {}),
        ...(typeof frame.sender_id === "string"
          ? { sender_id: frame.sender_id }
          : {}),
      };
    }
    case "typing": {
      const chatId = String(frame.chat_id || "");
      const userId = String(frame.user_id || "");
      if (!chatId || !userId) return null;
      return {
        type: "typing",
        chat_id: chatId,
        user_id: userId,
        ttl_ms: Math.max(0, Number(frame.ttl_ms) || 0),
      };
    }
    case "presence": {
      const chatId = String(frame.chat_id || "");
      const userId = String(frame.user_id || "");
      if (!chatId || !userId) return null;
      return {
        type: "presence",
        chat_id: chatId,
        user_id: userId,
        online: Boolean(frame.online),
        last_seen:
          typeof frame.last_seen === "string" ? frame.last_seen : null,
      };
    }
    case "read": {
      const chatId = String(frame.chat_id || "");
      const userId = String(frame.user_id || "");
      const seq = Number(frame.seq_id);
      if (!chatId || !userId || !Number.isFinite(seq)) return null;
      return { type: "read", chat_id: chatId, user_id: userId, seq_id: seq };
    }
    case "delivery": {
      const chatId = String(frame.chat_id || "");
      const messageId = String(frame.message_id || "");
      if (!chatId || !messageId) return null;
      return {
        type: "delivery",
        chat_id: chatId,
        message_id: messageId,
        user_id:
          typeof frame.user_id === "string" ? frame.user_id : undefined,
        state: String(frame.state || ""),
      };
    }
    case "lagged":
      return { type: "lagged", skipped: Math.max(0, Number(frame.skipped) || 0) };
    case "subscribed":
      return { type: "subscribed", chat_id: String(frame.chat_id || "") };
    case "unsubscribed":
      return { type: "unsubscribed", chat_id: String(frame.chat_id || "") };
    case "error":
      return {
        type: "error",
        code: typeof frame.code === "string" ? frame.code : undefined,
        message: typeof frame.message === "string" ? frame.message : undefined,
      };
    default:
      return null;
  }
}

/** Bounded exponential reconnect with jitter (ms). */
export function nextReconnectDelay(attempt: number): number {
  const capped = Math.min(Math.max(0, attempt), 10);
  const base = Math.min(500 * 2 ** capped, WS_MAX_BACKOFF_MS);
  return base + Math.floor(Math.random() * 250);
}

async function getAccessToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

async function gatewayRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const base = messagingGatewayBaseUrl();
  if (!base) throw new Error("messaging_gateway_not_configured");
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const token = await getAccessToken();
  if (token) headers.set("authorization", `Bearer ${token}`);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? controller.signal,
    });
    if (!response.ok) {
      let code = `http_${response.status}`;
      try {
        const body = await response.json();
        code = body?.error?.code || code;
      } catch {
        /* ignore */
      }
      throw new Error(code);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

export interface GatewayMessageRow {
  id: string;
  chat_id?: string | null;
  seq_id?: number | null;
  sender_id: string;
  receiver_id?: string | null;
  content: string;
  nonce?: string | null;
  type?: string | null;
  status?: string | null;
  reply_to_id?: string | null;
  kind?: string | null;
  created_at: string;
  [key: string]: any;
}

export async function fetchGatewayMessages(
  chatId: string,
  params: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
  signal?: AbortSignal,
): Promise<{
  messages: GatewayMessageRow[];
  has_more: boolean;
  next_before_seq: number | null;
  next_after_seq: number | null;
}> {
  const search = new URLSearchParams();
  if (params.beforeSeq !== undefined) search.set("before_seq", String(params.beforeSeq));
  if (params.afterSeq !== undefined) search.set("after_seq", String(params.afterSeq));
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  const qs = search.toString();
  return gatewayRequest(
    `/v1/chats/${encodeURIComponent(chatId)}/messages${qs ? `?${qs}` : ""}`,
    { method: "GET", signal },
  );
}

export async function sendGatewayTyping(
  chatId: string,
  ttlMs?: number,
): Promise<void> {
  await gatewayRequest(`/v1/chats/${encodeURIComponent(chatId)}/typing`, {
    method: "POST",
    body: JSON.stringify(ttlMs ? { ttl_ms: ttlMs } : {}),
  });
}

export async function clearGatewayTyping(chatId: string): Promise<void> {
  await gatewayRequest(`/v1/chats/${encodeURIComponent(chatId)}/typing`, {
    method: "DELETE",
  });
}

export async function sendGatewayPresence(
  chatId: string,
  online = true,
): Promise<void> {
  await gatewayRequest(`/v1/chats/${encodeURIComponent(chatId)}/presence`, {
    method: online ? "POST" : "DELETE",
    ...(online ? { body: JSON.stringify({ online: true }) } : {}),
  });
}

export interface GatewayPresenceMember {
  user_id: string;
  online: boolean;
  last_seen: string | null;
}

export async function fetchGatewayPresence(
  chatId: string,
): Promise<GatewayPresenceMember[]> {
  const response = await gatewayRequest<{
    chat_id: string;
    members: GatewayPresenceMember[];
  }>(`/v1/chats/${encodeURIComponent(chatId)}/presence`, { method: "GET" });
  return Array.isArray(response?.members) ? response.members : [];
}

export async function markGatewayRead(
  chatId: string,
  seqId: number,
): Promise<{ chat_id: string; last_read_seq: number; unread_count: number }> {
  return gatewayRequest(`/v1/chats/${encodeURIComponent(chatId)}/read`, {
    method: "POST",
    body: JSON.stringify({ seq_id: seqId }),
  });
}

/**
 * One multiplexed `/v1/ws` connection per application.
 *
 * - first-frame JWT auth (`{"op":"auth","token"}`);
 * - dynamic `sub` / `unsub` with local ref-counting;
 * - `ping`/`pong` application heartbeat (also refreshes Redis presence TTL);
 * - exponential backoff reconnect and automatic resubscription.
 */
export class MessagingGatewaySocket {
  private socket: WebSocket | null = null;
  private status: MessagingGatewayStatus = "idle";
  private readonly desired = new Map<string, number>();
  private readonly listeners = new Set<MessagingGatewayListener>();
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

  getStatus(): MessagingGatewayStatus {
    return this.status;
  }

  getDesiredChats(): string[] {
    return Array.from(this.desired.keys());
  }

  addListener(listener: MessagingGatewayListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Ref-counted subscription; `unsub` is sent only when the last ref is gone. */
  subscribe(chatId: string): () => void {
    if (!chatId) return () => {};
    const next = (this.desired.get(chatId) ?? 0) + 1;
    this.desired.set(chatId, next);
    this.connect();
    if (next === 1) this.sendSub(chatId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.desired.get(chatId) ?? 1) - 1;
      if (count <= 0) {
        this.desired.delete(chatId);
        this.sendFrame({ op: "unsub", chat_id: chatId });
      } else {
        this.desired.set(chatId, count);
      }
    };
  }

  ensureConnected(): void {
    if (!messagingGatewayEnabled() || !messagingGatewayWebSocketUrl()) return;
    this.stopped = false;
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.connect();
  }

  private connect(): void {
    if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
    if (!messagingGatewayEnabled()) return;
    const url = messagingGatewayWebSocketUrl();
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
          this.scheduleReconnect();
          try {
            socket.close();
          } catch {
            /* ignore */
          }
          return;
        }
        this.sendFrame({ op: "auth", token });
        this.authTimer = setTimeout(() => {
          if (!this.authenticated && this.socket === socket) {
            try {
              socket.close();
            } catch {
              /* ignore */
            }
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
      try {
        socket.close();
      } catch {
        /* ignore */
      }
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
    if (frame?.type === "pong") {
      this.lastPongAt = Date.now();
      return;
    }
    const event = parseGatewayFrame(frame);
    if (!event) return;
    if (event.type === "authenticated") {
      this.authenticated = true;
      this.reconnectAttempts = 0;
      this.clearAuthTimer();
      this.setStatus("authenticated");
      this.emit(event);
      for (const chatId of this.desired.keys()) this.sendSub(chatId);
      return;
    }
    this.emit(event);
  }

  private sendSub(chatId: string): void {
    if (!this.authenticated) return;
    if ((this.desired.get(chatId) ?? 0) <= 0) return;
    this.sendFrame({ op: "sub", chat_id: chatId });
  }

  private sendFrame(frame: Record<string, unknown>): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      /* reconnect restores subscriptions */
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastPongAt > WS_STALE_MS) {
        try {
          this.socket?.close();
        } catch {
          /* ignore */
        }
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
    const delay = nextReconnectDelay(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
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

  private setStatus(status: MessagingGatewayStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ type: "status", status });
  }

  private emit(event: MessagingGatewayEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        console.warn("[MESSAGING-GW] listener failed:", error);
      }
    }
  }
}

let sharedSocket: MessagingGatewaySocket | null = null;

export function getMessagingGatewaySocket(): MessagingGatewaySocket {
  if (!sharedSocket) sharedSocket = new MessagingGatewaySocket();
  return sharedSocket;
}

/** Test-only: resets the shared socket singleton. */
export function __resetMessagingGatewaySocketForTests(): void {
  sharedSocket = null;
}

/**
 * Tracks per-chat typing TTLs (ephemeral, Redis TTL is authoritative).
 * Pure helper shared by hooks and unit tests.
 */
export function applyTypingEvent(
  current: Record<string, Record<string, number>>,
  chatId: string,
  userId: string,
  ttlMs: number,
  now = Date.now(),
): Record<string, Record<string, number>> {
  const chat = { ...(current[chatId] ?? {}) };
  if (ttlMs <= 0) {
    delete chat[userId];
  } else {
    chat[userId] = now + ttlMs;
  }
  const next = { ...current };
  if (Object.keys(chat).length === 0) delete next[chatId];
  else next[chatId] = chat;
  return next;
}

export function activeTypingUsers(
  chat: Record<string, number> | undefined,
  now = Date.now(),
): string[] {
  if (!chat) return [];
  return Object.entries(chat)
    .filter(([, expiresAt]) => expiresAt > now)
    .map(([userId]) => userId);
}

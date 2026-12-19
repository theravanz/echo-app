// =================================================================
// Edge Function: send-call-push
// Supabase Edge Runtime (Deno) — отправка высокоприоритетного
// DATA-пуша в Firebase Cloud Messaging (HTTP v1 API) для пробуждения
// Rust-бэкенда Tauri на Android из глубокого сна.
//
// ВАЖНО (защита №1): пуш СТРОГО data-only. Объект "notification"
// КАТЕГОРИЧЕСКИ запрещён — иначе ОС покажет стандартную шторку,
// и Rust не сможет сам решить, показывать ли экран входящего звонка.
// android.priority: "high" + ttl: "0s" дают мгновенную доставку.
// =================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req: Request) => {
  // ── CORS preflight ──
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    // Отправитель обязан быть авторизован (JWT в Authorization).
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Missing Authorization header" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const body = await req.json().catch(() => null);
    const {
      receiver_id,
      room_id,
      caller_id,
      caller_name,
      caller_avatar,
      caller_avatar_path,
      caller_avatar_nonce,
      caller_avatar_mime,
      caller_avatar_media,
    } = body ?? {};

    if (!receiver_id || !room_id || !caller_id) {
      return new Response(
        JSON.stringify({ error: "Missing required fields" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Аутентификация вызывающего (живой запрос к GoTrue).
    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) {
      return new Response(
        JSON.stringify({ error: "Invalid or expired session" }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Service-role клиент — читаем FCM-токен получателя (обход RLS).
    const adminClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    const { data: tokenRow, error: tokenErr } = await adminClient
      .from("device_tokens")
      .select("token")
      .eq("user_id", receiver_id)
      .maybeSingle();

    // Получатель не зарегистрировал устройство — звонить нечем, не ошибка.
    if (tokenErr || !tokenRow?.token) {
      if (tokenErr) console.error("[send-call-push] device_tokens query error:", tokenErr);
      return new Response(
        JSON.stringify({ ok: true, skipped: "no_device_token" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    const calleeToken = tokenRow.token;

    const projectId =
      Deno.env.get("FIREBASE_PROJECT_ID") ??
      Deno.env.get("VITE_FIREBASE_PROJECT_ID") ??
      Deno.env.get("NEXT_PUBLIC_FIREBASE_PROJECT_ID") ??
      "";
    const { getFcmAccessToken } = await import("../_shared/fcm.ts");
    let accessToken: string;
    try {
      accessToken = await getFcmAccessToken();
    } catch (e) {
      console.error("[send-call-push] FCM token source error:", e);
      return new Response(JSON.stringify({ error: "Server misconfiguration (FCM OAuth)" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!projectId) {
      console.error("[send-call-push] Missing FIREBASE_PROJECT_ID");
      return new Response(JSON.stringify({ error: "Server misconfiguration" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Firebase HTTP v1 API
    const endpoint =
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
        projectId,
      )}/messages:send`;

    // FCM data принимает только строки: объект v2-метаданных передаём JSON-строкой.
    const callerAvatarMedia =
      typeof caller_avatar_media === "string"
        ? caller_avatar_media
        : caller_avatar_media
          ? JSON.stringify(caller_avatar_media)
          : "";

    // Чистое DATA-сообщение. Без "notification"! (см. шапку файла.)
    const message = {
      message: {
        token: calleeToken,
        data: {
          type: "incoming_call",
          room_id,
          caller_id,
          caller_name: String(caller_name ?? ""),
          caller_avatar: String(caller_avatar ?? ""),
          caller_avatar_path: String(caller_avatar_path ?? ""),
          caller_avatar_nonce: String(caller_avatar_nonce ?? ""),
          caller_avatar_mime: String(caller_avatar_mime ?? ""),
          caller_avatar_media: callerAvatarMedia,
          // ts позволяет Rust отбросить устаревшие/дублированные пуши
          ts: String(Date.now()),
        },
        android: {
          // максимальный приоритет — мгновенное пробуждение из сна
          priority: "high",
          // без TTL-накопления: квитируется или отбрасывается сразу
          ttl: "0s",
        },
      },
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(message),
    });

    if (!res.ok) {
      const text = await res.text();
      console.error(
        "[send-call-push] FCM error:",
        res.status,
        text.slice(0, 500),
      );
      return new Response(
        JSON.stringify({ error: "FCM send failed", detail: text.slice(0, 500) }),
        {
          status: res.status,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const result = await res.json();
    return new Response(
      JSON.stringify({ ok: true, name: result?.name ?? null }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err) {
    console.error("[send-call-push] Unexpected error:", err);
    return new Response(JSON.stringify({ error: "Internal error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

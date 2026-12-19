import test, { before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { tauriState, resetTauriStub } from "./stubs/tauri-core.mjs";

const USER_A = "11111111-1111-4111-8111-111111111111";
const SESSION_KEY = "sb-demo-auth-token";

const storageMap = new Map();
const storage = {
  get length() {
    return storageMap.size;
  },
  key(i) {
    return Array.from(storageMap.keys())[i] ?? null;
  },
  getItem(k) {
    return storageMap.has(k) ? storageMap.get(k) : null;
  },
  setItem(k, v) {
    storageMap.set(String(k), String(v));
  },
  removeItem(k) {
    storageMap.delete(k);
  },
  clear() {
    storageMap.clear();
  },
};

// Фейковый браузер: auth-js берёт globalThis.localStorage, если window+document
// определены, поэтому тест проверяет настоящую связку storage ↔ refresh.
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalLocalStorage = globalThis.localStorage;
const originalFetch = globalThis.fetch;
const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalBroadcastChannel = globalThis.BroadcastChannel;
const realSetInterval = globalThis.setInterval;

const windowListeners = new Map();
globalThis.window = {
  __TAURI_INTERNALS__: {},
  location: { href: "http://localhost/app" },
  addEventListener(type, fn) {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    windowListeners.get(type)?.delete(fn);
  },
};
globalThis.document = { visibilityState: "visible" };
globalThis.localStorage = storage;
// Node-BroadcastChannel не нужен и может держать процесс; watchdog-интервал
// из getSupabase() для теста делаем unref, чтобы node --test завершался.
delete globalThis.BroadcastChannel;
globalThis.setInterval = (...args) => {
  const timer = realSetInterval(...args);
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
};

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://demo.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";

installTestStubs();
const db = await import("../lib/db.ts");

function setNavigatorOnline(online) {
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: online },
    configurable: true,
  });
}

function sessionRaw(userId, expiresAt, overrides = {}) {
  return JSON.stringify({
    access_token: `access-${userId}`,
    refresh_token: `refresh-${userId}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expiresAt,
    user: { id: userId, email: `${userId}@example.test`, user_metadata: {} },
    ...overrides,
  });
}

function seedExpiredSession(overrides = {}) {
  storage.setItem(SESSION_KEY, sessionRaw(USER_A, 1_000_000, overrides));
  storage.setItem("echo_active_user_id", USER_A);
}

function seedTauri() {
  tauriState.invokeHandler = async (cmd) => {
    if (cmd === "vault_status") return true;
    if (cmd === "save_session") return null;
    if (cmd === "save_auth_progress") return null;
    return null;
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call = { url, method: init?.method ?? "GET", body: init?.body };
    calls.push(call);
    return handler(call, input, init);
  };
  return calls;
}

before(() => {
  setNavigatorOnline(true);
  seedTauri();
  // Инициализируем singleton клиента один раз (как в приложении).
  db.getSupabase();
});

beforeEach(() => {
  storage.clear();
  resetTauriStub();
  seedTauri();
  setNavigatorOnline(true);
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  globalThis.setInterval = realSetInterval;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalLocalStorage === undefined) delete globalThis.localStorage;
  else globalThis.localStorage = originalLocalStorage;
  globalThis.fetch = originalFetch;
  if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
  }
  if (originalBroadcastChannel !== undefined) {
    globalThis.BroadcastChannel = originalBroadcastChannel;
  }
});

test("ensureSessionFresh: fresh token makes no network calls", async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  storage.setItem(SESSION_KEY, sessionRaw(USER_A, future));
  storage.setItem("echo_active_user_id", USER_A);
  const calls = stubFetch(() => {
    throw new Error("unexpected fetch");
  });

  await db.ensureSupabaseSessionFresh();

  assert.equal(calls.length, 0);
});

test("ensureSessionFresh: navigator.onLine=false skips probe and refresh", async () => {
  seedExpiredSession();
  setNavigatorOnline(false);
  const calls = stubFetch(() => {
    throw new Error("unexpected fetch");
  });

  await db.ensureSupabaseSessionFresh();

  assert.equal(calls.length, 0);
  assert.ok(db.readLocalSupabaseSession());
});

test("ensureSessionFresh: failed probe skips refresh request", async () => {
  seedExpiredSession();
  const calls = stubFetch(() => {
    throw new Error("network down");
  });

  await db.ensureSupabaseSessionFresh();

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/auth\/v1\/health$/);
});

test("ensureSessionFresh: expired token refreshes and updates local snapshot", async () => {
  seedExpiredSession();
  const calls = stubFetch((call) => {
    if (call.url.endsWith("/auth/v1/health")) return jsonResponse({});
    if (call.url.includes("/auth/v1/token?grant_type=refresh_token")) {
      const body = JSON.parse(call.body || "{}");
      // auth-js 2.108 refreshSession() на истёкшей сессии делает два refresh:
      // внутри __loadSession() и затем явный _callRefreshToken() с новым токеном.
      const rotated = body.refresh_token === "new-refresh";
      return jsonResponse({
        access_token: rotated ? "newer-access" : "new-access",
        refresh_token: rotated ? "newer-refresh" : "new-refresh",
        token_type: "bearer",
        expires_in: 3600,
        user: { id: USER_A, email: "a@example.test", user_metadata: {} },
      });
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });

  await db.ensureSupabaseSessionFresh();

  const tokenCalls = calls.filter((c) =>
    c.url.includes("/auth/v1/token?grant_type=refresh_token"),
  );
  assert.equal(calls.length, 3);
  assert.equal(tokenCalls.length, 2);
  const parsed = db.parseLocalSupabaseSession(storage.getItem(SESSION_KEY));
  assert.equal(parsed?.access_token, "newer-access");
  assert.equal(parsed?.refresh_token, "newer-refresh");
  const saveCalls = tauriState.calls.filter((c) => c.cmd === "save_session");
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].args.user_id, USER_A);
  assert.equal(saveCalls[0].args.access_token, "newer-access");
});

test("ensureSessionFresh: 400 on refresh keeps local session (auth-js removal undone)", async () => {
  seedExpiredSession();
  stubFetch((call) => {
    if (call.url.endsWith("/auth/v1/health")) return jsonResponse({});
    if (call.url.includes("/auth/v1/token?grant_type=refresh_token")) {
      return jsonResponse(
        {
          error: "invalid_grant",
          error_description: "Invalid Refresh Token",
          error_code: "refresh_token_not_found",
        },
        400,
      );
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });

  await db.ensureSupabaseSessionFresh();

  const raw = storage.getItem(SESSION_KEY);
  assert.ok(raw, "local session must be restored after failed refresh");
  const parsed = db.parseLocalSupabaseSession(raw);
  assert.equal(parsed?.user.id, USER_A);
  assert.equal(parsed?.refresh_token, `refresh-${USER_A}`);
  assert.equal(tauriState.calls.filter((c) => c.cmd === "save_session").length, 0);
});

test("createAuthTimeoutFetch aborts only auth token endpoint", async () => {
  const wrapped = db.createAuthTimeoutFetch(30);

  const nonAuthCalls = [];
  globalThis.fetch = async (input) => {
    nonAuthCalls.push(String(input));
    return new Response("ok", { status: 200 });
  };
  const okRes = await wrapped("https://demo.supabase.co/rest/v1/profiles", { method: "GET" });
  assert.equal(okRes.status, 200);
  assert.equal(nonAuthCalls.length, 1);

  globalThis.fetch = (input, init) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal.reason ?? new Error("aborted")),
        { once: true },
      );
    });

  await assert.rejects(
    () =>
      wrapped("https://demo.supabase.co/auth/v1/token?grant_type=refresh_token", {
        method: "POST",
      }),
    (err) => err?.name === "TimeoutError",
  );

  const controller = new AbortController();
  const reason = new Error("caller aborted");
  const pending = wrapped("https://demo.supabase.co/auth/v1/token?grant_type=refresh_token", {
    method: "POST",
    signal: controller.signal,
  });
  controller.abort(reason);
  await assert.rejects(() => pending, (err) => err === reason);
});

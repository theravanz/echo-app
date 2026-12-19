import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { tauriState, resetTauriStub } from "./stubs/tauri-core.mjs";

installTestStubs();

const {
  parseLocalSupabaseSession,
  readLocalSupabaseSession,
  resolveLocalIdentity,
  getActiveUserIdSync,
  persistSession,
  clearPersistedIdentity,
} = await import("../lib/db.ts");

const ACTIVE_KEY = "echo_active_user_id";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

function createStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

function sessionRaw(userId, expiresAt, overrides = {}) {
  return JSON.stringify({
    access_token: `access-${userId}`,
    refresh_token: `refresh-${userId}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expiresAt,
    user: { id: userId, email: `${userId}@example.test` },
    ...overrides,
  });
}

const originalWindow = globalThis.window;
const originalLocalStorage = globalThis.localStorage;

beforeEach(() => {
  globalThis.localStorage = createStorage();
  delete globalThis.window;
  resetTauriStub();
});

afterEach(() => {
  if (originalLocalStorage === undefined) {
    delete globalThis.localStorage;
  } else {
    globalThis.localStorage = originalLocalStorage;
  }
  if (originalWindow === undefined) {
    delete globalThis.window;
  } else {
    globalThis.window = originalWindow;
  }
  resetTauriStub();
});

function enableTauri(handler) {
  globalThis.window = { __TAURI_INTERNALS__: {} };
  tauriState.invokeHandler = handler;
}

test("parseLocalSupabaseSession validates structure and accepts expired token", () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const parsed = parseLocalSupabaseSession(sessionRaw(USER_A, past));
  assert.ok(parsed);
  assert.equal(parsed.user.id, USER_A);
  assert.equal(parsed.access_token, `access-${USER_A}`);
  assert.equal(parsed.expires_at, past);

  assert.equal(parseLocalSupabaseSession(null), null);
  assert.equal(parseLocalSupabaseSession(""), null);
  assert.equal(parseLocalSupabaseSession("not-json"), null);
  assert.equal(parseLocalSupabaseSession("[]"), null);
  assert.equal(
    parseLocalSupabaseSession(sessionRaw(USER_A, past, { access_token: "" })),
    null,
  );
  assert.equal(
    parseLocalSupabaseSession(sessionRaw(USER_A, past, { user: {} })),
    null,
  );
  assert.equal(
    parseLocalSupabaseSession(sessionRaw(USER_A, past, { expires_at: undefined })),
    null,
  );
  assert.equal(
    parseLocalSupabaseSession(sessionRaw(USER_A, past, { expires_at: "soon" })),
    null,
  );
});

test("readLocalSupabaseSession supports chunked storage values", () => {
  const raw = sessionRaw(USER_A, 2_000_000_000);
  const mid = Math.floor(raw.length / 2);
  localStorage.setItem("sb-demo-auth-token.0", raw.slice(0, mid));
  localStorage.setItem("sb-demo-auth-token.1", raw.slice(mid));

  const session = readLocalSupabaseSession();
  assert.ok(session);
  assert.equal(session.userId, USER_A);
  assert.equal(session.expiresAt, 2_000_000_000);
});

test("resolveLocalIdentity: active user wins over other sb-* keys", async () => {
  localStorage.setItem("sb-demo-auth-token", sessionRaw(USER_A, 2_000_000_000));
  localStorage.setItem("sb-other-auth-token", sessionRaw(USER_B, 1_900_000_000));
  localStorage.setItem(ACTIVE_KEY, USER_B);

  const identity = await resolveLocalIdentity();
  assert.equal(identity.userId, USER_B);
  assert.equal(identity.source, "active");
  assert.equal(identity.session?.userId, USER_B);
  assert.equal(identity.needsReauth, false);
});

test("resolveLocalIdentity: active user without session reports needsReauth", async () => {
  localStorage.setItem(ACTIVE_KEY, USER_A);

  const identity = await resolveLocalIdentity();
  assert.equal(identity.userId, USER_A);
  assert.equal(identity.source, "active");
  assert.equal(identity.session, null);
  assert.equal(identity.needsReauth, true);
});

test("resolveLocalIdentity: single localStorage session works even if token expired", async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  localStorage.setItem("sb-demo-auth-token", sessionRaw(USER_A, past));

  const identity = await resolveLocalIdentity();
  assert.equal(identity.userId, USER_A);
  assert.equal(identity.source, "supabase-storage");
  assert.equal(identity.session?.expiresAt, past);
  assert.equal(identity.needsReauth, false);
});

test("resolveLocalIdentity: no local data outside Tauri is none", async () => {
  const identity = await resolveLocalIdentity();
  assert.equal(identity.userId, null);
  assert.equal(identity.source, "none");
});

test("resolveLocalIdentity: SQLCipher-only identity is resolved without localStorage", async () => {
  enableTauri(async (cmd) => {
    if (cmd === "vault_status") return true;
    if (cmd === "get_auth_progress") return null;
    if (cmd === "get_latest_session") {
      return {
        id: "s1",
        user_id: USER_A,
        access_token: "a",
        refresh_token: "r",
        expires_at: 100,
      };
    }
    throw new Error(`unexpected ${cmd}`);
  });

  const identity = await resolveLocalIdentity({ sqlcipherTimeoutMs: 500 });
  assert.equal(identity.userId, USER_A);
  assert.equal(identity.source, "sqlcipher");
  assert.equal(identity.session, null);
  assert.equal(identity.needsReauth, true);
});

test("resolveLocalIdentity: SQLCipher timeout is error, not none", async () => {
  enableTauri(() => new Promise(() => {}));

  const identity = await resolveLocalIdentity({ sqlcipherTimeoutMs: 40 });
  assert.equal(identity.userId, null);
  assert.equal(identity.source, "error");
  assert.match(identity.error ?? "", /timeout/);
});

test("resolveLocalIdentity: multiple sb keys without active id follow SQLCipher latest session", async () => {
  localStorage.setItem("sb-demo-auth-token", sessionRaw(USER_A, 1_900_000_000));
  localStorage.setItem("sb-other-auth-token", sessionRaw(USER_B, 2_000_000_000));
  enableTauri(async (cmd) => {
    if (cmd === "vault_status") return true;
    if (cmd === "get_auth_progress") return null;
    if (cmd === "get_latest_session") {
      return { id: "s2", user_id: USER_A, access_token: "a", refresh_token: "r" };
    }
    throw new Error(`unexpected ${cmd}`);
  });

  const identity = await resolveLocalIdentity({ sqlcipherTimeoutMs: 500 });
  assert.equal(identity.userId, USER_A);
  assert.equal(identity.source, "sqlcipher");
  assert.equal(identity.session?.userId, USER_A);
  assert.equal(identity.needsReauth, false);
});

test("persistSession writes activeUserId to localStorage and secure_store", async () => {
  const calls = [];
  enableTauri(async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "vault_status") return true;
    if (cmd === "save_session") return null;
    if (cmd === "save_auth_progress") return null;
    throw new Error(`unexpected ${cmd}`);
  });

  await persistSession({
    access_token: "a",
    refresh_token: "r",
    expires_at: 2_000_000_000,
    user: { id: USER_A },
  });

  assert.equal(getActiveUserIdSync(), USER_A);
  assert.ok(
    calls.some(
      (c) =>
        c.cmd === "save_auth_progress" &&
        c.args.key === "active_user_id" &&
        c.args.value === USER_A,
    ),
  );
});

test("clearPersistedIdentity clears activeUserId and SQLCipher sessions", async () => {
  localStorage.setItem(ACTIVE_KEY, USER_A);
  const deleted = [];
  let sessionRow = { id: "s1", user_id: USER_A };
  enableTauri(async (cmd, args) => {
    if (cmd === "delete_auth_progress") return null;
    if (cmd === "get_latest_session") return sessionRow;
    if (cmd === "get_all_sessions") return [sessionRow];
    if (cmd === "delete_session") {
      deleted.push(args.id);
      sessionRow = null;
      return null;
    }
    throw new Error(`unexpected ${cmd}`);
  });

  await clearPersistedIdentity();

  assert.equal(getActiveUserIdSync(), null);
  assert.deepEqual(deleted, ["s1"]);
});

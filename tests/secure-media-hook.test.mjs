import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { tauriState, resetTauriStub } from "./stubs/tauri-core.mjs";
import { supabaseState, resetSupabaseStub } from "./stubs/supabase.mjs";
import {
  chatCacheStore,
  resetChatCacheStub,
} from "./stubs/chat-cache.mjs";
import {
  __render,
  __unmount,
  __wait,
} from "./stubs/react.mjs";

installTestStubs({ fakeReact: true });

const {
  bindMediaCacheAccount,
  invalidateAvatarMediaCache,
  useAvatarMediaV2,
} = await import("../hooks/echo/use-secure-media.ts");
const { bytesToBase64, sha256Hex } = await import("../lib/media.ts");

const TARGET = "abababab-abab-4bab-8bab-abababababab";
const PLAIN = new TextEncoder().encode("hook-avatar-plaintext");
const PLAIN_B64 = bytesToBase64(PLAIN);
const CIPHER = Uint8Array.from([1, 2, 3, 4]);

let signedCounter = 0;
let releaseMap = new Map();
let decryptCalls = 0;
let fetchCalls = 0;
let windowListeners = new Map();

function makeMeta(overrides = {}) {
  return {
    scope: "profile",
    targetId: TARGET,
    mediaId: "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1",
    keyId: "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1",
    version: 1,
    path: "owner/avatar-v1.enc",
    bucket: "avatars",
    nonce: "bm9uY2Ux",
    mime: "image/webp",
    algorithm: "AES-256-GCM",
    format: 2,
    ...overrides,
  };
}

function makeRelease(meta) {
  return {
    key_id: meta.keyId,
    media_id: meta.mediaId,
    scope: meta.scope,
    target_id: meta.targetId,
    version: meta.version,
    bucket: meta.bucket || "avatars",
    path: meta.path,
    nonce: meta.nonce,
    mime: meta.mime,
    algorithm: meta.algorithm || "AES-256-GCM",
    sealed_eph_pub: "c2VhbGVkLWVwaA==",
    sealed_nonce: "c2VhbGVkLW5vbmNl",
    sealed_ciphertext: "c2VhbGVkLWN0",
  };
}

function registerMeta(meta) {
  releaseMap.set(meta.keyId, makeRelease(meta));
  return meta;
}

function registerWindowStub() {
  windowListeners = new Map();
  globalThis.window = {
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      windowListeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
    dispatchEvent() {
      return true;
    },
  };
}

function fireWindowEvent(type) {
  for (const fn of Array.from(windowListeners.get(type) ?? [])) {
    fn({ type });
  }
}

async function setupEnv() {
  __unmount();
  resetTauriStub();
  resetSupabaseStub();
  resetChatCacheStub();
  registerWindowStub();
  releaseMap = new Map();
  decryptCalls = 0;
  fetchCalls = 0;
  signedCounter = 0;

  globalThis.fetch = async (_url, _opts) => {
    fetchCalls++;
    return new Response(CIPHER, { status: 200 });
  };

  tauriState.invokeHandler = async (cmd, args) => {
    if (cmd === "delete_auth_progress_prefix") {
      for (const key of Array.from(chatCacheStore.keys())) {
        if (key.startsWith(args.prefix)) chatCacheStore.delete(key);
      }
      return 1;
    }
    if (cmd === "media_key_request_create") {
      return { request_id: "req-hook", public_key: "Y2xpZW50LXB1Yg==" };
    }
    if (cmd === "media_key_request_cancel") return null;
    if (cmd === "media_decrypt_v2") {
      decryptCalls++;
      return {
        plaintext_b64: PLAIN_B64,
        mime: "image/webp",
        sha256: await sha256Hex(PLAIN),
      };
    }
    throw new Error(`unexpected tauri cmd ${cmd}`);
  };

  supabaseState.functionInvokeHandler = async (_name, opts) => {
    const body = opts.body;
    const meta = releaseMap.get(body.key_id);
    if (!meta) {
      return { data: null, error: { status: 403, message: "denied" } };
    }
    return { data: meta, error: null };
  };

  supabaseState.storageFromHandler = (bucket) => ({
    createSignedUrls: async (paths) => ({
      data: paths.map((p) => ({
        path: p,
        signedUrl: `https://signed.test/${bucket}/${p}?token=${++signedCounter}`,
      })),
      error: null,
    }),
  });

  await bindMediaCacheAccount(null);
  await bindMediaCacheAccount("account-hook");
}

test("useAvatarMediaV2 clears revoked blob URL on minVersion invalidation and loads new meta", async () => {
  await setupEnv();
  let meta = registerMeta(makeMeta());

  const view = () => useAvatarMediaV2(meta, true);
  __render(view, { fresh: true });
  const ready = await __wait((r) => r?.status === "ready" && r.url);
  const oldUrl = ready.url;
  assert.equal(decryptCalls, 1);

  const revoked = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  try {
    await invalidateAvatarMediaCache("profile", TARGET, 2);
    // Старая версия (< minVersion) не должна оставаться в UI и не должна
    // автоматически перегружаться до прихода новых метаданных.
    const cleared = await __wait((r) => r?.status === "loading" && r.url === null);
    assert.equal(cleared.url, null);
    await new Promise((r) => setTimeout(r, 80));
    const still = __render(view);
    assert.equal(still.status, "loading");
    assert.equal(still.url, null);
    assert.equal(decryptCalls, 1);
    assert.ok(revoked.includes(oldUrl));

    const metaV2 = registerMeta(
      makeMeta({
        mediaId: "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2",
        keyId: "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2",
        version: 2,
        path: "owner/avatar-v2.enc",
        nonce: "bm9uY2Uy",
      }),
    );
    meta = metaV2;
    __render(view);
    const readyV2 = await __wait((r) => r?.status === "ready" && r.url);
    assert.notEqual(readyV2.url, oldUrl);
    assert.equal(decryptCalls, 2);
  } finally {
    URL.revokeObjectURL = origRevoke;
  }
});

test("useAvatarMediaV2 full-target invalidation resets state and reloads fresh blob", async () => {
  await setupEnv();
  const meta = registerMeta(makeMeta());
  const view = () => useAvatarMediaV2(meta, true);
  __render(view, { fresh: true });
  const ready = await __wait((r) => r?.status === "ready" && r.url);
  const oldUrl = ready.url;

  const revoked = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  try {
    await invalidateAvatarMediaCache("profile", TARGET);
    const reloaded = await __wait(
      (r) => r?.status === "ready" && r.url && r.url !== oldUrl,
    );
    assert.ok(reloaded.url);
    assert.ok(revoked.includes(oldUrl));
    assert.equal(decryptCalls, 2);
  } finally {
    URL.revokeObjectURL = origRevoke;
  }
});

test("account switch (clearAllL0) resets hook state and reloads under new account", async () => {
  await setupEnv();
  const meta = registerMeta(makeMeta());
  const view = () => useAvatarMediaV2(meta, true);
  __render(view, { fresh: true });
  const ready = await __wait((r) => r?.status === "ready" && r.url);
  const oldUrl = ready.url;

  const revoked = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  try {
    await bindMediaCacheAccount("account-2");
    const reloaded = await __wait(
      (r) => r?.status === "ready" && r.url && r.url !== oldUrl,
    );
    assert.ok(reloaded.url);
    assert.ok(revoked.includes(oldUrl));
    assert.equal(decryptCalls, 2);
    const key = `echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`;
    const rec = JSON.parse(chatCacheStore.get(key).value);
    assert.equal(rec.accountId, "account-2");
  } finally {
    URL.revokeObjectURL = origRevoke;
  }
});

test("offline hook retries once on online event", async () => {
  await setupEnv();
  const meta = registerMeta(makeMeta());
  const view = () => useAvatarMediaV2(meta, true);

  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: false },
    configurable: true,
  });
  try {
    __render(view, { fresh: true });
    await __wait((r) => r?.status === "offline");
    assert.equal(fetchCalls, 0);
    assert.equal(decryptCalls, 0);
    assert.ok((windowListeners.get("online") ?? []).length >= 1);

    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true },
      configurable: true,
    });
    fireWindowEvent("online");
    const ready = await __wait((r) => r?.status === "ready" && r.url);
    assert.ok(ready.url);
    assert.equal(fetchCalls, 1);
    assert.equal(decryptCalls, 1);
  } finally {
    if (prevNavigator) {
      Object.defineProperty(globalThis, "navigator", prevNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
});

test("stale in-flight load does not apply after version invalidation", async () => {
  await setupEnv();
  const meta = registerMeta(makeMeta());
  const view = () => useAvatarMediaV2(meta, true);
  __render(view, { fresh: true });
  // Загрузка стартовала (batch signed URL ждёт таймер), сразу инвалидируем версию.
  await invalidateAvatarMediaCache("profile", TARGET, 2);
  await new Promise((r) => setTimeout(r, 120));
  const current = __render(view);
  assert.equal(current.status, "loading");
  assert.equal(current.url, null);
  assert.equal(decryptCalls, 0);
});

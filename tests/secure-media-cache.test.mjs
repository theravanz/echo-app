import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { tauriState, resetTauriStub } from "./stubs/tauri-core.mjs";
import { supabaseState, resetSupabaseStub } from "./stubs/supabase.mjs";
import {
  chatCacheStore,
  chatCacheOps,
  resetChatCacheStub,
} from "./stubs/chat-cache.mjs";

installTestStubs();

const {
  bindMediaCacheAccount,
  invalidateAvatarMediaCache,
  loadAvatarMediaV2,
  peekAvatarMediaUrl,
} = await import("../hooks/echo/use-secure-media.ts");
const { bytesToBase64, sha256Hex } = await import("../lib/media.ts");

const TARGET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAIN = new TextEncoder().encode("decrypted-avatar-bytes-v2");
const PLAIN_B64 = bytesToBase64(PLAIN);
const CIPHER = Uint8Array.from([10, 20, 30, 40, 50]);

const nativeFetch = globalThis.fetch?.bind(globalThis);

let signedCounter = 0;
let releaseMap = new Map();
let decryptHandler = null;
let decryptCalls = [];
let fetchHandler = null;
let fetchCalls = [];

function makeMeta(overrides = {}) {
  return {
    scope: "profile",
    targetId: TARGET,
    mediaId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    keyId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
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

function releaseFor(meta) {
  const id = meta.keyId;
  const reg = releaseMap.get(id);
  if (reg) return reg;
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

async function setupEnv() {
  resetTauriStub();
  resetSupabaseStub();
  resetChatCacheStub();
  releaseMap = new Map();
  decryptCalls = [];
  fetchCalls = [];
  signedCounter = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith("blob:") && nativeFetch) {
      return nativeFetch(url, opts);
    }
    fetchCalls.push({ url, opts });
    if (fetchHandler) return fetchHandler(url, opts);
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
      return { request_id: "req-1", public_key: "Y2xpZW50LXB1Yg==" };
    }
    if (cmd === "media_key_request_cancel") return null;
    if (cmd === "media_decrypt_v2") {
      decryptCalls.push(args);
      if (decryptHandler) return decryptHandler(args);
      return {
        plaintext_b64: PLAIN_B64,
        mime: "image/webp",
        sha256: await sha256Hex(PLAIN),
      };
    }
    throw new Error(`unexpected tauri cmd ${cmd}`);
  };
  supabaseState.functionInvokeHandler = async (name, opts) => {
    assert.equal(name, "release-media-key");
    const body = opts.body;
    const meta = {
      scope: body.scope,
      targetId: body.target_id,
      keyId: body.key_id,
      mediaId: releaseMap.get(body.key_id)?.media_id ?? "",
      version: releaseMap.get(body.key_id)?.version ?? 0,
      path: releaseMap.get(body.key_id)?.path ?? "",
      nonce: releaseMap.get(body.key_id)?.nonce ?? "",
      mime: releaseMap.get(body.key_id)?.mime ?? "",
      algorithm: releaseMap.get(body.key_id)?.algorithm ?? "AES-256-GCM",
      bucket: "avatars",
    };
    return { data: releaseFor(meta), error: null };
  };
  supabaseState.storageFromHandler = (bucket) => ({
    createSignedUrls: async (paths, ttl) => {
      assert.equal(ttl, 60 * 60);
      return {
        data: paths.map((p) => ({
          path: p,
          signedUrl: `https://signed.test/${bucket}/${p}?token=${++signedCounter}`,
        })),
        error: null,
      };
    },
  });

  await bindMediaCacheAccount(null);
  await bindMediaCacheAccount("account-1");
}

function registerMeta(meta) {
  releaseMap.set(meta.keyId, releaseFor(meta));
  return meta;
}

function seedPersisted(meta, overrides = {}) {
  const hash = overrides.sha256 ?? undefined;
  const record = {
    v: 3,
    scope: meta.scope,
    ownerId: meta.targetId,
    version: meta.version,
    path: meta.path,
    nonce: meta.nonce,
    mime: meta.mime,
    algorithm: meta.algorithm,
    data: PLAIN_B64,
    size: PLAIN.length,
    accountId: "account-1",
    updatedAt: Date.now(),
    ...overrides,
  };
  chatCacheStore.set(`echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`, {
    value: JSON.stringify(record),
    size: 100,
    updated_at: Date.now(),
  });
  return { record, hash };
}

test("loadAvatarMediaV2 downloads/decrypts/persists v3 and serves memory hit without network", async () => {
  await setupEnv();
  const meta = registerMeta(makeMeta());

  const first = await loadAvatarMediaV2(meta);
  assert.equal(first.status, "ready");
  assert.ok(first.url);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].opts.cache, "no-store");
  assert.equal(decryptCalls.length, 1);
  assert.equal(decryptCalls[0].scope, "profile");
  assert.equal(decryptCalls[0].targetId, TARGET);
  assert.equal(decryptCalls[0].mediaId, meta.mediaId);
  assert.equal(decryptCalls[0].keyId, meta.keyId);
  assert.equal(decryptCalls[0].version, 1);
  assert.equal(decryptCalls[0].path, meta.path);
  assert.equal(decryptCalls[0].nonce, meta.nonce);
  assert.equal(decryptCalls[0].fileB64, bytesToBase64(CIPHER));

  const persistKey = `echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`;
  assert.ok(chatCacheStore.has(persistKey));
  const rec = JSON.parse(chatCacheStore.get(persistKey).value);
  assert.equal(rec.v, 3);
  assert.equal(rec.scope, "profile");
  assert.equal(rec.ownerId, TARGET);
  assert.equal(rec.version, 1);
  assert.equal(rec.path, meta.path);
  assert.equal(rec.nonce, meta.nonce);
  assert.equal(rec.mime, "image/webp");
  assert.equal(rec.algorithm, "AES-256-GCM");
  assert.equal(rec.sha256, await sha256Hex(PLAIN));
  assert.equal(rec.accountId, "account-1");
  assert.equal(typeof rec.data, "string");

  // Кэш читается по mediaId/keyId.
  assert.equal(peekAvatarMediaUrl(meta), first.url);
  const second = await loadAvatarMediaV2(meta);
  assert.equal(second.url, first.url);
  assert.equal(fetchCalls.length, 1);
  assert.equal(decryptCalls.length, 1);
  assert.equal(supabaseState.functionCalls.length, 1);
});

test("v3 persisted record is loaded by mediaId/keyId before network and hash is verified", async () => {
  await setupEnv();
  const meta = makeMeta({
    mediaId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    keyId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    version: 2,
    path: "owner/avatar-v2.enc",
  });
  const hash = await sha256Hex(PLAIN);
  seedPersisted(meta, { sha256: hash });

  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "ready");
  assert.ok(res.url);
  assert.equal(fetchCalls.length, 0);
  assert.equal(decryptCalls.length, 0);
  const bytes = new Uint8Array(await (await fetchBlob(res.url)).arrayBuffer());
  assert.deepEqual(Array.from(bytes), Array.from(PLAIN));
});

async function fetchBlob(url) {
  // В Node blob: URL читается через fetch.
  return globalThis.fetch(url);
}

test("v3 hash mismatch removes persisted record and reloads via network", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "11111111-2222-4333-8444-555555555555",
      keyId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 3,
      path: "owner/avatar-v3.enc",
    }),
  );
  seedPersisted(meta, { sha256: "0".repeat(64) });
  const key = `echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`;
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "ready");
  assert.ok(chatCacheOps.deleted.includes(key));
  assert.equal(fetchCalls.length, 1);
  assert.equal(decryptCalls.length, 1);
  // После сетевой загрузки запись перезаписана валидной.
  const rec = JSON.parse(chatCacheStore.get(key).value);
  assert.equal(rec.sha256, await sha256Hex(PLAIN));
});

test("v3 version/path mismatch removes persisted record and old prefix is never read", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "12121212-2222-4333-8444-555555555555",
      keyId: "67676767-7777-4888-8999-aaaaaaaaaaaa",
      version: 4,
      path: "owner/avatar-v4.enc",
    }),
  );
  const key = `echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`;
  seedPersisted(meta, { version: 3 });
  // Старый ключ v1 с тем же путём не должен использоваться.
  chatCacheStore.set(`echo_media_blob_v1:${meta.path}`, {
    value: "legacy-v1-record",
    size: 17,
    updated_at: Date.now(),
  });
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "ready");
  assert.ok(chatCacheOps.deleted.includes(key));
  assert.equal(fetchCalls.length, 1);
  assert.equal(decryptCalls.length, 1);
});

test("invalidateAvatarMediaCache(scope,target,minVersion) removes old versions only and revokes blob URLs", async () => {
  await setupEnv();
  const metaV1 = registerMeta(
    makeMeta({
      mediaId: "21111111-2222-4333-8444-555555555555",
      keyId: "26666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 1,
      path: "owner/avatar-v1.enc",
    }),
  );
  const metaV2 = registerMeta(
    makeMeta({
      mediaId: "22111111-2222-4333-8444-555555555555",
      keyId: "27666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 2,
      path: "owner/avatar-v2.enc",
    }),
  );
  const r1 = await loadAvatarMediaV2(metaV1);
  const r2 = await loadAvatarMediaV2(metaV2);
  assert.equal(r1.status, "ready");
  assert.equal(r2.status, "ready");

  const revoked = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  try {
    await invalidateAvatarMediaCache("profile", TARGET, 2);
  } finally {
    URL.revokeObjectURL = origRevoke;
  }

  assert.equal(peekAvatarMediaUrl(metaV1), null);
  assert.equal(peekAvatarMediaUrl(metaV2), r2.url);
  assert.ok(revoked.includes(r1.url));
  assert.equal(revoked.includes(r2.url), false);
  assert.equal(chatCacheStore.has(`echo_media_blob_v3:${metaV1.mediaId}/${metaV1.keyId}`), false);
  assert.equal(chatCacheStore.has(`echo_media_blob_v3:${metaV2.mediaId}/${metaV2.keyId}`), true);

  // Инвалидация без minVersion удаляет все версии цели.
  const revokedAll = [];
  const origRevoke2 = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revokedAll.push(url);
  };
  try {
    await invalidateAvatarMediaCache("profile", TARGET);
  } finally {
    URL.revokeObjectURL = origRevoke2;
  }
  assert.equal(peekAvatarMediaUrl(metaV2), null);
  assert.ok(revokedAll.includes(r2.url));
  assert.equal(chatCacheStore.has(`echo_media_blob_v3:${metaV2.mediaId}/${metaV2.keyId}`), false);
});

test("account switch clears L0 and v3 SQLCipher prefix", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "31111111-2222-4333-8444-555555555555",
      keyId: "36666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 5,
      path: "owner/avatar-v5.enc",
    }),
  );
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "ready");
  const key = `echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`;
  assert.ok(chatCacheStore.has(key));

  await bindMediaCacheAccount("account-2");
  assert.equal(peekAvatarMediaUrl(meta), null);
  assert.equal(chatCacheStore.has(key), false);
  const prefixCall = tauriState.calls.find(
    (c) => c.cmd === "delete_auth_progress_prefix",
  );
  assert.equal(prefixCall?.args.prefix, "echo_media_blob_v3:");
});

test("offline with no cache returns offline and performs no network/decrypt", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "41111111-2222-4333-8444-555555555555",
      keyId: "46666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 6,
      path: "owner/avatar-v6.enc",
    }),
  );
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: false },
    configurable: true,
  });
  try {
    const res = await loadAvatarMediaV2(meta);
    assert.equal(res.status, "offline");
    assert.equal(res.url, null);
  } finally {
    if (prevNavigator) {
      Object.defineProperty(globalThis, "navigator", prevNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
  assert.equal(fetchCalls.length, 0);
  assert.equal(decryptCalls.length, 0);
  assert.equal(supabaseState.functionCalls.length, 0);
});

test("corrupted ciphertext retries exactly once and returns status corrupted on repeat failure", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "51111111-2222-4333-8444-555555555555",
      keyId: "56666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 7,
      path: "owner/avatar-v7.enc",
    }),
  );
  decryptHandler = async () => {
    throw new Error("corrupted ciphertext");
  };
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "corrupted");
  assert.equal(res.url, null);
  assert.equal(decryptCalls.length, 2);
  assert.equal(fetchCalls.length, 2);
  assert.equal(chatCacheStore.has(`echo_media_blob_v3:${meta.mediaId}/${meta.keyId}`), false);
});

test("corrupted first attempt recovers on single retry", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "52111111-2222-4333-8444-555555555555",
      keyId: "57666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 8,
      path: "owner/avatar-v8.enc",
    }),
  );
  let attempts = 0;
  decryptHandler = async () => {
    attempts++;
    if (attempts === 1) throw new Error("corrupted ciphertext");
    return {
      plaintext_b64: PLAIN_B64,
      mime: "image/webp",
      sha256: await sha256Hex(PLAIN),
    };
  };
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "ready");
  assert.ok(res.url);
  assert.equal(decryptCalls.length, 2);
  assert.equal(fetchCalls.length, 2);
});

test("expired signed URL is retried once with a fresh signed URL", async () => {
  await setupEnv();
  const meta = registerMeta(
    makeMeta({
      mediaId: "61111111-2222-4333-8444-555555555555",
      keyId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
      version: 9,
      path: "owner/avatar-v9.enc",
    }),
  );
  let fetchAttempts = 0;
  fetchHandler = async () => {
    fetchAttempts++;
    if (fetchAttempts === 1) return new Response(null, { status: 400 });
    return new Response(CIPHER, { status: 200 });
  };
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "ready");
  assert.ok(res.url);
  assert.equal(fetchAttempts, 2);
  assert.equal(fetchCalls.length, 2);
  assert.notEqual(fetchCalls[0].url, fetchCalls[1].url);
  assert.equal(fetchCalls[0].opts.cache, "no-store");
  assert.equal(fetchCalls[1].opts.cache, "no-store");
});

test("403 on key release returns denied without retry loop", async () => {
  await setupEnv();
  const meta = makeMeta({
    scope: "group",
    targetId: "99999999-9999-4999-8999-999999999999",
    mediaId: "71111111-2222-4333-8444-555555555555",
    keyId: "76666666-7777-4888-8999-aaaaaaaaaaaa",
    version: 3,
    path: "owner/g_group/avatar-v3.enc",
  });
  supabaseState.functionInvokeHandler = async () => ({
    data: null,
    error: { status: 403, message: "not a group member" },
  });
  const res = await loadAvatarMediaV2(meta);
  assert.equal(res.status, "denied");
  assert.equal(res.url, null);
  assert.equal(supabaseState.functionCalls.length, 1);
  assert.equal(decryptCalls.length, 0);
});

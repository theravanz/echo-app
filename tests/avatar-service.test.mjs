import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { tauriState, resetTauriStub } from "./stubs/tauri-core.mjs";
import {
  supabaseState,
  resetSupabaseStub,
} from "./stubs/supabase.mjs";
import {
  hookStubState,
  resetHookStub,
} from "./stubs/use-secure-media.mjs";

installTestStubs();

const {
  normalizeAvatarMediaMeta,
  avatarMetaFromProfileRow,
  avatarMetaFromGroupRow,
  uploadAvatarV2,
  uploadAvatarCiphertextImmutable,
  avatarErrorMessage,
  recoverLegacyAvatarBlob,
} = await import("../lib/avatar-service.ts");

const { bytesToBase64 } = await import("../lib/media.ts");

const ID_P = "11111111-1111-4111-8111-111111111111";
const ID_G = "22222222-2222-4222-8222-222222222222";
const MEDIA = "33333333-3333-4333-8333-333333333333";
const KEY = "44444444-4444-4444-8444-444444444444";

function v2Meta(overrides = {}) {
  return {
    scope: "profile",
    target_id: ID_P,
    format: 2,
    version: 5,
    media_id: MEDIA,
    key_id: KEY,
    path: "owner/avatar-v5.enc",
    nonce: "bm9uY2U=",
    mime: "image/webp",
    bucket: "avatars",
    algorithm: "AES-256-GCM",
    ...overrides,
  };
}

function resetAll() {
  resetTauriStub();
  resetSupabaseStub();
  resetHookStub();
}

function withFetch(impl, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = impl;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = prev;
    });
}

test("normalizeAvatarMediaMeta validates v2 and rejects legacy/incomplete data", () => {
  const meta = normalizeAvatarMediaMeta(v2Meta());
  assert.deepEqual(meta, {
    scope: "profile",
    targetId: ID_P,
    mediaId: MEDIA,
    keyId: KEY,
    version: 5,
    path: "owner/avatar-v5.enc",
    bucket: "avatars",
    nonce: "bm9uY2U=",
    mime: "image/webp",
    algorithm: "AES-256-GCM",
    format: 2,
  });

  const camel = normalizeAvatarMediaMeta({
    scope: "group",
    targetId: ID_G,
    format: 2,
    version: "7",
    mediaId: MEDIA,
    keyId: KEY,
    path: "owner/g_1/avatar-v7.enc",
    nonce: "n",
    mime: "image/png",
  });
  assert.equal(camel?.targetId, ID_G);
  assert.equal(camel?.version, 7);
  assert.equal(camel?.bucket, "avatars");
  assert.equal(camel?.algorithm, "AES-256-GCM");

  assert.equal(normalizeAvatarMediaMeta(v2Meta({ format: 1 })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ version: 0 })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ media_id: "" })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ key_id: "" })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ path: "" })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ nonce: "" })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ mime: "" })), null);
  assert.equal(normalizeAvatarMediaMeta(v2Meta({ scope: "channel" })), null);
  assert.equal(normalizeAvatarMediaMeta({ scope: "profile" }), null);
  assert.equal(normalizeAvatarMediaMeta(null), null);
});

test("avatarMetaFromProfileRow / avatarMetaFromGroupRow distinguish v1 and v2", () => {
  assert.equal(
    avatarMetaFromProfileRow({
      id: ID_P,
      avatar_format: 1,
      avatar_version: 3,
      avatar_media_id: MEDIA,
      avatar_key_id: KEY,
      avatar_storage_path: "p/old.enc",
      avatar_nonce: "n",
      avatar_mime: "image/webp",
    }),
    null,
  );
  const profileMeta = avatarMetaFromProfileRow({
    id: ID_P,
    avatar_format: 2,
    avatar_version: 3,
    avatar_media_id: MEDIA,
    avatar_key_id: KEY,
    avatar_storage_path: "p/v3.enc",
    avatar_nonce: "abc",
    avatar_mime: "image/webp",
  });
  assert.equal(profileMeta?.scope, "profile");
  assert.equal(profileMeta?.targetId, ID_P);
  assert.equal(profileMeta?.version, 3);
  assert.equal(avatarMetaFromProfileRow({ id: null }), null);

  const groupMeta = avatarMetaFromGroupRow(
    {
      id: ID_G,
      avatar_format: 2,
      avatar_version: 9,
      avatar_media_id: MEDIA,
      avatar_key_id: KEY,
    },
    {
      avatar_url: "owner/g_group/avatar-v9.enc",
      avatar_nonce: "abc",
      avatar_mime: "image/png",
    },
  );
  assert.deepEqual(groupMeta, {
    scope: "group",
    targetId: ID_G,
    mediaId: MEDIA,
    keyId: KEY,
    version: 9,
    path: "owner/g_group/avatar-v9.enc",
    bucket: "avatars",
    nonce: "abc",
    mime: "image/png",
    algorithm: "AES-256-GCM",
    format: 2,
  });
  assert.equal(
    avatarMetaFromGroupRow(
      { id: ID_G, avatar_format: 1 },
      { avatar_url: "old", avatar_nonce: "n" },
    ),
    null,
  );
  assert.equal(
    avatarMetaFromGroupRow(
      { id: ID_G, avatar_format: 2, avatar_version: 1, avatar_media_id: MEDIA, avatar_key_id: KEY },
      { avatar_url: "path", avatar_nonce: "" },
    ),
    null,
  );
});

test("avatarErrorMessage maps explicit cutover and permission errors", () => {
  assert.equal(
    avatarErrorMessage(new Error("Требуется обновление приложения (Shield Media v2)")),
    "Требуется обновление приложения",
  );
  assert.match(avatarErrorMessage(new Error("only group owner or admin can change")), /владелец или админ/);
  assert.match(avatarErrorMessage(new Error("only profile owner can change")), /владелец/);
  assert.match(avatarErrorMessage(new Error("not authenticated")), /войти/);
  assert.match(avatarErrorMessage(new Error("stale avatar draft")), /устарела/);
  assert.match(avatarErrorMessage(new Error("no active media wrap key")), /не настроен/);
  assert.match(avatarErrorMessage(new Error("writes are disabled")), /отключено/);
  assert.equal(avatarErrorMessage(new Error(""), "fallback"), "fallback");
});

test("uploadAvatarV2 runs compress→begin→encrypt→upload→register→commit→invalidate", async () => {
  resetAll();
  const events = [];
  const draft = {
    scope: "profile",
    target_id: ID_P,
    media_id: MEDIA,
    key_id: KEY,
    version: 6,
    path: `owner/avatar-v6-${MEDIA}.enc`,
    bucket: "avatars",
    wrap_key_id: "wrap-1",
    wrap_public_key: "d3JhcC1wdWI=",
    algorithm: "AES-256-GCM",
  };
  const cipher = Uint8Array.from([7, 6, 5, 4]);
  const wrapped = JSON.stringify({ v: 1, wrap_key_id: "wrap-1" });

  tauriState.invokeHandler = async (cmd, args) => {
    assert.equal(cmd, "media_encrypt_v2");
    events.push("encrypt");
    assert.equal(args.version, 6);
    assert.equal(args.mediaId, MEDIA);
    assert.equal(args.keyId, KEY);
    assert.equal(args.scope, "profile");
    assert.equal(args.targetId, ID_P);
    assert.equal(args.wrapKeyId, "wrap-1");
    return {
      file_b64: bytesToBase64(cipher),
      wrapped_dek: wrapped,
      wrap_key_id: "wrap-1",
      nonce: "bm9uY2U2",
      algorithm: "AES-256-GCM",
    };
  };

  supabaseState.rpcHandler = async (name, args) => {
    if (name === "begin_avatar_update") {
      events.push("begin");
      assert.equal(args.p_scope, "profile");
      assert.equal(args.p_target_id, ID_P);
      return { data: draft, error: null };
    }
    if (name === "commit_avatar_update") {
      events.push("commit");
      assert.equal(args.p_scope, "profile");
      assert.equal(args.p_target_id, ID_P);
      assert.equal(args.p_media_id, MEDIA);
      assert.equal(args.p_encrypted_metadata, null);
      assert.equal(args.p_metadata_nonce, null);
      assert.equal(args.p_sender_pub, null);
      return {
        data: {
          scope: "profile",
          target_id: ID_P,
          version: 6,
          media_id: MEDIA,
          key_id: KEY,
          path: draft.path,
          bucket: "avatars",
          nonce: "bm9uY2U2",
          mime: "application/octet-stream",
          algorithm: "AES-256-GCM",
          format: 2,
        },
        error: null,
      };
    }
    throw new Error(`unexpected rpc ${name}`);
  };

  supabaseState.functionInvokeHandler = async (name, opts) => {
    assert.equal(name, "register-media-key");
    events.push("register");
    assert.equal(opts.body.key_id, KEY);
    assert.equal(opts.body.media_id, MEDIA);
    assert.equal(opts.body.wrapped_dek, wrapped);
    assert.equal(opts.body.wrap_key_id, "wrap-1");
    assert.equal(opts.body.nonce, "bm9uY2U2");
    assert.equal(opts.body.wrap_format, 1);
    return { data: { ok: true }, error: null };
  };

  const storage = {
    createSignedUploadUrl: async (path) => {
      events.push("signed-url");
      assert.equal(path, draft.path);
      return { data: { token: "upload-token", path }, error: null };
    },
    uploadToSignedUrl: async (path, token, blob, opts) => {
      events.push("upload-signed");
      assert.equal(path, draft.path);
      assert.equal(token, "upload-token");
      assert.deepEqual(
        Array.from(new Uint8Array(await blob.arrayBuffer())),
        Array.from(cipher),
      );
      assert.equal(opts.cacheControl, "31536000");
      assert.equal(opts.contentType, "application/octet-stream");
      return { data: { path }, error: null };
    },
    upload: async () => {
      throw new Error("direct upload should not be used when signed upload works");
    },
  };
  supabaseState.storageFromHandler = (bucket) => {
    assert.equal(bucket, "avatars");
    return storage;
  };

  const progress = [];
  const result = await uploadAvatarV2({
    scope: "profile",
    targetId: ID_P,
    file: new Blob([Uint8Array.from([1, 2, 3])], { type: "application/octet-stream" }),
    onProgress: (stage) => progress.push(stage),
  });

  assert.deepEqual(events, [
    "begin",
    "encrypt",
    "signed-url",
    "upload-signed",
    "register",
    "commit",
  ]);
  assert.deepEqual(progress, ["compress", "encrypt", "upload", "register", "commit"]);
  assert.equal(result.mediaId, MEDIA);
  assert.equal(result.keyId, KEY);
  assert.equal(result.version, 6);
  assert.equal(result.path, draft.path);
  // Локальный commit инвалидирует только старые версии (< 6).
  assert.deepEqual(hookStubState.invalidations, [
    { scope: "profile", targetId: ID_P, minVersion: 6 },
  ]);
});

test("uploadAvatarV2 group path prepares sealed metadata and commit receives it", async () => {
  resetAll();
  const draft = {
    scope: "group",
    target_id: ID_G,
    media_id: MEDIA,
    key_id: KEY,
    version: 2,
    path: `owner/g_group/avatar-v2-${MEDIA}.enc`,
    bucket: "avatars",
    wrap_key_id: "wrap-1",
    wrap_public_key: "d3JhcC1wdWI=",
    algorithm: "AES-256-GCM",
  };
  tauriState.invokeHandler = async () => ({
    file_b64: bytesToBase64(Uint8Array.from([1])),
    wrapped_dek: "{}",
    wrap_key_id: "wrap-1",
    nonce: "bm9uY2Uy",
    algorithm: "AES-256-GCM",
  });
  supabaseState.rpcHandler = async (name, args) => {
    if (name === "begin_avatar_update") {
      return { data: draft, error: null };
    }
    if (name === "commit_avatar_update") {
      assert.equal(args.p_scope, "group");
      assert.equal(args.p_target_id, ID_G);
      assert.equal(args.p_encrypted_metadata, "c2VhbGVkLW1ldGE=");
      assert.equal(args.p_metadata_nonce, "bWV0YS1ub25jZQ==");
      assert.equal(args.p_sender_pub, "ZXBoLXB1Yg==");
      return {
        data: {
          scope: "group",
          target_id: ID_G,
          version: 2,
          media_id: MEDIA,
          key_id: KEY,
          path: draft.path,
          bucket: "avatars",
          nonce: "bm9uY2Uy",
          mime: "application/octet-stream",
          algorithm: "AES-256-GCM",
          format: 2,
        },
        error: null,
      };
    }
    throw new Error(`unexpected rpc ${name}`);
  };
  supabaseState.functionInvokeHandler = async () => ({ data: { ok: true }, error: null });
  supabaseState.storageFromHandler = () => ({
    createSignedUploadUrl: async (path) => ({ data: { token: "t", path }, error: null }),
    uploadToSignedUrl: async () => ({ data: {}, error: null }),
    upload: async () => ({ data: {}, error: null }),
  });
  let preparedInfo = null;
  const result = await uploadAvatarV2({
    scope: "group",
    targetId: ID_G,
    file: new Blob([Uint8Array.from([1])], { type: "application/octet-stream" }),
    prepareGroupCommit: async (info) => {
      preparedInfo = info;
      return {
        encryptedMetadata: "c2VhbGVkLW1ldGE=",
        metadataNonce: "bWV0YS1ub25jZQ==",
        senderPub: "ZXBoLXB1Yg==",
      };
    },
  });
  assert.deepEqual(preparedInfo, {
    path: draft.path,
    nonce: "bm9uY2Uy",
    mime: "application/octet-stream",
    version: 2,
    mediaId: MEDIA,
    keyId: KEY,
  });
  assert.equal(result.scope, "group");
  assert.deepEqual(hookStubState.invalidations, [
    { scope: "group", targetId: ID_G, minVersion: 2 },
  ]);
});

test("uploadAvatarV2 rejects mismatched server metadata without invalidating", async () => {
  resetAll();
  const draft = {
    scope: "profile",
    target_id: ID_P,
    media_id: MEDIA,
    key_id: KEY,
    version: 3,
    path: "owner/avatar-v3.enc",
    bucket: "avatars",
    wrap_key_id: "wrap-1",
    wrap_public_key: "d3JhcC1wdWI=",
    algorithm: "AES-256-GCM",
  };
  tauriState.invokeHandler = async () => ({
    file_b64: bytesToBase64(Uint8Array.from([1])),
    wrapped_dek: "{}",
    wrap_key_id: "wrap-1",
    nonce: "bm9uY2Uz",
    algorithm: "AES-256-GCM",
  });
  supabaseState.rpcHandler = async (name) => {
    if (name === "begin_avatar_update") return { data: draft, error: null };
    if (name === "commit_avatar_update") {
      return {
        data: v2Meta({ version: 2, media_id: MEDIA, key_id: KEY }),
        error: null,
      };
    }
    throw new Error(`unexpected rpc ${name}`);
  };
  supabaseState.functionInvokeHandler = async () => ({ data: { ok: true }, error: null });
  supabaseState.storageFromHandler = () => ({
    createSignedUploadUrl: async (path) => ({ data: { token: "t", path }, error: null }),
    uploadToSignedUrl: async () => ({ data: {}, error: null }),
    upload: async () => ({ data: {}, error: null }),
  });

  await assert.rejects(
    () =>
      uploadAvatarV2({
        scope: "profile",
        targetId: ID_P,
        file: new Blob([Uint8Array.from([1])], { type: "application/octet-stream" }),
      }),
    /неожиданные метаданные/,
  );
  assert.deepEqual(hookStubState.invalidations, []);
});

test("uploadAvatarV2 encryption failure stops before upload/register/commit", async () => {
  resetAll();
  const draft = {
    scope: "profile",
    target_id: ID_P,
    media_id: MEDIA,
    key_id: KEY,
    version: 3,
    path: "owner/avatar-v3.enc",
    bucket: "avatars",
    wrap_key_id: "wrap-1",
    wrap_public_key: "d3JhcC1wdWI=",
    algorithm: "AES-256-GCM",
  };
  supabaseState.rpcHandler = async (name) => {
    assert.equal(name, "begin_avatar_update");
    return { data: draft, error: null };
  };
  tauriState.invokeHandler = async () => {
    throw new Error("wrap key mismatch");
  };
  supabaseState.functionInvokeHandler = async () => {
    throw new Error("register must not be called");
  };
  supabaseState.storageFromHandler = () => {
    throw new Error("storage must not be called");
  };
  await assert.rejects(
    () =>
      uploadAvatarV2({
        scope: "profile",
        targetId: ID_P,
        file: new Blob([Uint8Array.from([1])], { type: "application/octet-stream" }),
      }),
    /wrap key mismatch/,
  );
  assert.equal(supabaseState.rpcCalls.length, 1);
  assert.deepEqual(hookStubState.invalidations, []);
});

test("uploadAvatarCiphertextImmutable falls back to direct no-upsert upload with immutable cache-control", async () => {
  resetAll();
  const calls = [];
  supabaseState.storageFromHandler = () => ({
    createSignedUploadUrl: async () => ({
      data: null,
      error: { message: "signed upload unavailable" },
    }),
    uploadToSignedUrl: async () => {
      throw new Error("should not upload signed when URL failed");
    },
    upload: async (path, blob, opts) => {
      calls.push({ path, size: blob.size, opts });
      return { data: { path }, error: null };
    },
  });
  await uploadAvatarCiphertextImmutable("avatars", "owner/avatar-v1.enc", Uint8Array.from([1, 2]));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "owner/avatar-v1.enc");
  assert.equal(calls[0].opts.upsert, false);
  assert.equal(calls[0].opts.cacheControl, "31536000");
  assert.equal(calls[0].opts.contentType, "application/octet-stream");
});

test("recoverLegacyAvatarBlob never falls back to src for encrypted v1", async () => {
  resetAll();
  let fetched = 0;
  hookStubState.loadSecureResult = null;
  await withFetch(
    async () => {
      fetched++;
      return new Response(new Uint8Array([1]), { status: 200 });
    },
    async () => {
      const res = await recoverLegacyAvatarBlob({
        bucket: "avatars",
        path: "owner/old.enc",
        nonce: "bm9uY2U=",
        mime: "image/webp",
        src: "https://example.invalid/ciphertext-public-url",
      });
      assert.equal(res, null);
    },
  );
  assert.equal(hookStubState.loadSecureCalls.length, 1);
  assert.equal(hookStubState.loadSecureCalls[0].path, "owner/old.enc");
  assert.equal(hookStubState.loadSignedCalls.length, 0);
  assert.equal(fetched, 0);
});

test("recoverLegacyAvatarBlob uses signed URL only for unencrypted legacy and reads bytes no-store", async () => {
  resetAll();
  hookStubState.loadSignedResult = "blob:signed-legacy";
  const seen = [];
  await withFetch(
    async (url, opts) => {
      seen.push({ url, opts });
      return new Response(Uint8Array.from([4, 5, 6]), { status: 200 });
    },
    async () => {
      const blob = await recoverLegacyAvatarBlob({
        bucket: "avatars",
        path: null,
        nonce: null,
        src: "https://proj.supabase.co/storage/v1/object/public/avatars/legacy/plain.jpg",
      });
      assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), [4, 5, 6]);
    },
  );
  assert.equal(hookStubState.loadSecureCalls.length, 0);
  assert.equal(hookStubState.loadSignedCalls.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "blob:signed-legacy");
  assert.equal(seen[0].opts.cache, "no-store");
});

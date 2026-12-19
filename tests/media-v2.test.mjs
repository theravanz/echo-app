import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import {
  tauriState,
  resetTauriStub,
} from "./stubs/tauri-core.mjs";
import {
  supabaseState,
  resetSupabaseStub,
} from "./stubs/supabase.mjs";

installTestStubs();

const {
  bytesToBase64,
  base64ToBytes,
  decryptMediaV2,
  encryptMediaV2,
  isMediaV2Error,
  sha256Hex,
} = await import("../lib/media.ts");

const meta = {
  scope: "profile",
  targetId: "11111111-1111-1111-1111-111111111111",
  mediaId: "22222222-2222-2222-2222-222222222222",
  keyId: "33333333-3333-3333-3333-333333333333",
  version: 4,
  path: "owner/avatar-v4.enc",
  bucket: "avatars",
  nonce: "bm9uY2UxMjM0NTY=",
  mime: "image/webp",
  algorithm: "AES-256-GCM",
  format: 2,
};

const PLAIN = new TextEncoder().encode("shield-media-v2-plaintext");
const PLAIN_B64 = bytesToBase64(PLAIN);

function installDecryptHandler(overrides = {}) {
  resetTauriStub();
  resetSupabaseStub();
  tauriState.invokeHandler = async (cmd) => {
    if (cmd === "media_key_request_create") {
      return { request_id: "req-1", public_key: "Y2xpZW50LXB1Yg==" };
    }
    if (cmd === "media_key_request_cancel") {
      return null;
    }
    if (cmd === "media_decrypt_v2") {
      return {
        plaintext_b64: PLAIN_B64,
        mime: "image/webp",
        sha256: overrides.sha256 ?? (await sha256Hex(PLAIN)),
      };
    }
    throw new Error(`unexpected tauri cmd ${cmd}`);
  };
  supabaseState.functionInvokeHandler = async (name) => {
    assert.equal(name, "release-media-key");
    if (overrides.release) return overrides.release();
    return {
      data: {
        key_id: meta.keyId,
        media_id: meta.mediaId,
        scope: meta.scope,
        target_id: meta.targetId,
        version: meta.version,
        bucket: "avatars",
        path: meta.path,
        nonce: meta.nonce,
        mime: meta.mime,
        algorithm: meta.algorithm,
        sealed_eph_pub: "c2VhbGVkLWVwaA==",
        sealed_nonce: "c2VhbGVkLW5vbmNl",
        sealed_ciphertext: "c2VhbGVkLWN0",
      },
      error: null,
    };
  };
}

test("base64/bytes roundtrip and sha256", async () => {
  assert.deepEqual(Array.from(base64ToBytes(bytesToBase64(PLAIN))), Array.from(PLAIN));
  const hash = await sha256Hex(PLAIN);
  assert.equal(hash.length, 64);
  assert.match(hash, /^[0-9a-f]+$/);
});

test("encryptMediaV2 uses v2 command args and does not depend on E2EE seed", async () => {
  resetTauriStub();
  resetSupabaseStub();
  const fileBytes = Uint8Array.from([9, 8, 7, 6]);
  tauriState.invokeHandler = async (cmd, args) => {
    assert.equal(cmd, "media_encrypt_v2");
    assert.equal(args.scope, "profile");
    assert.equal(args.targetId, meta.targetId);
    assert.equal(args.mediaId, meta.mediaId);
    assert.equal(args.keyId, meta.keyId);
    assert.equal(args.version, 4);
    assert.equal(args.path, meta.path);
    assert.equal(args.mime, "image/webp");
    assert.equal(args.wrapPubB64, "d3JhcC1wdWI=");
    assert.equal(args.wrapKeyId, "wrap-key-1");
    assert.equal(args.plaintextB64, bytesToBase64(PLAIN));
    return {
      file_b64: bytesToBase64(fileBytes),
      wrapped_dek: '{"v":1,"wrap_key_id":"wrap-key-1"}',
      wrap_key_id: "wrap-key-1",
      nonce: "bm9uY2UxMjM0NTY=",
      algorithm: "AES-256-GCM",
    };
  };

  const file = new Blob([PLAIN], { type: "image/webp" });
  const res = await encryptMediaV2(file, {
    scope: "profile",
    targetId: meta.targetId,
    mediaId: meta.mediaId,
    keyId: meta.keyId,
    version: 4,
    path: meta.path,
    mime: "image/webp",
    wrapPubB64: "d3JhcC1wdWI=",
    wrapKeyId: "wrap-key-1",
  });

  assert.deepEqual(Array.from(res.file), Array.from(fileBytes));
  assert.equal(res.wrapKeyId, "wrap-key-1");
  assert.equal(res.algorithm, "AES-256-GCM");
  assert.deepEqual(
    tauriState.calls.map((c) => c.cmd),
    ["media_encrypt_v2"],
  );
});

test("decryptMediaV2 happy path: one-time key request, release, Rust decrypt", async () => {
  installDecryptHandler();
  const res = await decryptMediaV2({ meta, fileBytes: Uint8Array.from([1, 2, 3]) });
  assert.deepEqual(Array.from(new Uint8Array(await res.blob.arrayBuffer())), Array.from(PLAIN));
  assert.equal(res.sha256, await sha256Hex(PLAIN));
  assert.equal(res.mime, "image/webp");

  const releaseCall = supabaseState.functionCalls[0];
  assert.equal(releaseCall.options.body.scope, "profile");
  assert.equal(releaseCall.options.body.target_id, meta.targetId);
  assert.equal(releaseCall.options.body.key_id, meta.keyId);
  assert.equal(releaseCall.options.body.client_public_key, "Y2xpZW50LXB1Yg==");

  const decryptCall = tauriState.calls.find((c) => c.cmd === "media_decrypt_v2");
  assert.equal(decryptCall.args.requestId, "req-1");
  assert.equal(decryptCall.args.sealedNonce, "c2VhbGVkLW5vbmNl");
  assert.equal(decryptCall.args.keyId, meta.keyId);
  assert.equal(decryptCall.args.version, meta.version);
  assert.equal(decryptCall.args.path, meta.path);
  assert.equal(decryptCall.args.nonce, meta.nonce);
  assert.equal(supabaseState.refreshCount, 0);
  assert.equal(
    tauriState.calls.some((c) => c.cmd === "media_key_request_cancel"),
    false,
  );
});

test("decryptMediaV2 401 refreshes session once and retries release", async () => {
  installDecryptHandler();
  let releaseAttempts = 0;
  supabaseState.functionInvokeHandler = async (name, opts) => {
    assert.equal(name, "release-media-key");
    releaseAttempts++;
    if (releaseAttempts === 1) {
      return { data: null, error: { status: 401, message: "jwt expired" } };
    }
    return {
      data: {
        key_id: meta.keyId,
        media_id: meta.mediaId,
        scope: meta.scope,
        target_id: meta.targetId,
        version: meta.version,
        bucket: "avatars",
        path: meta.path,
        nonce: meta.nonce,
        mime: meta.mime,
        algorithm: meta.algorithm,
        sealed_eph_pub: "c2VhbGVkLWVwaA==",
        sealed_nonce: "c2VhbGVkLW5vbmNl",
        sealed_ciphertext: "c2VhbGVkLWN0",
      },
      error: null,
    };
  };

  const res = await decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) });
  assert.equal(res.mime, "image/webp");
  assert.equal(supabaseState.refreshCount, 1);
  assert.equal(releaseAttempts, 2);
});

test("decryptMediaV2 second 401 fails as auth without endless retry", async () => {
  installDecryptHandler();
  let releaseAttempts = 0;
  supabaseState.functionInvokeHandler = async () => {
    releaseAttempts++;
    return { data: null, error: { status: 401, message: "jwt expired" } };
  };
  await assert.rejects(
    () => decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) }),
    (e) => {
      assert.equal(isMediaV2Error(e), true);
      assert.equal(e.kind, "auth");
      return true;
    },
  );
  assert.equal(releaseAttempts, 2);
  assert.equal(supabaseState.refreshCount, 1);
  assert.equal(
    tauriState.calls.some((c) => c.cmd === "media_key_request_cancel"),
    true,
  );
});

test("decryptMediaV2 403 denied is final and does not refresh", async () => {
  installDecryptHandler();
  supabaseState.functionInvokeHandler = async () => ({
    data: null,
    error: { status: 403, message: "not a group member" },
  });
  await assert.rejects(
    () => decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) }),
    (e) => {
      assert.equal(e.kind, "denied");
      return true;
    },
  );
  assert.equal(supabaseState.refreshCount, 0);
  assert.equal(
    tauriState.calls.some((c) => c.cmd === "media_decrypt_v2"),
    false,
  );
});

test("decryptMediaV2 rejects stale release response (keyId/version/path mismatch)", async () => {
  for (const patch of [
    { key_id: "44444444-4444-4444-4444-444444444444" },
    { version: 3 },
    { path: "owner/avatar-v3.enc" },
    { media_id: "55555555-5555-5555-5555-555555555555" },
    { nonce: "b3RoZXItbm9uY2U=" },
  ]) {
    installDecryptHandler();
    supabaseState.functionInvokeHandler = async () => ({
      data: {
        key_id: meta.keyId,
        media_id: meta.mediaId,
        scope: meta.scope,
        target_id: meta.targetId,
        version: meta.version,
        bucket: "avatars",
        path: meta.path,
        nonce: meta.nonce,
        mime: meta.mime,
        algorithm: meta.algorithm,
        sealed_eph_pub: "c2VhbGVkLWVwaA==",
        sealed_nonce: "c2VhbGVkLW5vbmNl",
        sealed_ciphertext: "c2VhbGVkLWN0",
        ...patch,
      },
      error: null,
    });
    await assert.rejects(
      () => decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) }),
      (e) => {
        assert.equal(e.kind, "stale");
        return true;
      },
    );
    assert.equal(
      tauriState.calls.some((c) => c.cmd === "media_decrypt_v2"),
      false,
    );
    assert.equal(
      tauriState.calls.some((c) => c.cmd === "media_key_request_cancel"),
      true,
    );
  }
});

test("decryptMediaV2 maps Rust header_mismatch to stale and corrupted ciphertext to corrupted", async () => {
  installDecryptHandler();
  tauriState.invokeHandler = async (cmd) => {
    if (cmd === "media_key_request_create") {
      return { request_id: "req-1", public_key: "Y2xpZW50LXB1Yg==" };
    }
    if (cmd === "media_key_request_cancel") return null;
    if (cmd === "media_decrypt_v2") throw new Error("media_header_mismatch: path");
    throw new Error(`unexpected ${cmd}`);
  };
  await assert.rejects(
    () => decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) }),
    (e) => e.kind === "stale",
  );

  installDecryptHandler();
  tauriState.invokeHandler = async (cmd) => {
    if (cmd === "media_key_request_create") {
      return { request_id: "req-1", public_key: "Y2xpZW50LXB1Yg==" };
    }
    if (cmd === "media_key_request_cancel") return null;
    if (cmd === "media_decrypt_v2") throw new Error("corrupted ciphertext");
    throw new Error(`unexpected ${cmd}`);
  };
  await assert.rejects(
    () => decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) }),
    (e) => e.kind === "corrupted",
  );
});

test("decryptMediaV2 rejects SHA-256 mismatch from Rust as corrupted", async () => {
  installDecryptHandler({ sha256: "0".repeat(64) });
  await assert.rejects(
    () => decryptMediaV2({ meta, fileBytes: Uint8Array.from([1]) }),
    (e) => e.kind === "corrupted",
  );
});

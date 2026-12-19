import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { resetChatCacheStub } from "./stubs/chat-cache.mjs";

installTestStubs();

const { getCachedProfile, rememberProfile } = await import(
  "../hooks/echo/profile-cache.ts"
);

const ID = "12121212-1212-4121-8121-121212121212";

function profile(version, overrides = {}) {
  return {
    id: ID,
    username: "alice",
    display_name: "Alice",
    avatar_format: 2,
    avatar_version: version,
    avatar_media_id: `media-${version}`,
    avatar_key_id: `key-${version}`,
    avatar_storage_path: `alice/avatar-v${version}.enc`,
    avatar_nonce: `nonce-${version}`,
    avatar_mime: "image/webp",
    ...overrides,
  };
}

test("profile-cache never rolls back avatar when a stale profile arrives", () => {
  resetChatCacheStub();
  rememberProfile(profile(5));
  const v5 = getCachedProfile(ID);
  assert.equal(v5.avatar_version, 5);
  assert.equal(v5.avatar_storage_path, "alice/avatar-v5.enc");
  assert.equal(v5.avatar_media?.version, 5);
  assert.equal(v5.avatar_media?.keyId, "key-5");

  // Старый ответ целиком (например, из устаревшего HTTP-ответа).
  rememberProfile(profile(3));
  const afterStale = getCachedProfile(ID);
  assert.equal(afterStale.avatar_version, 5);
  assert.equal(afterStale.avatar_url, v5.avatar_url);
  assert.equal(afterStale.avatar_storage_path, "alice/avatar-v5.enc");
  assert.equal(afterStale.avatar_media?.version, 5);
  assert.equal(afterStale.avatar_media?.keyId, "key-5");

  // Старый ответ с новым именем: имя применяется, аватар — нет.
  rememberProfile(profile(4, { display_name: "Alice Renamed" }));
  const afterName = getCachedProfile(ID);
  assert.equal(afterName.display_name, "Alice Renamed");
  assert.equal(afterName.avatar_version, 5);
  assert.equal(afterName.avatar_storage_path, "alice/avatar-v5.enc");
  assert.equal(afterName.avatar_media?.keyId, "key-5");
});

test("profile-cache applies newer avatar version atomically with derived avatar_media", () => {
  resetChatCacheStub();
  rememberProfile(profile(7));
  assert.equal(getCachedProfile(ID).avatar_media?.version, 7);

  rememberProfile(profile(8, { avatar_format: 1 }));
  // v1-строка (format 1) не должна оставлять v2-дериват от старой версии.
  const v8 = getCachedProfile(ID);
  assert.equal(v8.avatar_version, 8);
  assert.equal(v8.avatar_storage_path, "alice/avatar-v8.enc");
  assert.equal(v8.avatar_media, null);

  rememberProfile(profile(9));
  const v9 = getCachedProfile(ID);
  assert.equal(v9.avatar_version, 9);
  assert.equal(v9.avatar_media?.version, 9);
  assert.equal(v9.avatar_media?.mediaId, "media-9");
  assert.equal(v9.avatar_media?.path, "alice/avatar-v9.enc");
});

import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";
import { fsState, resetFsStub } from "./stubs/tauri-fs.mjs";
import { resetTauriStub } from "./stubs/tauri-core.mjs";

installTestStubs({
  stubs: {
    "@tauri-apps/plugin-fs": "tauri-fs.mjs",
    "@tauri-apps/api/core": "tauri-core.mjs",
  },
});

const { GalleryError, base64ToBytes, materializeAssetFile } = await import("../lib/gallery.ts");

function asset(mediaType = "image") {
  return {
    id: `android:${mediaType}:42`,
    mediaType,
    width: 100,
    height: 100,
    durationMs: mediaType === "video" ? 1000 : null,
    thumbnailUrl: "data:image/jpeg;base64,AA==",
    createdAt: 1,
  };
}

function content(overrides = {}) {
  return {
    asset: asset(overrides.mediaType ?? "image"),
    mime: "image/jpeg",
    fileName: "photo.jpg",
    size: 3,
    dataBase64: null,
    cachedPath: null,
    ...overrides,
  };
}

test.beforeEach(() => {
  resetFsStub();
  resetTauriStub();
  delete globalThis.window;
});

test("materializeAssetFile: dataBase64 → File", async () => {
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  const b64 = Buffer.from(bytes).toString("base64");
  const file = await materializeAssetFile(content({ dataBase64: b64 }));
  assert.equal(file.name, "photo.jpg");
  assert.equal(file.type, "image/jpeg");
  assert.deepEqual(Array.from(new Uint8Array(await file.arrayBuffer())), [1, 2, 3, 4]);
});

test("materializeAssetFile: битый base64 откатывается на cachedPath", async () => {
  resetFsStub();
  fsState.readFileHandler = async (path, options) => {
    if (options?.baseDir === "AppCache" && path === "echo-media-pick/a.mp4") {
      return Uint8Array.from([9, 8, 7]);
    }
    throw new Error("not found");
  };
  const file = await materializeAssetFile(
    content({
      mediaType: "video",
      mime: "video/mp4",
      fileName: "clip.mp4",
      dataBase64: "%%%not-base64%%%",
      cachedPath: "echo-media-pick/a.mp4",
    }),
  );
  assert.deepEqual(Array.from(new Uint8Array(await file.arrayBuffer())), [9, 8, 7]);
  assert.equal(fsState.removeCalls.length >= 1, true);
});

test("materializeAssetFile: android absolute cachedPath читается без baseDir, затем через AppCache", async () => {
  const abs = "/data/user/0/com.theravanz.echo_tauri/cache/echo-media-pick/hash.jpg";
  fsState.readFileHandler = async (path, options) => {
    // Имитируем Android/plugin-fs, где absolute+AppCache не срабатывает,
    // а прямой absolute путь — валиден.
    if (options?.baseDir && path.startsWith("/")) {
      throw new Error("forbidden path");
    }
    if (!options && path === abs) return Uint8Array.from([5, 6]);
    throw new Error("not found");
  };
  const file = await materializeAssetFile(
    content({ dataBase64: null, cachedPath: abs, fileName: "big.jpg" }),
  );
  assert.deepEqual(Array.from(new Uint8Array(await file.arrayBuffer())), [5, 6]);
  assert.equal(fsState.readCalls[0].path, abs);
  assert.equal(fsState.readCalls[0].options, undefined);
  assert.ok(fsState.removeCalls.some((c) => c.path === abs));
});

test("materializeAssetFile: абсолютный путь с несовпадающим cache-префиксом читается по хвосту echo-media-pick/", async () => {
  const abs = "/data/data/com.theravanz.echo_tauri/cache/echo-media-pick/hash.mp4";
  fsState.readFileHandler = async (path, options) => {
    if (options?.baseDir === "AppCache" && path === "echo-media-pick/hash.mp4") {
      return Uint8Array.from([1, 2, 3]);
    }
    throw new Error("PathForbidden");
  };
  const file = await materializeAssetFile(
    content({
      mediaType: "video",
      mime: "video/mp4",
      fileName: "clip.mp4",
      cachedPath: abs,
    }),
  );
  assert.deepEqual(Array.from(new Uint8Array(await file.arrayBuffer())), [1, 2, 3]);
  assert.ok(
    fsState.removeCalls.some(
      (c) =>
        (c.path === abs && c.options === undefined) ||
        (c.path === "echo-media-pick/hash.mp4" && c.options?.baseDir === "AppCache"),
    ),
  );
});

test("materializeAssetFile: webPath/content:// через convertFileSrc + fetch", async () => {
  globalThis.window = { __TAURI_INTERNALS__: {} };
  const fetched = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    return new Response(Uint8Array.from([4, 5, 6]), { status: 200 });
  };
  try {
    const file = await materializeAssetFile(
      content({
        mediaType: "video",
        mime: "video/mp4",
        fileName: "clip.mp4",
        webPath: "content://media/external/video/media/42",
      }),
    );
    assert.deepEqual(Array.from(new Uint8Array(await file.arrayBuffer())), [4, 5, 6]);
    assert.ok(fetched[0].startsWith("asset://localhost/"));
    assert.equal(fsState.removeCalls.length, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("materializeAssetFile: понятная ошибка и лог, если источников нет", async () => {
  const logged = [];
  const prevError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    await assert.rejects(
      materializeAssetFile(content({ dataBase64: null, cachedPath: null })),
      (err) => {
        assert.ok(err instanceof GalleryError);
        assert.equal(err.code, "not_found");
        assert.match(err.message, /dataBase64=null/);
        return true;
      },
    );
    assert.ok(logged.some((args) => String(args[0]).includes("materializeAssetFile failed")));
  } finally {
    console.error = prevError;
  }
});

test("base64ToBytes tolerates data URL prefix", () => {
  assert.deepEqual(Array.from(base64ToBytes("data:image/png;base64,AQID")), [1, 2, 3]);
});

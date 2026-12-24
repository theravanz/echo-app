import test from "node:test";
import assert from "node:assert/strict";

import { installTestStubs } from "./helpers/test-hooks.mjs";

installTestStubs({
  stubs: {
    "@tauri-apps/plugin-fs": "tauri-fs.mjs",
    "@tauri-apps/plugin-opener": "tauri-opener.mjs",
    "@tauri-apps/api/path": "tauri-path.mjs",
    "tus-js-client": "tus.mjs",
    sonner: "sonner.mjs",
  },
});

const { makeFileMeta, parseFileMeta } = await import("../lib/files.ts");
const { getImageAttachment } = await import("../lib/image-attachment.ts");
const { messagePreview } = await import("../lib/utils.ts");

const baseMeta = {
  path: "sender/file-1.enc",
  nonce: "nonce-1",
  mime: "image/jpeg",
  name: "photo.jpg",
  size: 1234,
  to: "receiver-1",
};

const msg = (meta, type = "file") => ({
  id: "m1",
  sender_id: "sender-1",
  type,
  content: JSON.stringify(meta),
});

test("getImageAttachment: file + image MIME без mediaKind → null (старый файл → FileBubble)", () => {
  assert.equal(getImageAttachment(msg(baseMeta), false), null);
  assert.equal(getImageAttachment(msg(baseMeta), true, "peer-1"), null);
});

test("getImageAttachment: file + mediaKind image + image MIME → объект", () => {
  const att = getImageAttachment(msg({ ...baseMeta, mediaKind: "image" }), false);
  assert.ok(att);
  assert.equal(att.meta.mediaKind, "image");
  assert.equal(att.meta.name, "photo.jpg");
  assert.equal(att.keyUserId, "sender-1");
});

test("getImageAttachment: asDocument имеет приоритет над mediaKind и MIME", () => {
  assert.equal(
    getImageAttachment(msg({ ...baseMeta, mediaKind: "image", asDocument: true }), false),
    null,
  );
  assert.equal(
    getImageAttachment(msg({ ...baseMeta, mediaKind: "image", asDocument: true }), true, "peer-1"),
    null,
  );
});

test("getImageAttachment: mediaKind video → null", () => {
  assert.equal(getImageAttachment(msg({ ...baseMeta, mediaKind: "video" }), false), null);
});

test("getImageAttachment: mediaKind image без image-MIME → null", () => {
  assert.equal(
    getImageAttachment(msg({ ...baseMeta, mime: "application/pdf", mediaKind: "image" }), false),
    null,
  );
});

test("getImageAttachment: legacy type image по-прежнему возвращает объект", () => {
  const att = getImageAttachment(msg(baseMeta, "image"), false);
  assert.ok(att);
  assert.equal(att.meta.path, baseMeta.path);
  // Явный asDocument не ломает legacy-ветку type:"image".
  assert.ok(getImageAttachment(msg({ ...baseMeta, asDocument: true }, "image"), false));
});

test("parseFileMeta/makeFileMeta: round-trip сохраняет asDocument и mediaKind", () => {
  const meta = makeFileMeta(
    {
      remotePath: "sender/file-2.enc",
      nonce: "nonce-2",
      mime: "image/png",
      name: "screen.png",
      size: 4321,
      mediaKind: "image",
      asDocument: true,
      width: 1080,
      height: 1920,
    },
    "receiver-1",
  );
  assert.equal(meta.asDocument, true);
  assert.equal(meta.mediaKind, "image");
  const parsed = parseFileMeta(JSON.stringify(meta));
  assert.ok(parsed);
  assert.equal(parsed.asDocument, true);
  assert.equal(parsed.mediaKind, "image");
  assert.equal(parsed.width, 1080);
  assert.equal(parsed.height, 1920);
  // Без флага поле не появляется (старые записи не мигрируются).
  const plain = makeFileMeta(
    { remotePath: "p", nonce: "n", mime: "image/jpeg", name: "a.jpg", size: 1 },
    "r",
  );
  assert.equal("asDocument" in plain, false);
  assert.equal(parseFileMeta(JSON.stringify(plain)).asDocument, undefined);
});

test("messagePreview: asDocument показывает 📎 даже при image-MIME", () => {
  assert.equal(
    messagePreview({ type: "file", content: JSON.stringify({ ...baseMeta, mediaKind: "image", asDocument: true }) }),
    "📎 photo.jpg",
  );
  assert.equal(
    messagePreview({ type: "file", content: JSON.stringify({ ...baseMeta, asDocument: true, name: "" }) }),
    "📎 Файл",
  );
  // Обычное медиа-фото остаётся 🖼.
  assert.equal(
    messagePreview({ type: "file", content: JSON.stringify({ ...baseMeta, mediaKind: "image" }) }),
    "🖼 Фото",
  );
  // Старый file + image-MIME без mediaKind — это файл, а не фото.
  assert.equal(
    messagePreview({ type: "file", content: JSON.stringify(baseMeta) }),
    "📎 photo.jpg",
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_MEDIA_BATCH,
  appendDrafts,
  createDraftFromFile,
  getSelectionNumber,
  inferMimeFromName,
  isMediaMime,
  normalizeSelectionIds,
  partitionMediaFiles,
  removeDraftById,
  resolveFileMime,
} from "../lib/media-drafts.ts";

function file(name, type = "", body = "x") {
  return new File([body], name, { type });
}

test("inferMimeFromName: расширения изображений и видео (включая heic/avif/webm/m4v)", () => {
  assert.equal(inferMimeFromName("IMG_001.HEIC"), "image/heic");
  assert.equal(inferMimeFromName("photo.heif"), "image/heif");
  assert.equal(inferMimeFromName("pic.avif"), "image/avif");
  assert.equal(inferMimeFromName("clip.webm"), "video/webm");
  assert.equal(inferMimeFromName("clip.m4v"), "video/mp4");
  assert.equal(inferMimeFromName("photo.jpeg"), "image/jpeg");
  assert.equal(inferMimeFromName("doc.pdf"), "application/pdf");
  assert.equal(inferMimeFromName("noext"), "");
  assert.equal(inferMimeFromName(".gitignore"), "");
});

test("resolveFileMime: приоритет объявленного MIME, иначе расширение", () => {
  assert.equal(resolveFileMime({ name: "a.bin", type: "application/octet-stream" }), "application/octet-stream");
  assert.equal(resolveFileMime({ name: "a.png", type: "" }), "image/png");
  assert.equal(resolveFileMime({ name: "a.mov", type: "" }), "video/quicktime");
});

test("isMediaMime: только image/* и video/*", () => {
  assert.equal(isMediaMime("image/png"), true);
  assert.equal(isMediaMime("VIDEO/MP4"), true);
  assert.equal(isMediaMime("application/pdf"), false);
  assert.equal(isMediaMime(""), false);
});

test("partitionMediaFiles: медиа/не-медиа с сохранением порядка", () => {
  const files = [
    file("photo.HEIC"),
    file("doc.pdf", "application/pdf"),
    file("clip.mp4"),
    file("notes.txt", "text/plain"),
    file("cover.jpg"),
    file("archive.zip", "application/zip"),
  ];
  const { media, other } = partitionMediaFiles(files);
  assert.deepEqual(media.map((f) => f.name), ["photo.HEIC", "clip.mp4", "cover.jpg"]);
  assert.deepEqual(other.map((f) => f.name), ["doc.pdf", "notes.txt", "archive.zip"]);
});

test("createDraftFromFile: kind/mime по расширению и source", () => {
  const img = createDraftFromFile(file("a.avif"), "drop");
  assert.equal(img.kind, "image");
  assert.equal(img.mime, "image/avif");
  assert.equal(img.source, "drop");
  assert.ok(img.draftId);

  const vid = createDraftFromFile(file("clip.webm"), "gallery", { width: 1920, height: 1080, durationMs: 5000 });
  assert.equal(vid.kind, "video");
  assert.equal(vid.mime, "video/webm");
  assert.equal(vid.width, 1920);
  assert.equal(vid.height, 1080);
  assert.equal(vid.durationMs, 5000);
});

test("appendDrafts: лимит 10, порядок и rejected не мутируют prev", () => {
  const prev = [];
  const incoming = Array.from({ length: 12 }, (_, i) =>
    createDraftFromFile(file(`photo-${i}.jpg`, "image/jpeg"), "file"),
  );
  const res = appendDrafts(prev, incoming, MAX_MEDIA_BATCH);
  assert.equal(prev.length, 0);
  assert.equal(res.drafts.length, 10);
  assert.equal(res.added.length, 10);
  assert.equal(res.rejected.length, 2);
  assert.deepEqual(res.drafts.map((d) => d.fileName), incoming.slice(0, 10).map((d) => d.fileName));
  assert.equal(getSelectionNumber(res.drafts, incoming[0].draftId), 1);
  assert.equal(getSelectionNumber(res.drafts, incoming[9].draftId), 10);
  assert.equal(getSelectionNumber(res.drafts, incoming[10].draftId), 0);
});

test("appendDrafts: дедуп по assetId", () => {
  const a = createDraftFromFile(file("a.jpg", "image/jpeg"), "gallery", { assetId: "asset-1" });
  const dup = createDraftFromFile(file("b.jpg", "image/jpeg"), "gallery", { assetId: "asset-1" });
  const c = createDraftFromFile(file("c.jpg", "image/jpeg"), "gallery", { assetId: "asset-2" });
  const first = appendDrafts([], [a]);
  const second = appendDrafts(first.drafts, [dup, c]);
  assert.equal(second.added.length, 1);
  assert.equal(second.added[0].assetId, "asset-2");
  assert.equal(second.skipped.length, 1);
  assert.equal(second.skipped[0], dup);
  assert.equal(second.drafts.length, 2);
});

test("removeDraftById: снятие выбора перенумеровывает последующие кружки", () => {
  const d1 = createDraftFromFile(file("1.jpg", "image/jpeg"));
  const d2 = createDraftFromFile(file("2.jpg", "image/jpeg"));
  const d3 = createDraftFromFile(file("3.jpg", "image/jpeg"));
  let drafts = [d1, d2, d3];
  assert.equal(getSelectionNumber(drafts, d2.draftId), 2);
  const res = removeDraftById(drafts, d2.draftId);
  assert.equal(res.removed, d2);
  drafts = res.drafts;
  assert.deepEqual(drafts.map((d) => d.draftId), [d1.draftId, d3.draftId]);
  assert.equal(getSelectionNumber(drafts, d1.draftId), 1);
  assert.equal(getSelectionNumber(drafts, d3.draftId), 2);
  assert.equal(removeDraftById(drafts, "missing").removed, null);
});

test("normalizeSelectionIds: уникальность и порядок выбора", () => {
  assert.deepEqual(normalizeSelectionIds(["b", "a", "b", "", "c", "a"]), ["b", "a", "c"]);
});

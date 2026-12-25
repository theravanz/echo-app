import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_MEDIA_BATCH,
  appendDrafts,
  applyRangeSelection,
  createDraftFromFile,
  getQueueNumber,
  getSelectionNumber,
  getSendQueue,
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

test("getSendQueue/getQueueNumber: исключённые кадры не занимают номер в очереди", () => {
  const drafts = ["1", "2", "3", "4"].map((n) =>
    createDraftFromFile(file(`${n}.jpg`, "image/jpeg")),
  );
  const [d1, d2, d3, d4] = drafts;
  const excluded = new Set([d2.draftId]);
  assert.deepEqual(
    getSendQueue(drafts, excluded).map((d) => d.draftId),
    [d1.draftId, d3.draftId, d4.draftId],
  );
  assert.equal(getQueueNumber(drafts, excluded, d1.draftId), 1);
  assert.equal(getQueueNumber(drafts, excluded, d2.draftId), 0);
  assert.equal(getQueueNumber(drafts, excluded, d3.draftId), 2);
  assert.equal(getQueueNumber(drafts, excluded, d4.draftId), 3);
  assert.equal(getQueueNumber(drafts, excluded, "missing"), 0);

  const allExcluded = new Set(drafts.map((d) => d.draftId));
  assert.deepEqual(getSendQueue(drafts, allExcluded), []);
  assert.equal(getQueueNumber(drafts, allExcluded, d1.draftId), 0);

  assert.deepEqual(getSendQueue(drafts, new Set()), drafts);
  assert.notEqual(getSendQueue(drafts, new Set()), drafts);
});

test("applyRangeSelection: непрерывный диапазон по индексам, без лимита и с перенумерацией", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `asset-${i}`);

  // Протяжка вперёд и назад выделяет весь диапазон между стартом и текущей ячейкой.
  assert.deepEqual(applyRangeSelection([], ids, 1, 5, "select"), [
    "asset-1",
    "asset-2",
    "asset-3",
    "asset-4",
    "asset-5",
  ]);
  const backward = applyRangeSelection([], ids, 5, 2, "select");
  assert.deepEqual(backward, ["asset-2", "asset-3", "asset-4", "asset-5"]);
  assert.equal(backward.indexOf("asset-2") + 1, 1);
  assert.equal(backward.indexOf("asset-5") + 1, 4);

  // Никакого лимита в 10: диапазон из 12 ячеек выделяется целиком.
  const all = applyRangeSelection([], ids, 0, 11, "select");
  assert.equal(all.length, 12);
  assert.equal(all.indexOf("asset-11") + 1, 12);

  // Снятие выделения середины мгновенно перенумеровывает оставшиеся.
  const partial = applyRangeSelection(["asset-1", "asset-2", "asset-3", "asset-4"], ids, 2, 2, "deselect");
  assert.deepEqual(partial, ["asset-1", "asset-3", "asset-4"]);
  assert.equal(partial.indexOf("asset-3") + 1, 2);

  // Диапазон clamped по границам списка и идемпотентен без изменений.
  assert.deepEqual(applyRangeSelection([], ids, -5, 1, "select"), ["asset-0", "asset-1"]);
  assert.deepEqual(applyRangeSelection([], ids, 10, 99, "select"), ["asset-10", "asset-11"]);
  const same = applyRangeSelection(partial, ids, 1, 1, "select");
  assert.strictEqual(same, partial);
  assert.deepEqual(applyRangeSelection([], [], 0, 5, "select"), []);
});

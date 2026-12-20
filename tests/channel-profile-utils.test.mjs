import test from "node:test";
import assert from "node:assert/strict";
import { installTestStubs } from "./helpers/test-hooks.mjs";

installTestStubs();

const {
  CHANNEL_BG_PRESETS,
  channelBgPreset,
  channelShareUrl,
  extractGallery,
  fileLabel,
  formatPosts,
  formatSubscribers,
  hostOf,
  plural,
} = await import("../components/echo/app/channel-profile/lib/channel-profile-utils.ts");
const { APP_DOMAIN } = await import("../lib/app-url.ts");

test("plural handles Russian forms including 11/21/101/111", () => {
  const forms = ["подписчик", "подписчика", "подписчиков"];
  assert.equal(plural(1, forms), "подписчик");
  assert.equal(plural(2, forms), "подписчика");
  assert.equal(plural(5, forms), "подписчиков");
  assert.equal(plural(11, forms), "подписчиков");
  assert.equal(plural(12, forms), "подписчиков");
  assert.equal(plural(21, forms), "подписчик");
  assert.equal(plural(22, forms), "подписчика");
  assert.equal(plural(101, forms), "подписчик");
  assert.equal(plural(111, forms), "подписчиков");
  assert.equal(plural(0, forms), "подписчиков");
});

test("formatSubscribers and formatPosts format counts with correct declension", () => {
  assert.equal(formatSubscribers(1), "1 подписчик");
  assert.equal(formatSubscribers(2), "2 подписчика");
  assert.equal(formatSubscribers(5), "5 подписчиков");
  assert.equal(formatSubscribers(11), "11 подписчиков");
  assert.equal(formatSubscribers(21), "21 подписчик");
  assert.equal(formatSubscribers(101), "101 подписчик");
  assert.equal(formatSubscribers(111), "111 подписчиков");
  assert.equal(formatSubscribers(12345), "12 345 подписчиков");
  assert.equal(formatPosts(1), "1 публикация");
  assert.equal(formatPosts(2), "2 публикации");
  assert.equal(formatPosts(5), "5 публикаций");
  assert.equal(formatPosts(678), "678 публикаций");
});

test("channelShareUrl builds public app link from username", () => {
  assert.equal(channelShareUrl("echo_news"), `${APP_DOMAIN}/app?chat=@echo_news`);
  assert.equal(channelShareUrl("@echo_news"), `${APP_DOMAIN}/app?chat=@echo_news`);
  assert.equal(channelShareUrl(" @echo_news "), `${APP_DOMAIN}/app?chat=@echo_news`);
});

test("channelBgPreset is deterministic and returns a known preset", () => {
  const id = "9f6f0f2e-4a1b-4c2d-8e3f-1234567890ab";
  const first = channelBgPreset(id);
  assert.equal(first, channelBgPreset(id));
  assert.ok(CHANNEL_BG_PRESETS.includes(first));
  for (const sample of ["a", "b", "channel-1", "channel-2", "0"]) {
    assert.ok(CHANNEL_BG_PRESETS.includes(channelBgPreset(sample)));
  }
});

test("extractGallery splits media/files and deduplicates links", () => {
  const posts = [
    {
      id: "p1",
      seq_id: 1,
      content: "Старый пост https://example.com/old.",
      media: null,
      link_preview: null,
      deleted_at: null,
    },
    {
      id: "p2",
      seq_id: 2,
      content: "Смотри https://example.com/shared и https://another.test/page).",
      media: [
        { bucket: "channel-media", path: "img/a.jpg", mime: "image/jpeg" },
        { bucket: "channel-media", path: "audio/b.mp3", mime: "audio/mpeg" },
      ],
      link_preview: { url: "https://example.com/shared", title: "Shared title" },
      deleted_at: null,
    },
    {
      id: "p3",
      seq_id: 3,
      content: "Дубль https://example.com/shared и видео",
      media: [{ bucket: "channel-media", path: "video/c.mp4", mime: "video/mp4" }],
      link_preview: { url: "https://example.com/shared", title: "Другой заголовок" },
      deleted_at: null,
    },
  ];

  const gallery = extractGallery(posts);
  assert.equal(gallery.media.length, 2);
  assert.deepEqual(
    gallery.media.map((entry) => entry.media.path),
    ["video/c.mp4", "img/a.jpg"],
  );
  assert.equal(gallery.files.length, 1);
  assert.equal(gallery.files[0].media.path, "audio/b.mp3");

  assert.deepEqual(
    gallery.links.map((link) => link.url),
    [
      "https://example.com/shared",
      "https://another.test/page",
      "https://example.com/old",
    ],
  );
  assert.equal(gallery.links[0].title, "Другой заголовок");
  assert.equal(gallery.links[0].postId, "p3");
  assert.equal(gallery.links[1].title, null);
});

test("extractGallery ignores deleted posts and empty input", () => {
  const gallery = extractGallery([
    {
      id: "gone",
      seq_id: 1,
      content: "https://deleted.test",
      media: [{ bucket: "channel-media", path: "img/x.png", mime: "image/png" }],
      link_preview: null,
      deleted_at: "2026-01-01T00:00:00Z",
    },
  ]);
  assert.equal(gallery.media.length, 0);
  assert.equal(gallery.files.length, 0);
  assert.equal(gallery.links.length, 0);
  assert.deepEqual(extractGallery(null), { media: [], files: [], links: [] });
});

test("hostOf and fileLabel helpers", () => {
  assert.equal(hostOf("https://www.example.com/a/b?c=1"), "example.com");
  assert.equal(hostOf("not a url"), "");
  assert.equal(fileLabel("audio/mpeg", "uploads/track-01.mp3"), "track-01.mp3");
  assert.equal(fileLabel("audio/mpeg", ""), "Аудио");
  assert.equal(fileLabel("application/pdf", null), "PDF");
});

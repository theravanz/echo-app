# Changelog

## [Unreleased]

### Fixed — Android gallery: «Не удалось открыть выбранный файл» при выборе из AttachmentSheet

- **Opaque MediaStore id теперь однозначно указывает на primary-том** (`EchoMediaStore.kt`):
  - `list` запрашивает `MediaStore.Files.getContentUri(VOLUME_EXTERNAL_PRIMARY)` вместо синтетического `VOLUME_EXTERNAL` (id из SD-карты и primary могли совпадать, а `read()` затем открывал чужую/несуществующую запись);
  - `contentUriForKind` строит `content://media/external_primary/(images|video)/media/<id>` на API 29+; оригинал читается только через `ContentResolver.openInputStream` / `openMediaStream` (без `MediaStore.DATA` и сырых путей `/storage/emulated/0/...`), с fallback на Files-URI того же тома;
  - проекция для одной записи зависит от типа (`readProjectionForKind`): `duration` только для видео, `orientation` только на API 29+ — иначе на части устройств `query` падал с `IllegalArgumentException: Invalid column`;
  - фото больше inline-лимита 24 МБ больше не отклоняются ошибкой `too_large`: поток копируется в `cacheDir/echo-media-pick/<sha1>.<ext>` и возвращается `cachedPath` (как у видео).
- **Надёжная материализация в JS** (`lib/gallery.ts`):
  - `materializeAssetFile` декодирует `dataBase64`, при ошибке/отсутствии откатывается на `cachedPath` и `webPath`;
  - `readBytesFromPath` читает относительный путь в `AppCache`, абсолютный путь из `cacheDir` (сначала напрямую, затем с `BaseDirectory.AppCache`, затем по хвосту `echo-media-pick/...`), а также `file://`, `content://`, `asset://`, `http(s)://` через `convertFileSrc()` + `fetch()`; пустые байты считаются ошибкой;
  - временная копия удаляется best-effort после успешного чтения; при отказе всех источников в консоль пишется реальная причина по каждому (`[GALLERY] ...`), а `GalleryError` содержит сводку причин;
  - `addFromAssetIds` логирует `{ id, code, message, cause }` (`hooks/echo/use-media-drafts.ts`).
- **CSP** (`src-tauri/tauri.conf.json`): в `img-src` добавлен `blob:`, чтобы превью `URL.createObjectURL(file)` в `MediaPreviewModal` не блокировались WebView.
- **Тесты:** Kotlin `readProjectionForKind` (Images/Video, с/без orientation), Node `tests/gallery-materialize.test.mjs` (base64, битый base64 → cachedPath, Android absolute path, несовпадающий cache-префикс, `webPath`/`content://` через `convertFileSrc`, понятная ошибка и логи).

### Added — Mobile send queue, smart fallback and AttachmentSheet drag-to-select

- **Queue state and smart send** (`components/echo/app/media-preview-modal.tsx`, `lib/media-drafts.ts`):
  - added `excludedIds: Set<string>` to `MediaPreviewModal`, reset on open; new drafts arrive included, deleting a draft removes its id, and toggling exclusion never changes `activeIndex` or closes the frame;
  - added pure helpers `getSendQueue` / `getQueueNumber`; `send()` and `resetAllAndSendOriginal()` iterate included drafts (export progress uses the queue length) and caption goes to the first queue result; if the queue is empty, send falls back to the currently opened frame with the current caption instead of blocking the button;
  - the mobile fullscreen header keeps the muted `safeIndex/total` viewing pill and adds a 40 px round queue toggle only when `total > 1`: `bg-primary` with the queue ordinal when included, transparent with `border-white/60` and empty content when excluded; `aria-pressed` and dynamic labels («В очереди отправки, номер N. Исключить» / «Исключён. Вернуть в отправку»).
- **AttachmentSheet selection circles and drag-to-select** (`components/echo/app/attachment-sheet.tsx`, `lib/media-drafts.ts`):
  - each 3-column grid thumbnail now has a 28×28 px top-right circle: translucent dark fill + white border when unselected, `bg-primary` with the 1-based selection number when selected;
  - pressing a circle starts a pointer-captured gesture (`select` for an unselected start, `deselect` for a selected start), temporarily disables vertical scrolling of the gallery, resolves the cell under the finger through `data-media-index` + `document.elementFromPoint`, and applies the mode to the continuous index range between the start cell and current cell across rows;
  - added `applyRangeSelection` with no artificial range-length cap, instant renumbering through `selectedIds.indexOf`, click suppression after drag gestures so release does not toggle the tile under the finger, and stable tile DOM (always-rendered selection overlay) so pointer capture survives re-renders.
- **Tests** (`tests/media-drafts.test.mjs`): added `getSendQueue`/`getQueueNumber` coverage for excluded-frame renumbering, excluded/missing frames returning 0, all-excluded queue and non-mutating queue copy; added `applyRangeSelection` coverage for forward/backward ranges, clamping, idempotence and an unlimited 12-cell range.
- **Verification:** `pnpm test` 223/223 and `npx tsc --noEmit` pass. Manual mobile QA remains pending.

### Added — Photo editor: text overlay tool

- **Text tool UI** (`components/echo/app/media-preview-modal.tsx`, `components/echo/app/media-editor/editor-stage.tsx`):
  - extended `EditorStageTool`/`activeTool` with `"text"` and added an **Aa** button to the mobile bottom toolbar and the desktop right toolbar; the button is disabled for video;
  - added the text panel built on the shared `ColorPalette` (`text` color/opacity slot, recent colors), a **Подложка** segmented toggle (`none` / `soft` / `solid`), add/delete/undo/«Готово» buttons and a hint; changing color, opacity or background while a block is selected immediately patches that op, otherwise the choice becomes the default for the next block;
  - `selectedTextId` and `editingTextId` are ephemeral UI state (never stored in `EditState`); Escape, Android back, toolbar close and tool switching finish text editing before closing the tool/picker, and cleaning effects clear stale selection ids after Undo, reset or frame switching.
- **Interactive text layer** (`components/echo/app/media-editor/text-layer.tsx`):
  - tap on an empty stage area creates a text block with the default text and immediately opens a transparent, pixel-positioned `<textarea>` (auto-focused in `useLayoutEffect`, default text selected; `maxLength` 300) over the canvas-rendered glyphs, so input/selection never depends on DOM font rendering;
  - tap on an existing block selects it and opens editing; dragging the body moves `x`/`y` (clamped 0..1, 3 px drag threshold keeps taps distinct); the corner handle scales `fontSizeNorm` uniformly around the block center;
  - `touch-action: none` is applied only to the text layer and scale handle when the tool is active; pointer handlers stop propagation so frame swipes outside the tool are unaffected;
  - empty/whitespace-only text is removed on finish editing/blur; a global safeguard caps text blocks per frame at `TEXT_MAX_OPS = 20`; Undo while editing an empty new block cancels only that block instead of popping the previous op.
- **Shared text layout core** (`lib/image-edit.ts`, `lib/image-edit-renderer.ts`):
  - added `TextBackground`, `TextEditOp`/`TextOpPatch`, constants (`TEXT_FONT_STACK`, weight `600`, line-height `1.2`, padding `0.35em`/`0.22em`, default font size `0.09`, max width `0.86`, length/frame limits) and pure helpers `clampTextValue`, `normalizeTextFontSize`, `normalizeTextBackground`, `normalizeTextMaxWidth`, `textFontCss`, `createTextEditOp`, `updateTextOp`, `removeEditOp`, `countTextOps`, `canAddTextOp`, `wrapTextLines`, `computeTextLayout`;
  - `wrapTextLines` preserves explicit `\n` (including empty lines) and word-wraps within `maxWidthNorm * width`, splitting overlong words by code point (surrogate-safe);
  - `drawTextOp` now consumes the same `computeTextLayout` metrics as the DOM overlay: centered block with `textAlign="center"`/`textBaseline="middle"`, multiline `line-height 1.2`, `soft` (alpha 0.55) / `solid` (alpha 0.9) rounded plates with radius and padding proportional to font size, and op `opacity` applied via `globalAlpha`; `none` draws glyphs only;
  - text ops remain in the ordered `ops` history, rendering in the unified canvas core after rotation and before crop (`renderEditState` / `renderOpsOnCanvas` → export crop → resize → encode), so preview and export match and cropping simply clips blocks outside the crop rectangle.
- **Crop awareness** (`components/echo/app/media-editor/crop-layer.tsx`, `editor-stage.tsx`): added a non-interactive `readOnly` mode to `CropLayer` that darkens only the area outside the crop; it is shown under the text tool when a crop is set.
- **Tests** (`tests/image-edit.test.mjs`, `tests/image-edit-renderer.test.mjs`): 8 new node tests for the 300-char/surrogate-safe limit, font/background normalization, `createTextEditOp` defaults/clamps, immutable `updateTextOp` patching, `removeEditOp`/`countTextOps`/`canAddTextOp` safeguard, `wrapTextLines` (explicit newlines, word wrap, long-word split, measure error fallback), `computeTextLayout` proportions/padding/radius/input box, and renderer wrapping/font stack/line positions/length cap.
- **Verification:** `pnpm test` 221/221 and `npx tsc --noEmit` pass. Manual QA (iOS Safari/WKWebView, Android WebView, desktop; text edge positions, rotation + crop + export, undo, video-disabled buttons, with-crop overlay) remains pending.

### Added — Photo editor: custom color picker with opacity and recent colors

- **Custom `ColorPickerPopover`** (`components/echo/app/media-editor/color-picker-popover.tsx`, `color-palette.tsx`, `color-slider.tsx`): replaced the native `<input type="color">` in the photo mini-editor:
  - rendered through `createPortal`; desktop is anchored to the palette button via `computeAnchoredPopover` (repositioned on resize/scroll/visualViewport), mobile uses a compact bottom panel with safe-area padding;
  - header with close button, centered «Цвета» title and an EyeDropper button powered by the browser `EyeDropper` API (hidden when the WebView does not support it);
  - segmented tabs **Сетка / Спектр / Слайдеры**: 12×10 palette (grayscale top row from white to black plus 9 dark→pastel color rows, selected cell highlighted), 2D saturation/value field with draggable ring + 0°–360° hue slider, and R/G/B sliders with numeric 0–255 fields plus editable HEX input;
  - shared **OPACITY** slider (10%–100%) over a checkerboard track with percentage label, and a bottom panel with a large checkerboard-backed preview swatch and recent-color circles;
  - closes on outside pointer-down, Escape and Android back before the editor tool/modal; recent picks are recorded through a debounced commit.
- **Color math and persistence** (`lib/image-edit-colors.ts`): added RGB ↔ HSV ↔ HEX conversions, strict `#RRGGBB` parsing and component validation (`parseHexColor`, `rgbToHex`/`hexToRgb`, `rgbToHsv`/`hsvToRgb`, `hexToHsv`/`hsvToHex`), generated `COLOR_GRID`, opacity normalization/percent helpers, and localStorage persistence of per-slot colors, opacities and recent-color history (backward compatible with the previous stored format).
- **Alpha support in the renderer** (`lib/image-edit.ts`, `lib/image-edit-renderer.ts`, `components/echo/app/media-editor/brush-layer.tsx`, `editor-stage.tsx`, `media-preview-modal.tsx`):
  - draw ops carry `opacity` and `drawDrawOp` applies it via `globalAlpha`; live brush strokes use canvas opacity so overlapping segments do not darken;
  - added the `text` edit op with `drawTextOp` (multiline layout, soft/solid/none background, `globalAlpha = opacity`), and text ops are applied in order alongside draw/blur in the unified preview/export pipeline;
  - editor modal persists `opacities` and `recentColors` per slot, passes draw opacity to the stage and closes the picker on tool switches.
- **Tests** (`tests/image-edit-colors.test.mjs`, `tests/image-edit-renderer.test.mjs`): RGB/HSV/HEX conversion and parsing, 12×10 grid invariants, opacity normalization/rgba formatting, recent-color history and storage round-trip; renderer tests verify translucent draw strokes (globalAlpha), translucent text with/without background and `hasOpGeometry` for text.
- **Verification:** `pnpm test` 213/213 and `npx tsc --noEmit` pass.

### Fixed — Canvas editor: brush bugs, persistent edits and real blur

- **Unified editor geometry and state v2** (`lib/image-edit.ts`, `components/echo/app/media-editor/editor-stage.tsx`, `components/echo/app/media-editor/preview-canvas.tsx`, `components/echo/app/media-preview-modal.tsx`):
  - `EditState` is now `version: 2` with a single ordered `EditOp[]` (ops carry stable `id`s); added pure helpers `createEmptyEditState`, `computeStageRect`, `clientToNormalized`, `previewSize`, `blurTargetSize`, `blurStackRadius`;
  - the stage renders through one geometry rectangle for the rotated image and all overlays; the rotated image is drawn in the same canvas as saved ops instead of independent CSS rotations, so 90°/180°/270° and crop coordinates match the export pipeline;
  - export order is now `decode → rotate → ops → crop → resize → encode`, while preview shows the full rotated image with saved ops under the crop overlay.
- **Brush «snake» and point loss fixed** (`components/echo/app/media-editor/brush-layer.tsx`):
  - removed the 240-point `slice()`; all significant points are kept, coalesced pointer events are consumed, near-duplicate points are filtered by a normalized distance threshold, and the final pointerup position is appended so stroke tails are not lost;
  - pointer moves no longer update React state: points live in refs and frames are drawn via `requestAnimationFrame`; live draw rendering is incremental (only new segments are drawn), while live blur caches a blurred snapshot and rebuilds only the active stroke mask.
- **Persistent edits after «Готово» and in crop** (`components/echo/app/media-editor/preview-canvas.tsx`, `editor-stage.tsx`):
  - added `PreviewCanvas`, a permanent layer that always renders the image plus all saved draw/blur ops independently of `activeTool`; `BrushLayer` now only handles the interactive live stroke and is conditionally mounted for pointer input;
  - layer order: image + saved ops → crop overlay → interactive brush input, so «Готово» and switching to crop never unmount saved edits.
- **Smooth Telegram-like blur without `ctx.filter`/`backdrop-filter`** (`lib/stack-blur.ts`, `lib/image-edit-renderer.ts`, `lib/image-edit-canvas.ts`):
  - added a pure-JS fast StackBlur (`stackBlurRGBA`, separable triangular kernel via prefix sums, O(n) per channel, alpha preserved) so it works in Safari/WKWebView and is covered by node tests;
  - `buildBlurCanvas` downscales the source only ~3–4× to a 280–360 px working long side, runs StackBlur with radius 18–24 proportional to the working size, then upscales back with high-quality smoothing — smooth «creamy» blur without the square interpolation grid of extreme downscaling;
  - preview, live brush and export share the same `buildBlurCanvas`; blur is non-cumulative: a separate `blurSource` (base + draw ops, no blur) feeds a single cached `blurredSnapshot`, so repeated strokes reveal the exact same pixels without haze or extra blur;
  - mask strokes are 100% opaque in the body (`globalAlpha = 1`, black) with a soft edge via the same-color `shadowBlur` (no `ctx.filter`); a single mask path per stroke is composited via `destination-in`;
  - ops are applied sequentially, so blur before/after drawing respects insertion order; preview is capped at 1600 px on the long side, export runs at working resolution.
- **Smart blur history / Undo** (`lib/image-edit.ts`, `components/echo/app/media-editor/editor-stage.tsx`):
  - `appendEditOp` merges consecutive same-radius blur strokes (until the next draw) into one op with separate sub-strokes (`strokes`), so repeated passes do not consume extra Undo steps and no connecting line appears between distant strokes;
  - `isBlurStrokeCovered` skips a blur stroke whose every point is already covered by the existing blur mask after the last draw, creating no idle history entry.
- **Tests** (`tests/image-edit.test.mjs`): added 14 node tests covering EditState v2/op ids, stage geometry and rotation, client→normalized mapping, preview sizing, rotate→ops→crop coordinates, stroke threshold/normalization, >2000-point stroke preservation, StackBlur homogeneous/alpha/edge smoothing, blur working-size/radius parameters, blur op merging and covered-stroke detection.
- **Verification:** `pnpm test` 192/192 and `npx tsc --noEmit` pass. Manual QA matrix (iOS Safari/WKWebView, Android WebView, desktop browsers, long strokes, 12+ MP blur memory) remains pending.

### Fixed — Documents and legacy photo files routing

- **Explicit document flag** (`lib/files.ts`, `hooks/echo/types.ts`, `lib/image-edit.ts`, `components/echo/app/chat-input.tsx`, `components/echo/app/attachment-sheet.tsx`, `components/echo/app/media-preview-modal.tsx`, `components/echo/app/chat-area.tsx`):
  - added `asDocument?: boolean` to `FileMeta`, `FilePayload`, `PendingMedia`, offline queue serialization and `EditedMediaItem`;
  - desktop hidden file input («Файл без сжатия»), mobile File-tab non-media files and the editor's «Отправить как файл» action now explicitly send `asDocument: true`; `chat-area.onSendFile` carries the flag into optimistic messages, final `content`, offline retry and the pending queue;
  - `messagePreview()` shows `📎 name` / `📎 Файл` for documents even with an image MIME.
- **Safe attachment routing** (`lib/image-attachment.ts`, `components/echo/app/image-bubble.tsx`, `components/echo/app/secure-image.tsx`, `components/echo/app/message-bubble.tsx`):
  - `getImageAttachment()` no longer infers photos from MIME alone: `type:"file"` opens `ImageBubble` only with explicit `mediaKind === "image"`, an image MIME and no `asDocument`; legacy `type:"image"` is unchanged;
  - old `file` + `image/*` messages without `mediaKind` fall back to `FileBubble` with name/size/download intact;
  - file-backed `ImageBubble` shows an embedded file fallback (name, size, «Открыть файл») instead of a blank scene when decoding/loading finally fails.
- **Forwarding** (`lib/forward-message.ts`, `lib/forward.ts`): forwarded files keep `asDocument`, `mediaKind` and media dimensions/quality so routing does not change after forwarding.
- **Tests** (`tests/image-attachment.test.mjs`, `tests/network-queue.test.mjs`, `tests/stubs/tauri-*.mjs`, `tests/stubs/tus.mjs`): getImageAttachment matrix (legacy file+image, mediaKind image/video, asDocument priority, MIME mismatch, legacy type image), makeFileMeta/parseFileMeta round-trip, messagePreview document output, and queue serialization preserving `asDocument`.
- **Verification:** `pnpm test` 178/178 and `npx tsc --noEmit` pass.

### Fixed — Shared emoji picker in media preview caption

- **Caption picker** (`components/echo/app/media-preview-modal.tsx`, `components/echo/app/media-picker.tsx`): replaced the hardcoded 16-emoji grid with the shared `MediaPicker`, rendered through a `createPortal` fixed popover (340×420 on desktop, clamped to the viewport on mobile) so it is not clipped by the modal's `overflow-hidden`;
  - added an optional `tabs` prop to `MediaPicker` (defaults to Emoji/Stickers/GIFs; the caption picker requests Emoji only and hides the tab bar when a single tab is available);
  - the picker stays open across insertions, remembers the last textarea selection on select/keyup/blur, inserts at the cursor/replaces the selection via `lib/media-caption.ts`, restores focus and caret position, and respects the 1024-character limit without splitting surrogate pairs;
  - closes on Escape, outside pointer-down and Android back before closing the editor tool/modal, and repositions on window/visual viewport resize.
- **Pure helpers & tests** (`lib/media-caption.ts`, `lib/anchored-popover.ts`, `lib/media-picker-tabs.ts`, `tests/media-caption.test.mjs`): 11 node tests cover cursor insertion, selection replacement, max-length/surrogate safety, popover anchoring/clamping/fallback below, and tab normalization.
- **Verification:** `pnpm test` 169/169 and `npx tsc --noEmit` pass.

### Added — Photo editor Stage 4: iOS PhotoKit gallery bridge

- **Swift PhotoKit bridge** (`src-tauri/gen/apple/Sources/app/EchoMediaGallery.swift`):
  - exported C-ABI `echo_media_list(limit, offset)`, `echo_media_read(id)`, `echo_media_request_permission()`, `echo_media_present_limited_picker()` and `echo_media_free_json(ptr)` returning `strdup`-allocated JSON envelopes (`{"ok":true,"data":…}` / `{"ok":false,"error":{code,message}}`);
  - authorization via `PHPhotoLibrary.authorizationStatus(for: .readWrite)` / `requestAuthorization(for: .readWrite)` with a 60 s semaphore wait on the calling background thread and mapping `.authorized → granted`, `.limited → limited`, `.denied → denied`, `.restricted → restricted`, `.notDetermined → prompt`; repeated permission request presents `presentLimitedLibraryPicker` on the main thread for `limited` (waiting for dismissal on iOS 15+) and opens app settings for `denied`;
  - `PHAsset.fetchAssets` with image+video predicate and `creationDate DESC`, lazy `offset..<end` slicing of `PHFetchResult`, `hasMore`/`nextOffset`, DTO validation (`width/height >= 1`, skip invalid rows, ms timestamps, video-only `durationMs`);
  - 256×256 JPEG (q 0.72) thumbnails through `PHImageManager.requestImage` (`fastFormat`, `resizeMode = .exact`, network access allowed) on background queues, `DispatchGroup` with a 4 s per-page budget, shared 1×1 PNG placeholder, and a thread-safe `NSCache` (300 entries) keyed by `localIdentifier|modificationDate` with memory-warning cleanup;
  - `read_media_asset`: images via `requestImageDataAndOrientation` (30 s timeout, 24 MiB `too_large` cap) with MIME from `UTType`/resource UTI and resource `originalFilename`; videos via `PHAssetResourceManager.writeData` into `AppCache/echo-media-pick/<sha1(id)>.<ext>` (60 s timeout, atomic `.tmp` move, `dataBase64: null`, `cachedPath`); validates the `ios:` prefix, maps missing assets to `not_found` and unauthorized states to `permission_denied`/`permission_restricted`.
- **Rust iOS module** (`src-tauri/src/media_gallery.rs`): replaced the Stage 3 `unsupported` stub with `extern "C"` bindings, `spawn_blocking` calls with 75 s timeouts, `CString`/`CStr` conversion, `parse_envelope` decoding, unconditional pointer release via `echo_media_free_json`, and `nullptr → native_error`.
- **iOS project & Info.plist** (`gen/apple/project.yml`, `gen/apple/app.xcodeproj/project.pbxproj`, `gen/apple/app_iOS/Info.plist`, `src-tauri/Info.ios.plist`):
  - registered `EchoMediaGallery.swift` in the `app_iOS` target and linked `Photos`, `PhotosUI`, `UniformTypeIdentifiers` and `CryptoKit` frameworks;
  - added `NSPhotoLibraryUsageDescription` and `PHPhotoLibraryPreventAutomaticLimitedAccessAlert = true` to both plists.
- **Frontend switch** (`lib/gallery.ts`): native gallery provider now enables on the iOS Tauri runtime (iPhone/iPad/iPod UA plus iPadOS `Macintosh` + touch detection), matching Android; desktop/web/old builds still use the fallback provider.
- **Verification:** Swift typecheck/compile against the iOS SDK (all C symbols exported), `cargo test` 39/39, `cargo check --target aarch64-apple-ios --lib`, `cargo check --target aarch64-linux-android --lib`, `pnpm test` 158/158 and `npx tsc --noEmit` pass. On-device iOS QA (iOS 15/17+, limited access and iCloud-only assets) remains pending.

### Added — Photo editor Stage 3: Android MediaStore gallery bridge

- **Native gallery commands** (`src-tauri/src/media_gallery.rs`, `src-tauri/src/lib.rs`):
  - registered `list_recent_media(limit, offset)`, `read_media_asset(id)` and `request_media_permission()` with the spec DTOs (`MediaAsset`, `MediaPage`, `MediaAssetContent`, `GalleryError`, `PermissionState`);
  - clamped `limit` to `1..=100` (default 30) and `offset` to `u32::MAX / 2`; parsed Kotlin JSON envelopes (`{"ok":true,"data":…}` / `{"ok":false,"error":{code,message}}`) with error-code normalisation;
  - Android JNI facade takes `JavaVM` + `GlobalRef` on the UI thread via `with_webview`/`jni_handle().exec` and calls `MainActivity` methods on a blocking thread with 15 s handle / 75 s call timeouts; iOS returns `unsupported` until Stage 4, desktop/other platforms also return `unsupported`; 11 Rust unit tests.
- **MediaStore implementation** (`src-tauri/gen/android/app/src/main/java/com/theravanz/echo_tauri/media/EchoMediaStore.kt`):
  - permission matrix (API 33+: `READ_MEDIA_IMAGES` + `READ_MEDIA_VIDEO`; API 34+: `READ_MEDIA_VISUAL_USER_SELECTED` → `limited`; API ≤32: `READ_EXTERNAL_STORAGE`), persisted state, system request on the UI thread with a 60 s timeout and fallback to app settings after permanent denial;
  - queries photos/videos (`media_type = 1 OR media_type = 3`, `_size > 0`) sorted by `DATE_ADDED DESC, _ID DESC` with `limit + 1` pagination (query args on API 30+, legacy `LIMIT/OFFSET` otherwise); normalises dimensions for EXIF orientations 90°/270° and skips rows with unresolved dimensions;
  - 256×256 JPEG thumbnails on a worker pool with LRU caches and the shared 1×1 `#27272a` PNG placeholder; `read_media_asset` returns base64 images (24 MiB `too_large` cap) or atomically copies video into `cacheDir/echo-media-pick/<sha1>.<ext>`; stale cache entries older than 24 h are cleaned in the background.
- **Android integration** (`MainActivity.kt`, `AndroidManifest.xml`):
  - added JNI entry points `echoMediaList`, `echoMediaRead`, `echoMediaRequestPermission`, forwarded `onRequestPermissionsResult`, initialised `EchoMediaStore` in `onCreate`, and declared `READ_MEDIA_VISUAL_USER_SELECTED`.
- **Frontend switch** (`lib/gallery.ts`, `hooks/echo/use-media-drafts.ts`):
  - native provider is selected only in the Android Tauri runtime; iOS/desktop stay on the fallback provider; a missing command (`unsupported`, e.g. OTA mismatch) falls back automatically; unified placeholder thumbnail, `GalleryError` mapping and `galleryErrorUiMessage`, 20 s first-page cache invalidation after `read_media_asset`, and `getGalleryProviderForAsset` so `local:*` assets are always read from memory;
  - `read_media_asset` results are materialised into `File`s (base64 images, or video read from AppCache and removed afterwards).
- **Tests:** added `EchoMediaStoreTest.kt` (9 Kotlin unit tests: id parse/build, query args, EXIF orientation swap, `has_more` from `limit + 1`).
- **Verification:** `cargo test` 39/39, `cargo check --target aarch64-linux-android --lib`, `cargo check --target aarch64-apple-ios --lib`, `./gradlew :app:testUniversalDebugUnitTest` (9/9), `pnpm test` 158/158 and `npx tsc --noEmit` pass. On-device QA (permission states, pagination, thumbnails, original reads on API 29–34) remains pending.

### Added — Photo editor Stage 2: AttachmentSheet, attachment menu, drag&drop/paste and draft pipeline

- **Media draft primitives** (`lib/media-drafts.ts`, `tests/media-drafts.test.mjs`):
  - added shared `FILE_MIME_BY_EXT`/`inferMimeFromName`/`resolveFileMime`/`isMediaMime`, `partitionMediaFiles`, `appendDrafts` (order preserved, dedupe by `assetId`, 10-item cap, returns rejected/skipped without mutating input), `removeDraftById`, `getSelectionNumber` and `normalizeSelectionIds`; 9 node tests.
- **Gallery contract and fallback provider** (`lib/gallery.ts`, `hooks/echo/use-recent-media.ts`):
  - defined `GalleryProvider`, `MediaAsset`, `MediaPage`, `MediaAssetContent`, `GalleryError` and the in-memory fallback gallery (`local:*` ids, blob thumbnails, `addFallbackGalleryFiles`/`getFallbackMediaFile`/`clearFallbackGallery`), 20 s first-page cache and `normalizeGalleryError`;
  - `useRecentMedia` implements 30-item infinite pagination, dedupe by id, `hasMore`/`nextOffset`, permission/error state and automatic fallback on `unsupported`.
- **Draft store and input hooks** (`hooks/echo/use-media-drafts.ts`, `hooks/echo/use-image-paste.ts`):
  - `useMediaDrafts` keeps a single ordered draft list for the sheet, menu, drag&drop, paste and `MediaPreviewModal`, measuring image/video dimensions and `editable` per file; `addFromAssetIds` reads originals via `read_media_asset`, handles the 10-item limit and `assetId` dedupe;
  - `useImagePaste` captures image files from desktop Cmd/Ctrl+V.
- **Attachment UI** (`components/echo/app/attachment-sheet.tsx`, `attachment-menu.tsx`, `components/echo/app/chat-input.tsx`):
  - mobile (<768 px) paperclip opens a bottom sheet with Gallery/File tabs, camera tile, thumbnail grid with 1..10 selection badges, “Далее (N)”, infinite scroll, permission prompt/limited/denied/restricted states and fallback file picker CTA; media from the File tab goes to drafts, other files are sent unchanged;
  - desktop paperclip opens a compact menu on hover/click with «Фото или видео» (image/video picker → drafts) and «Файл без сжатия»; `onImageSelected` was replaced by `onMediaFilesSelected`/`onOpenAttachmentSheet`.
- **Chat and modal integration** (`components/echo/app/chat-area.tsx`, `media-preview-modal.tsx`, `hooks/echo/use-file-dragdrop.ts`):
  - all inputs (menu, drag&drop, paste, sheet, camera) route through `routeIncomingFiles` into the shared draft store and open `MediaPreviewModal` with the target chat preserved; async results are discarded if the sheet/modal was closed meanwhile;
  - `MediaPreviewModal` accepts extra photos via HTML5 drag&drop and the Tauri drag overlay, registers an Android back layer (`media-preview-modal`) closing menu/emoji/tool first, and reports removed drafts to the store;
  - `useFileDragDrop` detects drops over the open modal (`overModal`), uses the shared extension→MIME table and drops verbose debug logging.
- **Verification:** `pnpm test` 158/158 (including 9 Stage 2 tests) and `npx tsc --noEmit` pass; device QA for the sheet, scrolling and selection remains pending.

### Added — Photo editor Stage 1: adaptive ImageBubble, secure attachment loader and canvas editor

- **Extended file metadata** (`lib/files.ts`, `hooks/echo/types.ts`):
  - added optional `width`, `height`, `caption`, `durationMs`, `edited`, `quality` and `mediaKind` to `FileMeta`/`FilePayload`; `makeFileMeta`, `buildFileMeta` and `parseFileMeta` pass them through before encryption, and `PendingMessage` carries them into the offline queue;
  - exported shared `downloadFileBytes` for attachment loading.
- **Pure media logic and tests** (`lib/media-geometry.ts`, `lib/image-edit.ts`, `lib/image-attachment.ts`, `lib/media-dimensions.ts`, `lib/media-drafts.ts`, `tests/media-geometry.test.mjs`, `tests/image-edit.test.mjs`):
  - adaptive bubble geometry (`fit` up to 420×480, `tall` cover with `50% 0%` for `h/w > 2.5`, minimum width floor 120 for small originals), rotation/crop/output size math, progressive downgrade steps and image-attachment parsing for `type:"file"` + `image/*` and legacy `type:"image"`;
  - node tests cover geometry boundaries and edit calculations (24 new cases).
- **Encrypted attachment loader** (`hooks/echo/use-secure-media.ts`):
  - added `loadAttachmentImageUrl`/`useAttachmentImageUrl` with attachment-aware cache keys (`path#nonce#v`), LRU (24 entries / 96 MB), single-flight deduplication, concurrency limit 2, retry on `online` and cleanup on account switch.
- **SecureImage and media rendering** (`components/echo/app/secure-image.tsx`, `image-bubble.tsx`, `media-lightbox.tsx`, `message-bubble.tsx`):
  - `SecureImage` accepts attachment metadata, `onLoad`/`onDecoded`, `fetchPriority`, `style` and retries blob errors once;
  - routed image attachments and legacy `type:"image"` to `ImageBubble` with adaptive aspect-ratio geometry, no-CLS dimension caching, caption block with inline footer, time/status badge, upload/paused/error overlays and forwarded/reply headers; removed the dead local `ImageBubble`; `MediaLightbox` adds full-screen fit/1:1, zoom, pan, Esc/backdrop/swipe close;
  - removed `"image"` from the shared media flag so photos get their own bubble composition, and limited `content-visibility` rows to text messages (`app/globals.css`).
- **Canvas editor and preview modal** (`lib/image-edit-canvas.ts`, `media-editor/editor-stage.tsx`, `crop-layer.tsx`, `brush-layer.tsx`, `media-preview-modal.tsx`):
  - decode → rotate → crop → draw/blur → resize (SD 1600 / HD 2560 / original cap 4096, never upscaling) → WebP encode with JPEG/PNG fallback → dimension verification → five downgrade steps (SD, quality 0.8/0.72/0.64, max side 1280) when over 10 MB; GIF without edits stays byte-for-byte;
  - desktop centered modal and mobile fullscreen shell with Crop/Rotate, Draw/Blur, Undo, SD/HD/original, caption up to 1024 chars with emoji picker, draft deletion, filmstrip/swipe navigation and “Отправить как файл”.
- **Chat integration** (`components/echo/app/chat-area.tsx`, `chat-input.tsx`, `lib/utils.ts`):
  - temporary Stage 1 hook: choosing an `image/*` file from the paperclip opens the editor (drop/paste interception stays for Stage 2); edited results are sent as encrypted `type:"file"` messages with dimensions/caption/quality/edited metadata, optimistic local previews and outbox meta preservation;
  - chat list previews show photo captions or “🖼 Фото”/“🎬 Видео”.
- **Verification:** `npx tsc --noEmit` passes; `pnpm test` passes 149/149 (including the new tests). Manual device/WebView scenarios remain pending.

### Fixed — Messaging v2 reads and Tauri LogBridge

- Disabled direct `messages` table reads from chat history and chat-list fallback/dual-read paths while messaging v2 reads are enabled. RPC errors no longer trigger a legacy SELECT; an empty `list_chats` response is treated as an empty v2 result.
- Added a regression assertion for the empty `list_chats` behavior.
- Guarded LogBridge installation to Tauri WebViews and made plugin-log delivery failures silent and recursion-safe. The default capability already includes `log:default`.

### Added — Messaging Stage 4 load-test and rollout runbook

- Added k6 HTTP history/list/send, sharded WebSocket capacity, reconnect, and hint diagnostic scenarios plus pgbench RPC scripts under `echo-messaging-service/loadtest/`.
- Documented synthetic staging setup, 5% → 25% → 100% release-cohort rollout, flag rollback, SLO collection, and legacy retirement gates in the gateway README/loadtest runbook.
- Execution is pending: local Docker/k6/pgbench/psql and staging access are unavailable. No SLO, soak, live rollout, rollback, or two-week stabilization result is claimed; legacy paths remain available.


### Changed — Reliable per-item messaging queue, offline group voice and server push worker (Phase 6, Stage 3 scope)

- **Per-item SQLCipher queue** (`hooks/echo/use-network-queue.ts`, `hooks/echo/chat-cache.ts`, `hooks/echo/types.ts`):
  - each pending message is stored as its own key (`echo_queue_${uid}:item:${encodeURIComponent(id)}`) instead of one JSON blob; the legacy blob is read only for migration and deleted via `cacheDeleteBounded` after all per-item writes succeed;
  - dedup uses `sender_id + client_message_id` only (content fallback removed; a duplicate is detected before media upload), `client_message_id` is generated once at enqueue time and persisted;
  - retryable failures use exponential backoff with equal jitter (`queueBackoffDelayMs`, `attempts`/`next_attempt_at`); permanent errors drop the item with a toast;
  - DM and group media are uploaded from the outbox ciphertext to the bucket matching `type` (`voice`/`file`) using `media.remotePath` (including group `g_<groupId>` paths);
  - `cacheSetBounded` now returns a boolean confirming persistence, and `cacheDelete`/`cacheDeleteBounded` were added.
- **Offline group voice** (`hooks/echo/use-messages.ts`, `lib/group-upload.ts`):
  - the group branch of `handleSendVoice` now encrypts locally (`encryptGroupBytes`), writes ciphertext to the outbox (`putOutboxBlob`) and enqueues a `PendingMessage` with `GroupMediaMeta` (`v:3`, `enc:'group'`) and `media`, instead of uploading immediately;
  - removed the client `send-message-push` invocation from `use-messages.ts` and `use-network-queue.ts` (the Edge Function stays as legacy).
- **Push worker** (`echo-messaging-service`, see its own changelog): reads `message_outbox` insert events, skips online recipients via Redis presence, coalesces per recipient/chat and respects `chat_members.last_read_seq`.
- **Tests** (`tests/network-queue.test.mjs`, `tests/stubs/*`): added queue keys/migration/retry/dedup/media upload tests, group media meta checks and static invariants for removed push calls and the group voice queue path. `pnpm test` (124/124) and `npx tsc --noEmit` pass; staging/device smoke remains pending.

### Added — Strict unique post views: DB migration and shared client tracker

- **DB migration** (`supabase/migrations/0030_channel_post_views.sql`):
  - added `public.channel_post_views` (HASH-partitioned by `post_id` ×16, PK `(post_id, user_id)`), RLS enabled, grants only to `service_role`, cascade FKs to `channel_posts`/`auth.users`, and user/channel view-history indexes.
- **Shared view tracker** (`lib/channel-view-tracker.ts`):
  - added account-scoped view claims with SQLCipher persistence under `echo_channel_views_v1_{userId}` and an LRU cap of 2000 post IDs; anonymous views remain memory-only;
  - added a shared per-account batch queue: 400 ms debounce, 5 s minimum flush interval, immediate flush at 20 items, keepalive sends, rollback via `release` on failed sends, and timer cleanup/flush on `pagehide`, `beforeunload`, and hidden `visibilitychange`.
- **Channel view** (`components/echo/app/channel-view.tsx`):
  - replaced the per-mount `viewedRef` and immediate `postEvent("view")` calls with the shared tracker, requiring 60% visibility for 1 s; timers are cleared on scroll-out, unmount, account switch, and pagehide/hidden visibility.
- **Feed signals** (`hooks/echo/use-feed-signals.ts`):
  - routed `view` through the shared tracker (synced with card state and account changes), kept dwell/hide/other signals on the existing queue, and flushed views on tab switch, unmount, and pagehide.
- **Batch events API** (`lib/channel-api.ts`):
  - `postEventsBatch` now returns `{ ok, failed }`, sends `POST /v1/events/batch` as a single request, and falls back to per-event requests on 404/405.
- **Tests** (`tests/channel-view-tracker.test.mjs`, `tests/helpers/test-hooks.mjs`):
  - covered claim deduplication, account isolation and anonymous non-persistence, hydration with LRU eviction, success/failure persistence, debounce/min-interval/max-20 flush behavior, pagehide/visibility flush, and batch fallback;
  - verified with `npx tsc --noEmit`, `pnpm test` (78/78), and `pnpm build`.
- **OTA:** committed web bundle metadata `0.3.4-ota.19` (`ota-version.json`, sequence 19).

### Fixed
- **Realtime:** устранена бесконечная петля переподписки при статусе `CLOSED` (исправлена ошибка `SocketJoinRateLimitReached` в Supabase Realtime).

### Changed — Channel profile panel wired into app page (Phase 4–5)

- **App integration** (`app/app/page.tsx`, `components/echo/app/channel-profile-panel.tsx`):
  - switched the right-panel channel profile to the new `ChannelProfilePanel` from `components/echo/app/channel-profile`; the legacy file is now a thin re-export;
  - passed `viewerId`, `onChannelUpdated` (`setSelectedChannel` + `applyChannel` to refresh both `ChannelView` and the sidebar entry), and `onChannelDeleted` (`setSelectedChannel(null)`, `setRightPanel(null)`, `removeChannel`, `refreshChannels`);
  - the panel works inside `RightPanelShell` across `three-columns`, `sidebar-profile`, `single-profile`, and mobile overlay without owning its width;
  - verified with `npx tsc --noEmit`, `pnpm test` (68/68), and `pnpm build`; `npm run lint` remains unavailable because `eslint` is not installed in the project dependencies.

### Added — Channel profile module: hooks, gallery, moderation UI (Phase 2–3)

- **Utilities and types** (`components/echo/app/channel-profile/lib/channel-profile-utils.ts`):
  - added `plural`, `formatSubscribers`, `formatPosts` with Russian declension and thousands grouping, `channelShareUrl` via `appUrl`, deterministic `channelBgPreset`, `extractGallery` (media/files/links with URL dedupe and deleted-post filtering), `fileLabel`, `hostOf`, `formatShortDate`, and `channelErrorMessage` (including `banned_from_channel` → «Вы забанены в этом канале»);
  - added shared types `ChannelPanelScreen`, `ChannelDraftState`, `ChannelTab`.
- **Hooks** (`hooks/echo/use-channel-role.ts`, `use-channel-gallery.ts`, `use-channel-subscribers.ts`):
  - `useChannelRole` resolves `owner` from `channel.owner_id` and `admin`/`editor` from `channel_admins` (self-read), failing closed to `null` when offline or on error;
  - `useChannelGallery` hydrates from `echo_channel_posts_<id>` cache, loads `listPosts` in pages of 100 (`before_seq` up to 5 pages), skips network offline or when channels are not configured, and exposes extracted media/files/links;
  - `useChannelSubscribers` handles subscribers/bans lists with search and cursor pagination, `kick`/`ban`/`unban`, `busyId`, and `onCountChange(-1)` after kick/ban; disabled for non-managers.
- **Channels list** (`hooks/echo/use-channels.ts`):
  - added `applyChannel` (merges into an existing `MeChannel` only), `removeChannel`, `updateChannel`, `deleteChannel`, and exported `UpdateChannelPatch`.
- **Panel UI** (`components/echo/app/channel-profile/`):
  - added `ChannelProfilePanel` for `RightPanelShell` with floating back/edit buttons, collapsible banner (280 → 190 on scroll), 84px avatar header, subscriber/post counters, `@username` share pill, quick actions (mute, share, search, subscribe/unsubscribe), Media/Files/Links tabs, and owner/admin-only Subscribers tab;
  - added screens for channel editing (name, description, username copy, avatar, owner-only delete), avatar upload/removal via `uploadChannelAvatar` + PATCH with best-effort old-object cleanup, text editor with unsaved-changes confirmation, and client-side post search;
  - added `ConfirmNameDialog` with name-entry confirmation for channel deletion, `ScreenShell`/`SectionTitle`/`ScreenRow`, `ChannelAvatar`/`SubscriberAvatar`, and back-nav layers (`channel-profile-screen` 85, `channel-profile-dialog` 105, `channel-text-editor` 86, `channel-text-editor-confirm` 106);
  - panel accepts optional `viewerId`, `onChannelUpdated`, and `onChannelDeleted` props (wired into `app/app/page.tsx` in Phase 4).
- **Tests** (`tests/channel-profile-utils.test.mjs`):
  - cover declension edge cases (1/2/5/11/21/101/111), share URL, deterministic background preset, media/link extraction and dedupe, deleted posts, `hostOf`, and `fileLabel`.

### Changed — Adaptive three-column workspace layout

- **Layout model** (`lib/workspace-layout.ts`, `hooks/use-workspace-layout.ts`):
  - added pure `computeWorkspaceLayout()` with shared constants (`NAV_W = 80`, `SIDEBAR_MD = 350`, `SIDEBAR_LG = 390`, `CHAT_MIN = 440`, `PROFILE_MIN = 360`, `PROFILE_W = clamp(360px, 26vw, 400px)`) covering `mobile`, `single-chat`, `single-profile`, `sidebar-chat`, `sidebar-profile`, and `three-columns`;
  - added `useWorkspaceLayout()` that measures `#echo-app-root` via `ResizeObserver` + `useLayoutEffect` (first measurement before paint) and derives nav-rail/sidebar/chat/panel visibility and widths.
- **App shell** (`app/app/page.tsx`, `components/echo/app/app-nav-rail.tsx`, `components/echo/app/chat-sidebar.tsx`):
  - replaced `isRightPanelOpen` with a unified `rightPanel: RightPanelTarget | null` (`user`, `group`, `channel`, `media`) shared by chat, channel profile, and media picker;
  - sidebar/right-panel widths now come from the computed layout; removed structural `w-96`, `md:w-[350px]`, and `lg:w-[390px]`;
  - channel profile opens in the same right-panel slot, with a minimal `ChannelProfilePanel` (avatar, name, username, description, subscriber/post counters, subscribe/mute actions) and header/menu entry points;
  - media picker moved into the shared right-panel slot (`{kind: "media", chatId}`) with profile restoration on close.
- **Chat and panels** (`components/echo/app/chat-area.tsx`, `right-panel-shell.tsx`, `profile-view-panel.tsx`, `group-profile/group-profile-panel.tsx`, `chat-header.tsx`, `channel-view.tsx`, `feed-screen.tsx`):
  - added `RightPanelShell` for column/fill/mobile-overlay modes and shared animations;
  - chat is hidden with `hidden`/`inert`/`aria-hidden` in panel-only modes without unmounting, preserving drafts, scroll, and pickers; scroll/focus restore runs when it becomes visible again;
  - added desktop `showBack` support for `single-chat` in chat/channel headers and the feed screen; `ProfileViewPanel` now centers content in wide fill mode;
  - kept mobile `<768` overlay, edge-swipe, and tab-bar mechanics unchanged.
- **Tests** (`tests/workspace-layout.test.mjs`):
  - added threshold and invariant tests for 767/768, 789/790, 869/870, 1023/1024, 1269/1270, and 1279/1280, including `hasConversation` / `hasRightPanel` combinations.

### Fixed — Cold start, offline reload, and local identity

- **Startup frame** (`src-tauri/tauri.conf.json`, `app/layout.tsx`, `lib/startup-bg.ts`):
  - set the native window background to `#010105` (`oklch(0.08 0.02 280)`) and `theme: "Dark"`, added a critical inline `html, body` style, and used the same `STARTUP_BG` for the `/`, `/app`, and `/auth` shells; removed misleading `window.show()` calls.
- **Startup routing and loaders** (`app/page.tsx`, `app/app/page.tsx`, `app/auth/page.tsx`):
  - removed the full-screen purple `/app` Suspense fallback and replaced `useSearchParams` with a mount-time `?chat=` reader; `/` and `/app` bootstraps use `router.replace` and render only the dark shell (no startup spinner).
- **Local identity source** (`lib/db.ts`, `lib/supabase.ts`):
  - added `parseLocalSupabaseSession` / `readLocalSupabaseSession` for `sb-*-auth-token` storage (including chunked values) without calling `supabase.auth.getSession()`;
  - added `resolveLocalIdentity()` with precedence `activeUserId → local Supabase session → SQLCipher` and a distinct `error` result for IPC/SQLCipher timeouts, so uncertainty is never treated as “not authenticated”;
  - added explicit `activeUserId` persistence in localStorage and SQLCipher `secure_store` on login/session restore, cleared on explicit logout together with SQLCipher sessions;
  - when several `sb-*` sessions exist without an active id, SQLCipher’s latest session wins (or the latest `expires_at` outside Tauri).
- **Root bootstrap** (`app/page.tsx`):
  - deep-link lookup and local identity resolution run in parallel; a local `userId` routes to `/app` regardless of token expiry, `source: "none"` routes to `/auth`, and timeout/error shows a dark retry screen instead of a false logout.
- **`/app` initialization** (`app/app/page.tsx`):
  - identity is resolved locally first; `user` is built from the local Supabase session plus `getCachedProfile()` and set immediately, then `fetchChats(userId)` starts cache-first;
  - media-cache binding, profile-cache warming, token refresh, profile/device sync, and quarantine checks moved to background work after the first render;
  - removed `supabase.auth.getSession()` and automatic `/auth` redirects from init; only a confirmed local `none` redirects;
  - added an `uncertain` dark state with retry, a SQLCipher-only recovery attempt (`restoreSupabaseSessionFromPersisted`) on startup/reconnect, and an explicit “re-login required for network operations” banner without automatic redirect;
  - background network sync is skipped when `navigator.onLine === false`.
- **Manual session refresh** (`lib/db.ts`):
  - `ensureSessionFresh()` now reads the local storage snapshot instead of `auth.getSession()`, exits immediately offline, probes Supabase before refreshing, and only then calls `refreshSession()`;
  - added `createAuthTimeoutFetch()` passed to the Supabase client: it aborts only `/auth/v1/token` requests via `AbortController` (combining the caller signal) and leaves REST/storage/media fetches untouched;
  - failed refreshes preserve the local session (restoring auth-storage keys removed by auth-js on 400/401), never sign out or clear the cache; successful refreshes persist the rotated session to SQLCipher and `activeUserId`.
- **Tests** (`tests/local-identity.test.mjs`, `tests/session-refresh.test.mjs`):
  - cover session parsing (valid/expired/malformed/chunked), active-id precedence, multiple sessions, SQLCipher fallback, timeout vs. `none`, logout cleanup, refresh offline/probe/failure paths, and auth-fetch timeout scope.

### Added — Shield Media v2 rollout documentation and environment template

- **Rollout guide** (`docs/shield-media-v2-rollout.md`):
  - documents component layout, key invariants, step-by-step rollout order (schema → wrap keys → Edge Functions → dual-read client → enable v2 write → background/lazy v1 migration → cutover blocking v1 writes), cleanup scheduling, post-deploy SQL checks, automated test coverage, and manual acceptance scenarios for profiles, groups, offline/error states, legacy v1, cutover, key rotation, and cleanup;
  - records residual risks (group text metadata version race and cache eviction reload behavior).
- **Environment template** (`.env.example`):
  - documents `MEDIA_WRAP_KEYS` for private wrap keys and `MEDIA_CLEANUP_SECRET` for authorizing the `media-cleanup` function.

### Added — Shield Media v2 automated test suite

- **Node test runner** (`package.json` `npm test`, `tests/`):
  - `tests/media-v2.test.mjs`: v2 client encryption/decryption calls, one-time key release and one-refresh 401 handling, 403 denial, stale release responses, AAD/header mismatch → `stale`, corrupted ciphertext/SHA-256 → `corrupted`, and legacy v1 independence;
  - `tests/avatar-service.test.mjs`: metadata normalization/row mapping, full profile and group upload flows (including group sealed metadata), immutable no-upsert uploads and cache-control, error mapping, commit mismatch rejection, encryption failure short-circuit, and legacy recovery without ciphertext URL fallback;
  - `tests/secure-media-cache.test.mjs`: v3 cache keying and record fields, SHA-256/version/path validation, old-prefix isolation, version-scoped and full invalidation with blob URL revocation, account switch cleanup, offline behavior, corrupted single retry, expired signed-URL retry, and 403 denial;
  - `tests/secure-media-hook.test.mjs`: `useAvatarMediaV2` state reset/reload on invalidation and account switch, offline → online retry, and dropping stale in-flight results;
  - `tests/profile-cache-version.test.mjs`: profile cache version monotonicity and atomic `avatar_media` derivation;
  - `tests/helpers` and `tests/stubs` provide Node-only stubs for Tauri IPC, Supabase, SQLCipher cache, and a minimal React hook runtime.
- **Rust tests** remain in `src-tauri/src/media.rs` (`cargo test --lib media::tests`).

### Added — Version-safe avatar synchronization across caches and Realtime

- **Profile cache** (`hooks/echo/profile-cache.ts`):
  - profiles persist and derive `avatar_media` from v2 row columns; `rememberProfile` and hydration never roll back avatar fields when an incoming response/event has a lower `avatar_version` (other fields still merge);
  - equal/newer versions replace all avatar fields atomically so stale derived `avatar_media` from a previous version cannot survive; added `getKnownProfileIds` for version reconciliation.
- **Shared/viewed profile sync** (`hooks/echo/use-profile-details.ts`):
  - always synchronizes the shared profile cache with the viewed-profile cache and adopts newer avatar metadata from the shared cache;
  - listens for stale-avatar events, force-rechecks the DB row, and ignores network responses with an older avatar version.
- **Realtime synchronization** (`hooks/echo/use-realtime.ts`):
  - subscribes to the `media:avatars` broadcast channel; the `version` event carries only `{ scope, id, version }` and triggers cache invalidation plus a fresh RLS-scoped row read for profiles (and group metadata refresh for groups);
  - reconciles avatar versions on window focus, network reconnect, Realtime `SUBSCRIBED`, and periodic force-reconnect; skips stale versions and avoids duplicate loops via `notifiedOnly` stale events;
  - handles `profiles` updates, `groups` updates/deletes, and `group_members`/`group_key_mailbox` changes by invalidating stale group/profile media caches; access tokens are read through refs to avoid stale closures.
- **App shell integration** (`app/app/page.tsx`):
  - own profile updates merge avatar fields version-safely, mirror them into `user_metadata`, update the shared cache, and invalidate old media versions;
  - binds the media cache to the signed-in account on startup/offline boot and primes profile/cache before first render;
  - `mergeChatPatch` protects chat avatar fields from stale/legacy rollback and clears inherited v2 fields on version transitions; chat/profile list updates propagate v2 metadata into selected chat, call payloads, and FCM/PeerAvatar inputs;
  - local group/profile commits persist chat snapshots via `persistChatsSnapshot` and update all screens from authoritative server metadata.

### Added — Shield Media v2 avatar metadata in call signaling

- **Call signaling and incoming-call UI** (`hooks/echo/use-webrtc-call.ts`, `components/echo/app/CallOverlay.tsx`):
  - SDP offers/restarts and call payloads now carry optional `caller_avatar_media` / `peerAvatarMedia` alongside legacy avatar fields;
  - incoming calls parse v2 metadata from the payload, fall back to the selected chat's metadata when the caller matches, and otherwise fetch the caller's current media metadata once by profile id (ignoring older versions);
  - `PeerAvatar` renders v2 avatars through `SecureAvatar` using the `media` prop, so foreign legacy v1 avatars are not decrypted with the callee's key.
- **Push and Android bridge** (`supabase/functions/send-call-push/index.ts`, `src-tauri/gen/android/.../EchoFirebaseService.kt`, `MainActivity.kt`):
  - the push Edge Function serializes `caller_avatar_media` to a JSON string for FCM data payloads;
  - Android forwards `caller_avatar_media` from FCM intents to the WebView alongside existing legacy avatar fields.

### Added — Shield Media v2 for group avatars and encrypted metadata

- **Group crypto and metadata** (`lib/groups.ts`):
  - group creation now publishes the initial avatar through `uploadAvatarV2` after creation (the signed metadata blob is sealed in `prepareGroupCommit`);
  - `updateGroupMetadata` separates plain text edits from avatar commits: changing an avatar runs begin → v2 encrypt → upload → register key → commit, while `commit_avatar_update` atomically swaps the group's encrypted metadata blob with the new immutable path/nonce/MIME/format/version;
  - text-only edits re-read the latest `groups` row and decrypt fresh metadata before writing, merge only fields not explicitly changed (`nameExplicit`/`bioExplicit`), and pass `p_expected_avatar_version` so parallel avatar changes fail with a clear "avatar changed on another device" message;
  - old v1 group avatars are lazily migrated by an owner/admin when the old key is available; otherwise text edits preserve the legacy avatar without overwriting newer v2 pointers;
  - `group_update_metadata` now supports `p_v2` and returns explicit "update required" errors to old clients after cutover.
- **Group UI and metadata propagation** (`components/echo/app/group-profile/group-profile-panel.tsx`, `group-profile-utils.ts`, `group-avatar.tsx`, `screens/add-members-screen.tsx`, `group-create-modal.tsx`, `hooks/echo/use-chat-list.ts`, `use-group-members.ts`, `use-group-senders.ts`):
  - group profile panel passes explicit-field flags and avatar MIME/media to `updateGroupMetadata`, applies version-safe server results (ignoring older versions), and hydrates draft avatar from v2 metadata;
  - `readGroupMeta` and group chat loading derive `avatar_media` from group rows with `avatarMetaFromGroupRow`;
  - member/sender lists and group avatars forward v2 `media` to `SecureAvatar`;
  - added `persistChatsSnapshot` to persist local chat/group updates into SQLCipher.

### Changed — Profile editor separates text saving from v2 avatar publishing

- **`components/echo/app/profile-edit-panel.tsx`**:
  - text/profile fields are saved to `profiles` independently from the avatar, so an avatar upload failure no longer reverts a successful name/bio/username change, and a successful upload cannot remain uncommitted;
  - avatar changes run through the unified `uploadAvatarV2` pipeline (compress → draft → v2 encrypt → immutable upload → register key → commit) and apply only authoritative server metadata to the draft and parent (`onSaved`);
  - on avatar failure the editor keeps the saved text, shows a distinct toast, and stays open so the user can retry the avatar;
  - added lazy owner migration for legacy v1/unencrypted avatars: when the old key is available the image is recovered, republished as v2, and the draft/cache are updated; otherwise the editor shows a hint to pick a new file;
  - `ProfileViewer` and avatar picker render v2 `media` (and own legacy v1 via `allowLegacyV1`), including draft metadata while editing;
  - `settings/views/profile-view.tsx` maps row/`user_metadata` avatar fields into `EditableProfile` and forwards the full patch (including v2 fields) to `onUpdateUser`.

### Added — Shield Media v2 avatar rendering and legacy v1 isolation

- **`SecureImage` / `SecureAvatar`** (`components/echo/app/secure-image.tsx`, `secure-avatar.tsx`):
  - `SecureAvatar` accepts v2 `media` metadata and renders it through `useAvatarMediaV2` only, without falling back to a legacy path or URL; exposes `data-media-status`/`title` for loading, denied, offline, and corrupted states;
  - legacy v1 avatars (`path` + `nonce`) require explicit `allowLegacyV1` (own profile/migration); a foreign v1 avatar immediately shows the fallback and never tries to decrypt with the viewer's key;
  - unencrypted legacy avatars from the private bucket continue to load through signed URLs; expired signed URLs invalidate the cache and retry once.
- **Avatar metadata propagation** (`hooks/echo/types.ts`, `components/echo/app/chat-header.tsx`, `chat-sidebar.tsx`, `forward-chat-picker.tsx`, `channel-view.tsx`, `message-bubble.tsx`, `chat-area.tsx`, `profile-view-panel.tsx`, `app/p/PublicProfilePage.tsx`):
  - `UserProfile`, `Chat`, `GroupMember`, and `GroupSenderProfile` carry `avatar_version`, `avatar_media_id`, `avatar_key_id`, `avatar_format`, and derived `avatar_media`;
  - chat header/sidebar, forward picker, mention cards, profile panels, public profile, and channel views pass `media` to `SecureAvatar`;
  - `ProfileViewPanel` receives `isOwn` so only the owner can decrypt their own legacy v1 avatar;
  - `SecureAvatar` bucket defaults to `avatars`, removing repeated bucket plumbing.

### Added — Unified Shield Media v2 avatar upload service

- **`lib/avatar-service.ts`**:
  - single upload pipeline for profiles and groups: normalize meta → `begin_avatar_update` → v2 encrypt → put ciphertext as a new immutable object (`cacheControl: 31536000`, no upsert; signed upload URL with direct-upload fallback) → `register-media-key` → `commit_avatar_update`;
  - group commits accept a `prepareGroupCommit` callback that seals fresh group metadata with the new immutable path/nonce before the transactional RPC;
  - validates authoritative commit metadata (version/mediaId/keyId/path/nonce) and only then invalidates older cached versions via `invalidateAvatarMediaCache(scope, target, version)`;
  - `normalizeAvatarMediaMeta`, `avatarMetaFromProfileRow`, `avatarMetaFromGroupRow` derive v2 metadata from server rows and keep v1/legacy rows distinct;
  - `fetchAvatarMediaMeta` refreshes metadata on demand; `avatarErrorMessage` maps permission, cutover, stale-draft, wrap-key, and storage failures to user-facing messages;
  - `recoverLegacyAvatarBlob` reads own legacy v1 avatars only through secure decryption and unencrypted legacy objects through signed URLs fetched with `no-store`; encrypted v1 never falls back to the raw `src` URL.

### Added — Shield Media v2: client media API and per-account v3 cache

- **Client media layer** (`lib/media.ts`):
  - added `encryptMediaV2`, `decryptMediaV2` (one-time key request → `release-media-key` → Rust decrypt), `createMediaKeyRequest`, `cancelMediaKeyRequest`, `sha256Hex`, and typed `MediaV2Error` kinds (`auth`, `denied`, `stale`, `corrupted`, `network`);
  - session expiry during key release triggers exactly one session refresh and retry; a second 401 fails as `auth`; 403/404 and metadata mismatches fail without retrying or decrypting;
  - v2 operations are independent of the legacy E2EE seed; existing v1 helpers are marked as legacy read/migration only.
- **Shield Media v3 media cache and hooks** (`hooks/echo/use-secure-media.ts`, `hooks/echo/chat-cache.ts`):
  - cache entries are keyed by `mediaId/keyId` under the new `echo_media_blob_v3:` prefix and store scope, owner, version, path, nonce, MIME, algorithm, SHA-256 of decrypted bytes, and `accountId`; old `echo_media_blob_v1:` keys are never read and no path-only fallback is used;
  - persisted entries are re-verified on read (version/keyId/path/nonce/MIME/algorithm/accountId/SHA-256); mismatches delete the record and reload from the network;
  - `useAvatarMediaV2` returns `loading | ready | denied | offline | corrupted` instead of `string | null`, retries corrupted objects once, retries offline loads once on the `online` event, and drops stale in-flight results;
  - cache events keep hook state consistent with L0: invalidation/eviction/revocation clear revoked `blob:` URLs immediately and reload only when the mounted metadata is still relevant; `invalidateAvatarMediaCache(scope, target, minVersion?)` removes only versions below `minVersion` when supplied;
  - `bindMediaCacheAccount` clears L0 and deletes the v3 SQLCipher prefix on account change; signed URLs are memory-only with a 55-minute TTL, fetched with `cache: "no-store"`, and refreshed once on expiry;
  - legacy v1/encrypted avatars remain readable only for owner migration; unencrypted legacy entries resolve through a private-bucket signed URL;
  - added `clearCacheMemoryPrefix` helper for L1 memory cleanup on logout/account switch.

### Added — Shield Media v2: Rust cryptography and cache-prefix cleanup

- **Shield Media v2 crypto commands** (`src-tauri/src/media.rs`, `src-tauri/src/lib.rs`):
  - `media_encrypt_v2` generates a random 32-byte DEK per file version, writes a v2 header with canonical fields, encrypts AES-256-GCM using a 12-byte nonce and AAD built from the canonical header plus metadata path, and wraps the DEK for the service wrap key with X25519/XSalsa20-Poly1305 (`WrappedDekV2` with format version and `wrap_key_id`);
  - `media_decrypt_v2` validates the header and DB metadata (scope, target, mediaId, keyId, version, path, nonce, MIME) before decrypting and rejects any mismatch; returns plaintext, MIME, and SHA-256 of the decrypted bytes;
  - `media_key_request_create` / `media_key_request_cancel` manage one-time X25519 key pairs for key release; only the public key leaves Rust and the request is consumed by decrypt;
  - wrap-key rotation is supported through `wrap_key_id` lookup and a public `seal_dek_for_client` helper for rewrap without re-encrypting file bytes.
- **Account-bound media cache cleanup** (`src-tauri/src/storage.rs`, `src-tauri/src/lib.rs`):
  - added `delete_auth_progress_prefix(prefix)` to delete SQLCipher secure-store entries by prefix (with LIKE escaping), used when the active account changes to drop the v3 media cache.
- **Tests**: 12 Rust unit tests cover v2 roundtrip, wrong key/wrap key, header/path/version/AAD tampering, 12-byte nonce randomness, wrap format version, one-time client key sealing, rewrap, and legacy v1 behavior.

### Added — Shield Media v2: key registration, key release and cleanup Edge Functions

- **`register-media-key`** (`supabase/functions/register-media-key/index.ts`):
  - authenticates the caller JWT, validates UUIDs, wrapped-DEK fields and `wrap_format`, and calls the `service_role` RPC `register_media_key` with the user's draft;
  - maps a stale/unknown `wrap_key_id` to HTTP 409 `stale` so the client can restart the draft after key rotation;
  - never exposes private wrap keys and rejects malformed or mismatched `wrapped_dek.wrap_key_id`.
- **`release-media-key`** (`supabase/functions/release-media-key/index.ts`):
  - verifies the caller and delegates active-version/scope/membership checks to `release_media_key`, so revoked or outdated keys are never returned;
  - unwraps the DEK with the private X25519 wrap key from `MEDIA_WRAP_KEYS` and seals it to the client's one-time X25519 public key (XSalsa20-Poly1305), returning only the sealed key packet plus immutable object metadata;
  - rejects requests for inactive versions, non-members, and unknown or rotated wrap keys.
- **`media-cleanup`** (`supabase/functions/media-cleanup/index.ts`):
  - authorizes via `Authorization: Bearer <SERVICE_ROLE_KEY>` or `x-cleanup-secret`, claims expired `revoking` keys and stale drafts with a 10-minute lease, removes Storage objects via the Storage API, and marks keys `revoked` after removal;
  - a missing object counts as success, and failures stay claimable again after the lease expires.

### Added — Shield Media v2: database contract and rollout controls

- **Versioned media schema and RPCs** (`supabase/migrations/0028_shield_media_v2.sql`):
  - `profiles` and `groups` gain `avatar_version`, `avatar_media_id`, `avatar_key_id`, and `avatar_format`; v1 avatar columns are kept;
  - added monotonic `media_version_counters`, private `media_keys` (wrapped DEK, owner/scope, immutable path, version, algorithm, key status and revocation deadline), `media_wrap_keys`, and `media_rollout`;
  - `begin_avatar_update` reserves a version, media id and immutable path under a row lock and returns the upload descriptor; `register_media_key` stores the wrapped DEK for a draft; `commit_avatar_update` atomically verifies ownership/object/key and publishes the new pointer, moving the previous key to `revoking` with a grace period;
  - `release_media_key` returns the wrapped DEK only for the active version and allowed scope/member; `get_avatar_media_meta`, `media_set_rollout`, `media_cleanup_claim_keys`, and `media_cleanup_finish_keys` complete the lifecycle;
  - `group_update_metadata` accepts `p_v2` and `p_expected_avatar_version` and atomically switches encrypted metadata for group commits;
  - `guard_avatar_write_v2` blocks direct avatar writes, blocks v1 writes after cutover, and returns an explicit "update required" error to old clients;
  - `commit_avatar_update` broadcasts only `{ scope, id, version }` on the `media:avatars` topic after commit.
- **Access control**: `media_keys` has RLS without client policies and `REVOKE ALL` from `anon`/`authenticated`; access is restricted to `SECURITY DEFINER` RPCs and `service_role`.

### Исправлено — Закрытие профиля участника группы

- **Профиль участника больше не «переключается» на профиль группы** (`components/echo/app/chat-area.tsx`):
  - `onClose` панели `sender-profile-panel` теперь сбрасывает и `profileViewUserId`, и `isRightPanelOpen` (как у DM-профиля), поэтому крестик и системный back (слой `chat-right-panel`, priority 80) просто закрывают панель;
  - ветка `GroupProfilePanel` рендерится только при `!profileViewUserId` — группа не показывается поверх закрывающегося профиля участника и при повторном монтировании/анимации;
  - клик по шапке группы по-прежнему открывает профиль группы, клик по аватару/нику — профиль человека, DM-профиль закрывается как раньше.

### Исправлено — Кэширование аватарок: без мигания, повторных сетевых запросов и публичных URL

- **Синхронный L0-кэш и персист в SQLCipher** (`hooks/echo/use-secure-media.ts`, `hooks/echo/chat-cache.ts`):
  - готовые object-URL хранятся в памяти раздельно для зашифрованных (`bucket/path#nonce`) и legacy (`bucket/path`) медиа; добавлены `peekSecureMediaUrl`, `peekSignedStorageUrl` и `primeMediaCache()`, который прогревает L0 из SQLCipher до первого рендера списка чатов/профиля;
  - хуки `useSecureMediaUrl` / `useSignedStorageUrl` берут начальное значение синхронно из L0, не показывают URL от предыдущих props, не сбрасывают готовый URL и не кэшируют `null` при ошибке;
  - аватарки персистятся в `secure_store` с nonce/mime в ключе и читают старые v1-записи как fallback; blob'ы >256 КБ пересжимаются через `compressAvatar` (WebP ≤512px), лимит записи поднят до 2 МБ, добавлены логи `[MEDIA-CACHE]` (`hit-memory`, `hit-persist`, `miss-network`, `persisted(size)`, `persist-skip`);
  - запись медиа идёт через отдельную очередь с увеличенным таймаутом и одним ретраем, загрузчик дожидается записи; в non-Tauri blob'ы не пишутся в localStorage;
  - LRU-eviction (200 записей / 40 МБ по `updated_at`) удаляет старые ключи `echo_media_blob_v1:*` через `delete_auth_progress`; в Rust добавлена команда `list_auth_progress_prefix`;
  - legacy-аватар после получения blob всегда отдаётся как object-URL и персистится, а не используется как основной signed-URL.
- **`SecureImage` / `SecureAvatar`** (`components/echo/app/secure-image.tsx`):
  - публичные URL нашего приватного bucket больше не рендерятся в `<img>` напрямую — до готовности blob/signed показывается `fallback`; внешние URL рендерятся сразу;
  - добавлен `onError` с инвалидацией кэша и однократным refresh для истёкшего signed-URL.
- **Единый путь аватарок в UI** (`app/app/page.tsx`, `components/echo/app/CallOverlay.tsx`, `app/p/PublicProfilePage.tsx`, `components/echo/app/profile-edit-panel.tsx`, `components/echo/app/channel-view.tsx`):
  - метаданные `avatar_storage_path` / `avatar_nonce` / `avatar_mime` прокинуты при открытии чата из упоминания/профиля, в `CallOverlay`, broadcast и FCM-caller metadata (включая нативный Android-путь и edge-функцию `send-call-push`);
  - `PeerAvatar` в оверлее звонка, публичный профиль, пикер каналов и список пересылки переведены на `SecureAvatar`.

### Добавлено — Echo Feed & Ranking Engine: движок и миграция 0027 (Фаза 5, этап 7.0–7.3)

- **Миграция `0027_feed_ranking_engine.sql`** (`supabase/migrations/0027_feed_ranking_engine.sql`):
  - аддитивно созданы приватные таблицы `channel_post_ranking_stats`, `channel_ranking_stats`, `channel_subscription_events` и `channel_similarity`, а также view `channel_feed_signals`; доступ — только у `service_role` (RLS, отзыв прав у `anon`/`authenticated` и явные permissive-политики);
  - в `channel_post_events` добавлены `dwell_ms` (CHECK 0..180000) и типы событий `dwell_time`/`hide` (CHECK пересоздан идемпотентно);
  - добавлены индексы для ленты, событий и discovery-выборки каналов.
- **Отдельный репозиторий `echo-feed-engine/`** (Rust workspace: `feed-engine` + `feed-service`, Docker Compose с PostgreSQL/Redis):
  - приём сигналов `view`/`dwell_time`/`reaction`/`forward`/`share`/`click`/`hide` и `subscribe`/`unsubscribe`/`mute`/`unmute` в Redis (`cnt:rank:post:*`, `seen:u:*`, `aff:u:*`, `hide:u:*`, `trend:*`); `hide` идемпотентен, события собственного канала не влияют на affinity;
  - идемпотентный фоновый агрегатор: флаш счётчиков в `channel_post_ranking_stats`, backfill из `channel_post_events`, пересборка `channel_ranking_stats`, trend-снапшотов и `cold:posts`;
  - формулы скоринга, Redis-ключи и 4 параллельных источника кандидатов (`subscriptions`, `collaborative`, `trending`, `discovery`) со слиянием/дедупликацией, `fallback` и фильтрами до скоринга (часть этапа 7.4; воркеры `feed_similarity`/`feed_warmer`/`feed_cleanup` — следующие подэтапы);
  - `feed-service`: `/healthz`, `/readyz`, `/metrics`, фоновый агрегатор; движок закрыт флагом `FEED_RANKING_ENABLED=false` по умолчанию, `messages` и E2E-пайплайн не затронуты.
- **Документация** (`RoadmapFix.md`): спецификация перенесена в `echo-feed-engine/RECOMMENDATIONS_SPEC.md`, пункты 7.0–7.3 отмечены выполненными, 7.4 — частично (без воркеров), добавлена пометка о невыполненной проверке миграции на живом PostgreSQL (`BEGIN … ROLLBACK`/`EXPLAIN`).

### Добавлено — Публичные каналы: счётчики, события, лента и метрики (Фаза 5, этап 6)

- **Счётчики и события в `echo-channel-service`** (`src/counters.rs`, `src/events.rs`, `src/routes/events.rs`, `src/routes/subscriptions.rs`):
  - `POST /v1/posts/{id}/events` принимает `view`/`forward`/`reaction`/`share`/`click`; `view` доступен анонимно, остальные — только с JWT и per-user rate limit; удалённый/невидимый пост → `404`;
  - просмотры/пересылки/реакции инкрементятся в Redis (`HINCRBY`, уникальные просмотры — `PFADD` HyperLogLog), подписчики — `INCRBY`; на горячие строки Postgres на каждый ивент ничего не пишется;
  - батч-флаш раз в 45 с (`COUNTER_FLUSH_INTERVAL_SECS`): один `UPDATE … FROM unnest(…)` на пачку постов и один на пачку каналов; при ошибке Postgres дельты возвращаются в Redis и повторяются на следующем тике;
  - события копятся в ограниченном буфере и пишутся multi-row `INSERT` в `channel_post_events` раз в 5 с (`EVENT_FLUSH_INTERVAL_SECS`); переполнение буфера учитывается в `channel_post_events_dropped_total`.
- **Партиции и архив событий** (`supabase/migrations/0026_channel_events_maintenance.sql`, `src/partitions.rs`):
  - индексы `(channel_id, created_at DESC)` и `(post_id, created_at DESC)`;
  - `channel_post_events_ensure_partitions(n)` создаёт месячные партиции заранее (включая перенос строк из default-партиции), `channel_post_events_archive_before(date)` отцепляет старые партиции и переименовывает в `*_archived` без удаления данных;
  - фоновый воркер раз в 6 ч поддерживает партиции и архивирует старые (функции доступны только `service_role`).
- **Метрики и алерты** (`src/metrics.rs`, `src/routes/mod.rs`, `deploy/alerts.yml`):
  - публичный `GET /metrics` в Prometheus text format: HTTP-запросы и гистограммы по matched route, outbox lag (`channel_outbox_pending`, `channel_outbox_oldest_age_seconds`), ошибки флаша счётчиков/событий, WS-соединения/подписки/отключения по причинам, обслуживание партиций;
  - правила алертов на outbox lag, WS disconnect rate, counter/event flush errors, p95 ленты/истории/публикации.
- **Клиент** (`components/echo/app/channel-view.tsx`, `channel-post.tsx`): `IntersectionObserver` отправляет `view` один раз на пост за сессию (best-effort, без собственных постов), не меняя E2E-путь.
- **Нагрузочное тестирование** (`echo-channel-service/loadtest/`): k6-сценарии `feed.js`, `history.js`, `events.js` и pgbench-скрипт `pgbench/keyset.sql` с командами и целевыми p95 в `loadtest/README.md`; прогон требует Docker/staging и в текущем окружении не выполнялся.

### Изменено — Пересылка постов каналов в E2E-чат

- **Подпись «Переслано от …» внутри пузыря** (`lib/forward-meta.ts`, `lib/forward.ts`, `components/echo/app/message-bubble.tsx`, `chat-area.tsx`, `app/app/page.tsx`):
  - в E2EE-plaintext больше не вшивается `📢 Канал (@username)` и публичная ссылка: тело поста остаётся чистым текстом, а источник едет отдельным мета-конвертом и не попадает в БД открытым текстом;
  - пузырь рисует подпись «Переслано от» с иконкой канала/человека и кликабельным именем — по нажатию открывается канал (ChannelView) или профиль, как ник отправителя в группе;
  - конверт понимают все точки расшифровки (`message-decode`, `use-messages`, `use-realtime`, `reply-targets`, `use-chat-list`), поэтому подпись переживает перезаход, офлайн-кэш, закрепы и превью в списке чатов; старые пересылки старого формата распознаются и отображаются так же аккуратно;
  - редактирование пересланного сообщения сохраняет подпись источника.

### Добавлено — Пересылка сообщений между E2E-чатами

- **«Переслать» в контекстном меню сообщения** (`message-context-menu.tsx`, `forward-chat-picker.tsx`, `chat-area.tsx`, `lib/forward-message.ts`, `app/app/page.tsx`):
  - пункт «Переслать» открывает портал-пикер целевого DM/группы (каналы исключены): спиннер на выбранном чате, блокировка повторных нажатий и закрытия во время пересылки, системный back закрывает пикер;
  - текст, стикер и гиф заново шифруются ключом целевого чата внутри конверта `lib/forward-meta.ts`, поэтому пузырь рисует «Переслано от …»; у уже пересланного сообщения сохраняется исходный источник;
  - файл/голосовое скачиваются из Storage и расшифровываются ключом исходного чата (DM — NaCl box, группа — `msg_key_0`), затем шифруются и заливаются новым объектом с новым `nonce` под целевой чат;
  - подпись источника для медиа едет в поле `forward` меты файла/голосового (`parseFileMeta`/`parseVoiceMeta`), поэтому «Переслано от …» рисуется и на файлах, и на голосовых, и на встроенном аудиоплеере; повторная пересылка сохраняет исходный источник;
  - `ForwardedHeader` вынесен в `components/echo/app/forwarded-header.tsx` и переиспользуется текстовыми и медиа-пузырями;
  - при пересылке в открытый чат строки сразу домиксуются в ленту; исходное сообщение не изменяется;
  - `lib/voice.ts` получил `downloadVoiceBytes` — общий путь «скачать + расшифровать» без создания object URL.

### Добавлено — Публичные каналы (Фаза 5, этапы 0–1)

- **Фундамент масштабируемых публичных каналов** (`supabase/migrations/0023_channels_baseline.sql`, `0024_channels_scale.sql`, `supabase/CHANNELS.md`):
  - зафиксирован baseline существующей `public.channels` (DDL, индексы, RLS и политики), аддитивно добавлены `description`, `avatar_path`, `avatar_mime`, `is_public`, `allow_in_feed`, `last_post_seq`, `posts_count`, `updated_at` и регистронезависимая уникальность `username`;
  - созданы `channel_posts` с PK `(channel_id, seq_id)`, `channel_subscriptions` с 16 hash-партициями по `user_id`, `channel_admins`, транзакционный `channel_outbox` и `channel_post_events` с месячными range-партициями;
  - публикация атомарна через `channel_publish` (seq + post + outbox hint, без перебора подписчиков); непрочитанное считается как `last_post_seq - last_read_seq`, история и gap-fill — строго keyset без `OFFSET`;
  - RLS и гранты закрывают запись клиентам, `channel_outbox`, `channel_post_events` и identity-последовательности недоступны `anon`/`authenticated`; таблица `messages` и E2E-пайплайн не затронуты.

### Исправлено — загрузка медиа каналов (Фаза 5)

- **`channel-media` storage RLS** (`supabase/migrations/0025_channel_media_storage.sql`): bucket создавался вручную без политик, из-за чего любая загрузка из `channel-composer`/`channel-create-modal` падала с `StorageApiError: new row violates row-level security policy`. Миграция делает bucket публичным (как и ожидает `getPublicUrl()`), разрешает authenticated-загрузку аватаров в `avatars/*` и медиа постов только админам канала (`<channel_id>/*`), а update/delete — загрузившему или админу канала.

### Добавлено — Публичные каналы: клиент и UI (Фаза 5, этап 4)

- **Клиент `echo-channel-service` и экран публичного канала** (`lib/channel-api.ts`, `lib/forward.ts`, `hooks/echo/use-channels.ts`, `use-channel-posts.ts`, `use-channel-realtime.ts`, `components/echo/app/channel-view.tsx`, `channel-post.tsx`, `channel-composer.tsx`, `channel-create-modal.tsx`, `app/app/page.tsx`):
  - `ChannelServiceClient` — HTTP с JWT и единой обработкой ошибок; `ChannelSocket` на `/v1/ws` с auth-кадром `{"op":"auth","token"}`, динамическими `sub`/`unsub` (ref-counting), `ping`/`pong` и авто-реконнектом с экспоненциальным backoff;
  - лента и экран канала — keyset (`before_seq`), gap-fill через `GET /v1/channels/{id}/posts/after` по WS-хинтам и после реконнекта; дедуп по `seq_id` и оптимистичная публикация;
  - непрочитанное — разница серверных курсоров `last_post_seq - last_read_seq`; `mark_read` атомарный через `IntersectionObserver` (только реально видимые посты);
  - список подписок (`/v1/me/channels`) кешируется в SQLCipher через `chat-cache` и открывается офлайн, как и посты;
  - `channel-create-modal` (username, описание, аватар, `allow_in_feed`) и `channel-composer`: публикация только через API сервиса, медиа — в публичный bucket `channel-media` без `nonce`;
  - безопасный рендер: только текстовые узлы и ссылки `rel="noopener noreferrer nofollow"`, без `dangerouslySetInnerHTML`;
  - forward поста в E2E-чат — обычное E2E-шифрование целевого чата, исходный пост не меняется;
  - каналы изолированы от E2E: ранние выходы `channel_post` в `message-decode`, `use-messages`, `use-realtime`, `use-chat-list`; `crypto_*` для каналов не вызывается.
- **UI-слои и мобильная адаптация каналов** (`channel-create-modal.tsx`, `channel-view.tsx`, `channel-composer.tsx`, `app/app/page.tsx`):
  - модалка создания и пикер пересылки рендерятся через `createPortal(document.body)`, поэтому выходят из stacking context сайдбара, перекрывают `Access Secure Vault` и стабильно ловят клики;
  - шапка и композер учитывают `safe-area-inset-*`; оба модальных слоя зарегистрированы в `back-nav`, а открытый канал закрывается системным back/Esc/edge-swipe.
- **Шаблон окружения** (`.env.example`, `.gitignore`):
  - добавлен пример переменных (Supabase, OTA, Firebase, `NEXT_PUBLIC_CHANNEL_SERVICE_URL`, `NEXT_PUBLIC_CHANNELS_V2`) и исключение `!.env.example`, чтобы шаблон коммитился.

### Добавлено — Публичные каналы: forward в E2E-чат (Фаза 5, этап 5)

- **Forward поста канала в DM и группу** (`lib/forward.ts`, `components/echo/app/channel-view.tsx`, `channel-post.tsx`):
  - подпись поста шифруется ключом ЦЕЛЕВОГО чата: DM — X25519/SalsaBox через Rust `crypto_encrypt`, группа — AES-GCM с `msg_key_0`; в `messages` попадает обычная E2E-строка с `nonce`, публичный текст канала в открытом виде не сохраняется;
  - медиа канала скачивается из публичного `channel-media`, перешифровывается и загружается в приватный bucket `files` с новым `nonce` (DM — v:2 NaCl box, группа — v:3 `enc='group'`); E2E-сообщение содержит только подпись и приватные вложения, публичные URL не пересылаются;
  - медиа готовятся до первой вставки: при ошибке скачивания/шифрования в чат не уходит половина поста; битые объекты пропускаются, превышение лимита 10 МБ и отсутствие ключа группы блокируют пересылку с понятной ошибкой;
  - счётчик `forwards_count` инкрементится best-effort через `POST /v1/posts/{id}/events` (серверный счётчик — Этап 6);
  - пикер целевого чата показывает спиннер и блокирует повторные нажатия/закрытие во время пересылки; `group-upload` получил случайный суффикс в пути, чтобы несколько вложений за одну миллисекунду не перезаписывали друг друга.

### Added — Audio

- **Global compact audio mini-player** (`components/echo/app/audio-player-provider.tsx`, `audio-mini-player.tsx`, `lib/audio-tracks.ts`, `chat-area.tsx`, `chat-sidebar.tsx`, `message-bubble.tsx`, `audio-file-bubble.tsx`):
  - one application-level `<audio>` element keeps voice notes and audio files playing while the user leaves or switches chats;
  - the capsule sits under the current header (6px below the pinned-messages bar when it is open), with play/pause, title/sender, elapsed/total time, `1× → 1.5× → 2×` speed, close/reset and a draggable 2px seek bar;
  - consecutive voice/audio messages auto-advance as a queue; text, stickers and non-audio files break the queue;
  - centre click reopens the originating chat and highlights the message through the existing pinned-style jump;
  - voice and audio-file bubbles now read their waveform, progress and play state from the same global context.
- **Profile “now playing” track is connected to the global player** (`profile-view-panel.tsx`, `profile-edit-panel.tsx`, `use-profile-details.ts`, migration `0022_profile_activity_audio.sql`):
  - clicking the track card starts playback in the mini-player, the same track toggles Play/Pause, and another track or voice note is stopped first;
  - the equalizer bars animate with GPU `scaleY` only while this track is playing and freeze on pause; a play/pause overlay appears on the cover on hover or pause;
  - a 2px progress line at the bottom of the card follows the global player;
  - playback survives closing the profile and switching chats; clicking the mini-player centre returns to the profile or highlights its track when the panel is already open;
  - new encrypted tracks store `activity_audio_path` + `activity_audio_nonce`; legacy activities fall back to `activity_file_url` or a matching `user_tracks` row, and missing audio shows the “Аудиофайл трека недоступен” toast without breaking the player.

### Безопасность

- **Приватность приглашений в группы — проверка на сервере** (миграция `0018_group_invites_privacy.sql`):
  - `profiles.group_invite_policy` (`everyone | contacts | nobody`, по умолчанию `contacts`) и RPC `set_group_invite_policy` — политику можно менять только себе;
  - `can_invite_to_group(inviter, invitee)` и пакетный `group_invite_check` используются внутри `create_group_atomic` / `group_add_members`, поэтому ограничение нельзя обойти из клиента;
  - `group_key_mailbox.sender_pub` — пакет ключей теперь может упаковывать любой участник, а не только создатель; получатель берёт публичный ключ отправителя пакета и расшифровывает группу;
  - сервер отказывает в приглашении, если у приглашающего или создателя нет `profiles.public_key` (`public key not found`) — иначе новый участник остался бы без ключей.

### Добавлено

- **Взаимные контакты для приглашений в группы** (`lib/contacts.ts`, `hooks/echo/use-contact-status.ts`, `profile-view-panel.tsx`, миграция `0018`):
  - таблица `user_contacts` (`owner_id`, `contact_id`) с RLS: пользователь видит только свой список, запись — через RPC `save_contact` / `remove_contact`;
  - «взаимный контакт» = **оба** пользователя сохранили друг друга (две записи в таблице), а не факт переписки;
  - в профиле появилась кнопка «Контакт» в быстрых действиях и пункт «Сохранить контакт / Удалить из контактов» в меню;
  - пока контакты сохраняются вручную; в следующей итерации эту же таблицу будет заполнять синхронизация телефонной книги.
- **Настройка «Кто может добавлять меня в группы»** (`settings-modal.tsx`, `privacy-view.tsx`):
  - выбор «Все / Контакты / Никто» в Privacy, источник истины — `profiles.group_invite_policy` (не `user_metadata`);
  - тексты объясняют, что «Контакты» — это взаимно сохранённые контакты и что проверка выполняется на сервере.
- **Добавление участников в существующую группу** (`add-members-screen.tsx`, `group-profile-panel.tsx`, `members-manage-screen.tsx`):
  - экран «Добавить участников» в профиле группы: кандидаты — личные чаты, которых ещё нет в группе, с причиной блокировки по приватности;
  - в модалке создания группы исключены групповые чаты из кандидатов и добавлены «Выбрать всех / Снять».

### Изменено

- **Домен приложения вынесен в `NEXT_PUBLIC_APP_DOMAIN`** (`lib/app-url.ts`, `app/layout.tsx`, `app/p/PublicProfilePage.tsx`, `OTA.md`):
  - ссылки на публичные профили и `metadataBase` больше не захардкожены на `echo-mes.vercel.app`;
  - домен без схемы нормализуется в `https://…`; после смены домена достаточно обновить переменную и пересобрать бандл.

### Исправлено

- **Миграция `0022`: backfill аудио-активностей профиля** (`supabase/migrations/0022_profile_activity_audio.sql`):
  - `supabase db push` падал на `UPDATE public.profiles` с `column "audio_path" does not exist`: в удалённой `user_tracks` нет `audio_path`, аудио хранится в `file_url` (а `audio_nonce` добавлен миграцией `0008`);
  - миграция теперь определяет доступную колонку пути (`audio_path` → `storage_path` → `path` → `file_url`), копирует только строки с `audio_nonce` и остаётся идемпотентной; при отсутствии подходящей колонки backfill пропускается с `NOTICE`;
  - глобальный мини-плеер и профиль «Сейчас играет» продолжают работать с зашифрованными треками и legacy `activity_file_url` без падения миграции.
- **Ответы (Reply): публичное сохранение и синхронизация** (миграция `0020_message_replies.sql`, `hooks/echo/reply-targets.ts`, `use-messages.ts`, `use-realtime.ts`, `app/app/page.tsx`, `message-bubble.tsx`, `chat-area.tsx`, `chat-input.tsx`, `use-group-senders.ts`, `types.ts`, `lib/utils.ts`):
  - `messages.reply_to_id` теперь описан миграцией (идемпотентно: колонка + индекс). Старый FK по `reply_to_id` снимается: иначе удаление родителя либо каскадно удаляло ответ, либо обнуляло ссылку, либо вообще блокировало удаление. Связь остаётся «висячей» намеренно — по ней клиент понимает, что исходное сообщение удалено, и показывает заглушку «Сообщение удалено».
  - причина, почему плашка пропадала после перезахода: reply-join запрашивал несуществующие в схеме колонки `call_status`/`call_duration` и падал целиком. Теперь родитель грузится через `select("*")`, а статус лога звонка при необходимости парсится из `content`.
  - realtime INSERT догружает родителя и расшифровывает его тем же ключом, что и историю, поэтому все участники чата видят плашку сразу; DELETE сразу переводит ответы на заглушку без перезахода.
  - плашка строится из серверного `reply_to`, а не из локального состояния; показывается и у медиа-сообщений. Клик прокручивает к исходному сообщению с подсветкой; в группе имя автора берётся из профилей участников, а не из названия чата.
  - файлы и голосовые тоже передают `reply_to_id` (раньше ответ на сообщение терялся при отправке файла); оптимистичные пузыри получают снимок родителя, а старые кеши восстанавливают `reply_to` из уже загруженной истории даже офлайн.
- **Системная навигация «Назад»: пошаговый возврат вместо сброса флоу** (`lib/back-nav.ts`, `group-profile-panel.tsx`, `text-editor-screen.tsx`, `profile-edit-panel.tsx`, `group-create-modal.tsx`, `chat-sidebar.tsx`):
  - внутренние экраны профиля группы (редактор, название, описание, аватар, участники, админы, ссылки) зарегистрированы отдельным слоем: системный back снимает ровно один экран и возвращает в профиль, а не закрывает весь чат; диалог выхода владельца также проходит свои шаги (подтверждение → передача/удаление → выбор);
  - редактор профиля в настройках теперь закрывается системным back в режим просмотра, а не вместе со всем разделом;
  - при несохранённых изменениях в названии/описании группы показывается диалог «Сохранить / Выйти без сохранения / Продолжить редактирование» (слой подтверждения тоже закрывается системным back);
  - активный поиск в сайдбаре перехватывает back поэтапно: при открытой клавиатуре первый back только скрывает её, при скрытой — сбрасывает запрос, снимает фокус и закрывает поиск; следующий back выполняет обычный переход;
  - создание группы стало пошаговым (участники → название/настройки): системный back на шаге настроек возвращает к участникам, на шаге участников — закрывает флоу; поведение полностью совпадает с кнопкой «Назад» в шапке.
- **Чат: Header больше не уезжает при открытии клавиатуры** (`app/app/page.tsx`, `hooks/echo/use-mobile-viewport.ts`, `hooks/echo/use-keyboard-visible.ts`, `app/layout.tsx`, `src-tauri/gen/android/app/src/main/AndroidManifest.xml`):
  - корень мобильного приложения привязан к `visualViewport` (height + offsetTop): header остаётся закреплённым сверху, сжимается только область сообщений;
  - Android-активность переведена на `adjustResize`, viewport получил `interactive-widget=resizes-content`, поэтому клавиатура меняет размер контента, а не панорамирует страницу;
  - Safe Area / Status Bar учитываются через существующие `safe-*`-отступы, кнопка «Назад» и данные собеседника остаются доступными при открытой клавиатуре.
- **Группы: синхронизация между устройствами и кеш в SQLCipher** (миграция `0019_group_device_sync.sql`, `lib/groups.ts`, `hooks/echo/use-chat-list.ts`, `use-realtime.ts`, Edge Function `create-group`):
  - создателю группы теперь кладётся self-packet ключей в `group_key_mailbox`, поэтому группа, созданная на телефоне, открывается на ПК того же аккаунта (X25519-ключ деривируется из мнемоники и одинаков на всех устройствах);
  - RPC `group_put_key_packet` досылает self-packet для групп, созданных до обновления: устройство, у которого ключи уже есть локально, публикует их для остальных;
  - `group_key_mailbox` добавлен в realtime-публикацию, а список чатов перечитывается при возврате в приложение/сеть — группа появляется без перезапуска и без нового сообщения;
  - группы кешируются отдельным ключом `echo_groups_cache_<userId>` в SQLCipher (в дополнение к общему кешу чатов) и переживают офлайн-старт;
  - если группа временно не открылась (нет пакета/сети), её последняя кэшированная копия больше не выпадает из списка и не затирается в кеше; покинутые/удалённые группы убираются по актуальному составу `group_members`;
  - `member_count` в списке чатов теперь настоящий: RPC `group_member_counts` считает состав на сервере (RLS `group_members` отдаёт только свою строку), и только для групп, где пользователь состоит.
- **OTA: обновление интерфейса запрещено до авторизации** (`components/echo/app/update-manager.tsx`):
  - тестовый OTA-бандл, активированный на экране входа, показывал битое окно выдачи ключей (как при первой регистрации), а после системного «назад» или перезапуска приложение зависало на загрузке;
  - теперь проверка манифеста, скачивание, баннер и `activateUpdate()` работают только при наличии Supabase-сессии и только на маршрутах `/app`; на `/`, `/auth`, `/auth/qr` и публичных страницах OTA полностью выключен;
  - после выхода из аккаунта отложенное обновление сбрасывается и не активируется;
  - `notifyReady()` по-прежнему вызывается при старте всегда, чтобы рабочий OTA-бандл не откатывался после двух запусков у неавторизованного пользователя.

### Производительность

- **Чат: мгновенное и плавное открытие без «дёрганья»** (`components/echo/app/chat-area.tsx`, `hooks/echo/use-messages.ts`, `lib/message-memory-cache.ts`, `app/app/page.tsx`, `app/auth/page.tsx`, `app/globals.css`, `message-bubble.tsx`, `secure-image.tsx`, `secure-avatar.tsx`, `link-preview.tsx`, `media-picker.tsx`, `lib/db.ts`):
  - расшифрованные сообщения кешируются в RAM (LRU: 12 последних чатов × 40 сообщений). При повторном открытии чата пачка берётся из памяти в первом кадре — без чтения SQLCipher, rAF-задержек и скелетона; в фоне данные тихо сверяются с диском и сетью. Кеш стирается при выходе из аккаунта, смене ключа шифрования (`crypto_set_key`), удалении/выходе из чата, закрытии приложения и по событию блокировки `echo-app-lock`;
  - скелетон больше не показывается сразу: при быстрой расшифровке (< 220 мс) пользователь его не видит. Готовая пачка вставляется в DOM одним коммитом, скролл фиксируется внизу до отрисовки кадра, затем контейнер проявляется за 160 мс — только `transform`/`opacity`;
  - в ленте рендерятся последние 30 сообщений, старые догружаются чанками по 30 через `IntersectionObserver` с сохранением позиции скролла; для строк вне экрана используется `content-visibility: auto`, поэтому layout/paint длинной истории не блокирует открытие;
  - callbacks и объекты аватарок отправителей стабилизированы, поэтому `memo(MessageBubble)` реально предотвращает лишние ререндеры при вводе текста; анимация появления осталась только у новых pending-сообщений;
  - изображения, стикеры, GIF и аватары чата получили `loading="lazy"` и `decoding="async"`, превью видео-заметок — `preload="metadata"`.

## [0.3.3] - 2026-10-20 - 2026-11-25

### Безопасность

- **Hardening по отчёту Supabase Database Linter** (миграция `0014_linter_hardening.sql`):
  - у функций `protect_is_verified`, `handle_updated_at`, `terminate_device_session` зафиксирован `search_path` (linter `function_search_path_mutable`);
  - `EXECUTE` отозван у `anon` для внутренних RPC `create_group_atomic`, `is_group_member`, `terminate_device_session` и `get_my_bot_token` (последняя — только если она завязана на `auth.uid()`); `authenticated`/`service_role` доступ сохраняют. `broadcast_message` намеренно остаётся доступной `anon` — QR-вход выполняется до авторизации, канал ограничен префиксом `auth_`;
  - `pg_trgm` перенесён из `public` в `extensions` (linter `extension_in_public`);
  - удалена широкая SELECT-политика бакета `wallpapers`: публичные объекты доступны по URL и без листинга (linter `public_bucket_allows_listing`);
  - удалён дублирующий уникальный индекс `device_tokens_user_id_key` — `user_id` уже PRIMARY KEY (linter `duplicate_index`);
  - RLS-политики `user_themes`, `devices`, `device_tokens`, `login_challenges`, `groups`, `group_members`, `group_key_mailbox` переведены на `(SELECT auth.uid())` (InitPlan считается один раз на запрос, а не на строку), у `devices` убраны старые политики-дубли, две SELECT-политики `login_challenges` объединены в одну;
  - ⚠️ вне SQL: в Dashboard → Auth → Password Security нужно включить Leaked Password Protection (linter `auth_leaked_password_protection`).
- **RLS `messages`: InitPlan + дубли permissive-политик** (миграция `0015_messages_rls_merge.sql`):
  - определения политик создавались в Dashboard и в репозитории отсутствуют, поэтому миграция читает реальные выражения из `pg_policies`, а не угадывает их;
  - `auth.uid()`/`auth.jwt()`/`auth.role()`/`auth.email()` и `current_setting()` в политиках `messages` обёрнуты в `(SELECT ...)` — InitPlan вычисляется один раз на запрос, а не на строку (linter `auth_rls_initplan`);
  - legacy DM-политики `Users can insert/view their own messages` схлопнуты в group-aware `Echo insert/select messages policy` через OR их выражений — семантика доступа сохраняется один-в-один, дубли permissive-политик исчезают (linter `multiple_permissive_policies`);
  - объединение выполняется только при совпадении `cmd`/`permissive`/набора ролей; при расхождении политики не трогаются, пишется `NOTICE`; повторный прогон миграции идемпотентен.
- **`terminate_device_session` переведена на `SECURITY INVOKER`** (миграция `0016_terminate_device_session_invoker.sql`):
  - функция удаляет только свои устройства (`user_id = auth.uid()`) и не трогает текущее (`hwid <> requester_hwid`) — ровно то же, что разрешает RLS-политика `Users can delete own devices`, поэтому `SECURITY DEFINER` давал только лишние привилегии;
  - клиент и так умеет удалять устройство напрямую (fallback в `use-devices.ts`), значит DELETE-право и RLS у `authenticated` есть;
  - RLS теперь работает вторым барьером, `search_path` остаётся зафиксированным, `EXECUTE` — только у `authenticated`/`service_role`.

### Исправлено

- **Группы: SSR-падение модалки создания** (`components/echo/app/group-create-modal.tsx`):
  - `createPortal(..., document.body)` вызывался при серверном рендере client-компонента → `document is not defined`;
  - добавлен mounted-гейт: портал рендерится только после монтирования в браузере, гидратация не расходится.
- **Группы: создатель не получал роль владельца** (миграция `0013_group_owner_fix.sql`, RPC `create_group_atomic`):
  - причина — RPC вставлял всех участников с default `role='member'`, а `0012` бэкфиллил только уже существующие группы; создатель новой группы оставался обычным участником;
  - теперь создатель сразу пишется как `owner`; существующие «безвладельные» группы чинятся бэкфиллом при применении миграции;
  - deferred-триггер: если в группе с участниками не осталось `owner` (выход, кик, передача прав), владелец назначается автоматически — приоритет создателю, затем админу, затем самому раннему участнику;
  - безопасность: repair-функции `SECURITY DEFINER` с фиксированным `search_path`, `EXECUTE` отозван у `PUBLIC`/`anon`/`authenticated`; уникальный partial index не даёт назначить второго `owner`.
- **Группы: чужие сообщения больше не теряются** (`use-messages.ts`, `use-realtime.ts`, `use-e2ee.ts`):
  - `fetchMessages` выбирал только DM-пары (`sender/receiver = me ↔ chat`), из-за чего сообщения других участников группы вообще не попадали в историю — для групп теперь выборка `receiver_id = groupId` (все отправители);
  - расшифровка текста групп пробрасывает `chatId` в `decryptMessage` (4-й аргумент → `msg_key_0`), realtime INSERT/UPDATE распознаёт групповые `receiver_id` и тоже шлёт groupId; собственные эхи из polling дедуплицируются по `seenIds`;
  - «Очистить чат» в группе удаляет только свои сообщения (RLS и так не пускает чужие).
- **Группы: ник и аватар отправителя** (`use-group-senders.ts`, `message-bubble.tsx`, `chat-area.tsx`):
  - новый хук `useGroupSenders` батчем грузит `profiles` по DISTINCT `sender_id` (с кэшем на открытый чат);
  - чужие пузыри — слева с цветным ником и зашифрованным аватаром (`SecureAvatar`), свои — справа без авы; цвет ника — детерминированный `groupSenderColor(id)` из палитры.
- **Группы: шифрование файлов и голосовых** (`lib/group-media.ts`, `lib/group-upload.ts`, `lib/files.ts`, `lib/voice.ts`, `chat-area.tsx`, `message-bubble.tsx`, `audio-file-bubble.tsx`):
  - DM-медиа шифровались NaCl box под публичный ключ одного получателя — в группе это нерабочая схема; введён формат `v=3/enc='group'` (AES-GCM 256 через `msg_key_0`, Web Crypto, iv 12B);
  - `encryptAndUploadGroupFile` / `encryptAndUploadGroupVoice` — тот же `FileUploadHandle`-контракт, бакеты те же (files/voice); путь приведён к RLS-контракту бакета: первый сегмент = `auth.uid()` отправителя, дальше подпапка группы — `"<sender_uuid>/g_<group_uuid>/f_<ts>.enc"` (files) и `"<sender_uuid>/g_<group_uuid>/v_<ts>.enc"` (voice). Прежний `"<groupId>/group-<ts>.enc"` отбивался Storage'ом с HTTP 400 (первый сегмент пути ≠ владелец);
  - скачивание/открытие/плееры принимают `groupKeyB64` и раньше DH-ветки расшифровывают v=3.
- **Группы: аватар группы не отображался** (`lib/groups.ts`, `hooks/echo/use-chat-list.ts`):
  - аватар грузился в бакет `avatars` по пути `"groups/<groupId>/avatar-<ts>.enc"` — первый сегмент не равен `auth.uid()` создателя, поэтому Storage отклонял загрузку (RLS: владение = первый сегмент пути). Теперь путь `"<creator_uuid>/g_<group_uuid>/avatar-<ts>.enc"`;
  - в зашифрованные метаданные группы добавлено поле `avatar_nonce`: `SecureAvatar`/`SecureImage` расшифровывают конверт AES-GCM только с nonce, без него аватар не показывался даже при успешной загрузке.
- **QR-вход: `refresh_token_already_used` на втором устройстве** (`supabase/functions/qr-issue-session/index.ts`, `components/echo/app/qr-login-scanner.tsx`, `app/auth/page.tsx`, `app/auth/qr/page.tsx`, `lib/db.ts`):
  - причина — телефон и ПК делили ОДНУ пару `access/refresh`: сканер клал текущие токены мобилки в E2EE-конверт, десктоп делал `setSession()` на них же; при `enable_refresh_token_rotation=true` кто первый обновился — тот и забирал цепочку, второй получал `400 Already Used` и вылетал;
  - теперь QR выпускает ПК НЕЗАВИСИМУЮ сессию: сканер зовёт `qr-issue-session`, кладёт в конверт одноразовый `token_hash`, десктоп гасит его через `verifyOtp({ token_hash, type: 'email' })` и получает свою пару токенов; общий refresh больше не шарится;
  - `qr-issue-session` чинит phone-аккаунты без email: проставляет детерминированный shadow-email `u_<hexid>@echo-qr.local` (идемпотентно, `updateUserById`, письма никуда не шлются) и выпускает тикет уже на него;
  - второй путь (`login_challenges`) — тоже тикет вместо полного `session` (заодно не храним refresh-токен в таблице, читаемой по токену);
  - watchdog (`lib/db.ts`) при `Already Used` / невалидном refresh больше НЕ делает локальный `signOut` (раньше выкидывал в `/auth` посреди работы) — только warn, ждём следующий цикл;
  - обратно совместимо: старый конверт `{ access_token, refresh_token }` (мобилка на старой сборке) десктоп по-прежнему принимает через `setSession`.
  - ⚠️ после деплоя функции уже пострадавшие пары (расшаренный токен) надо перелогинить по QR один раз — дальше сессии независимые.

### Добавлено

- **Каркас профиля группы + роли** (`group-profile-panel.tsx`, `use-group-members.ts`, `types.ts`, миграция `0012_group_roles.sql`):
  - `group_members.role` (`owner|admin|member`, создатели → owner, админов может быть много); чтение состава/ролей уже работает по RLS 0011;
  - `GroupProfilePanel` открывается по клику на группу (шапка/аватар/описание/счётчик + участники, сгруппированные по ролям с бейджами) — НАСТРОЙКИ группы, назначение админов и выход оставлены заглушками с TODO-маркерами (твоя часть: RPC-контракты `group_set_admin` / `group_remove_member` / `group_leave` зафиксированы в шапке миграции 0012);
  - `Chat.my_role`, `useGroupMembers` (`members/myRole/isOwner/isAdmin` + заготовки-обёртки мутаций) готовы к подключению.
- **OTA-обновления фронтенда без пересборки нативного приложения** (`tauri-plugin-hotswap` 0.0.5, `scripts/publish-ota.mjs`, `lib/ota.ts`, `components/echo/app/update-manager.tsx`, `src-tauri/src/hotswap.rs`, `OTA.md`):
  - `pnpm deploy:ota` собирает `out/`, упаковывает в `tar.gz` с `index.html` в корне, подписывает minisign-ключом (`tauri signer sign`) и загружает архив + `manifest.json` в публичный бакет Supabase Storage; есть `--dry-run`, `--skip-build`, `--notes`, `--mandatory`, `--sequence`, `--version`, `--min-native`;
  - манифест содержит `version`, монотонный `sequence`, `min_binary_version`, `url`, `signature`, `sha256`, `bundle_size`; `sequence` хранится в `ota-version.json` и обновляется только после успешной загрузки;
  - скрипт сверяет публичную часть ключа с `plugins.hotswap.pubkey` в `tauri.conf.json` и падает при несовпадении — защита от публикации бандла «чужим» ключом;
  - Rust-резолвер добавляет `?t=<unix_ms>` к URL манифеста, чтобы Supabase CDN не отдавал закэшированный `manifest.json` (сам манифест публикуется с `cache-control: 0`, архивы — с `max-age=1 год`);
  - клиент при старте вызывает `notifyReady()` (heartbeat/rollback), раз в 6 часов и при возврате в приложение тихо проверяет манифест, сверяет `getVersion()` с `min_binary_version`, скачивает бандл в фоне и показывает баннер «Доступно обновление интерфейса — Перезапустить»; по клику `activateUpdate()` + reload WebView;
  - в `next dev` OTA выключен (включается `NEXT_PUBLIC_OTA_DEV=true`), чтобы не подменять dev-ассеты;
  - настройка: `SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_BUCKET_NAME`, `SUPABASE_SERVICE_ROLE_KEY` (только на билд-машине), `OTA_SIGNING_KEY_PATH`; публичный ключ зашит в `plugins.hotswap.pubkey`, CSP `connect-src` разрешает `https://*.supabase.co`.

### Изменено

- **Группы: клик по отправителю открывает его профиль** (`message-bubble.tsx`, `chat-area.tsx`, `use-profile-details.ts`):
  - аватар и ник отправителя в групповом чате стали кликабельными → справа открывается панель профиля ЭТОГО участника (`ProfileViewPanel`), а не профиль группы;
  - панель профиля группы осталась доступна отдельно (клик по шапке группы);
  - мобильный баг: при открытии профиля участника сначала показывался профиль группы, а потом уже участник — теперь панель выбирается по факту запроса профиля, а во время загрузки данных показывается спиннер (иначе рендерилась ветка «профиль группы»);
  - `useProfileDetails` сбрасывает прежние данные при смене `userId`, чтобы не показывался профиль предыдущего человека.

## [0.3.2] - 2026-10-16 - 2026-10-18

### Добавлено

- **Симметричное E2EE-шифрование в группах (`use-e2ee.ts`)** — реализован алгоритм шифрования/расшифровки сообщений через Web Crypto API (AES-GCM 256-bit) с использованием группового ключа `msg_key_0`.
- **Zero-Knowledge группы (backend & RLS)** — деплой Edge Function `create-group` и миграции таблиц (`groups`, `group_members`, `group_key_mailbox`).
- **Боковая панель папок (`AppNavRail`)** — навигация по папкам вынесена в отдельный компонент (`components/echo/app/app-nav-rail.tsx`):
  - логотип обновлён до PNG-версии (`/logo.png`) с оптимизированным размером (`w-11 h-11`), повышенной яркостью (`brightness-125`) и эффектом свечения (`drop-shadow`);
  - увеличены интерактивные области и иконки папок до 52px;
  - в нижнюю часть панели добавлена кнопка настройки папок (`TbAdjustmentsHorizontal`);
  - добавлены всплывающие уведомления «скоро» для создания и настройки папок.
- **Log Out на мобиле** — выход теперь доступен и в мобильных настройках (раньше — только в десктопном сайдбаре).

### Изменено

- **Типизация и сборка чатов (`types.ts`, `use-chat-list.ts`)** — интерфейс `Chat` расширен полями `type: 'group' | 'direct'` и `msg_key_0`; функция `buildGroupChats` пробрасывает ключи и метаданные при гидратации состояния.
- **Сайдбар списка чатов (`ChatSidebar`)**:
  - основные вкладки приложения перенесены в нижний навигационный бар сайдбара;
  - карточки чатов, аватары (56px) и шрифты укрупнены для лучшей читаемости в стиле macOS Telegram;
  - удалены дублирующие элементы управления.
- **Модалка создания группы (`Group Create Modal`)** — доведены до ума, сглажены и полностью отполированы анимации открытия и закрытия окна.
- **Навигация в настройках**: кнопки «назад» во всех sub-view (Devices, Privacy, Language, Alerts, Interface, Security, Network/Storage) ведут в Identity; Esc закрывает sub-view → затем модалку; крестик закрытия в шапке сайдбара; лок скролла подложки.
- **Network/Storage** — честная заглушка «Coming soon» вместо пустого экрана; мёртвых кнопок нет — пункты без обработчиков (Network, Storage, Security-подпункты, Connect New Node, Export Identity, Execute Purge) отвечают тостом «скоро» (тостер уже смонтирован в `app/layout.tsx`).
- **Декомпозиция settings-modal** — монолит на 1378 строк разобран на `components/echo/app/settings/` (оркестратор, конфиг, примитивы, sidebar, views) и `hooks/echo/settings/` (`use-devices`, `use-device-geo`); старый путь импорта сохранён как re-export shim.

### Исправлено

- **Сбой отправки и ошибки RLS в группах (`messages` Table)**:
  - политики RLS (`Echo insert messages policy` & `Echo select messages policy`) обновлены с учетом участников из `group_members`;
  - снято жесткое ограничение внешнего ключа `messages_receiver_id_fkey` на таблицу `profiles` для поддержки полиморфного `receiver_id` (UUID профилей и групп).
- **Ошибка интерфейса групп (`chat-header.tsx`, `use-chat-list.ts`)** — убраны неопределенные поля `@undefined`, добавлен дефолтный текст «Группа создана» для пустой истории и динамический счетчик участников в шапке.
- **QR-вход Tauri Desktop → телефон** (`components/echo/app/qr-login-scanner.tsx`, `src-tauri/src/qr_auth.rs`):
  - сканер кладёт в зашифрованный конверт текущие токены мобилки (`access_token` + `refresh_token`) вместо magiclink `token_hash` из `qr-issue-session` — та выпускается через `generateLink({ email })`, а у phone-аккаунтов email нет вообще (422), да и десктопный `setSession()` такой конверт принять не мог;
  - `qr_send_e2ee_key` принимает `supabase_url`/`supabase_anon_key` явными invoke-параметрами — Rust-рантайм Tauri не видит `NEXT_PUBLIC_*` env (они вшиты только в JS-бандл), старый захардкоженный fallback-ключ давал 401 на `POST /rest/v1/rpc/broadcast_message`.
- **Модалка настроек больше не «часть чата»** (`app/app/page.tsx`, `components/echo/app/settings/settings-modal.tsx`):
  - обёртка — обычный `div fixed inset-0 z-[200]` без `dragX`-трансформа (transform у предка ломал nested `position: fixed`, модалка схлопывалась в слой чата);
  - окно — сплошное `bg-background` без прозрачности/блюра/шума (было `bg-background/95` + `backdrop-blur` — чат просвечивал сквозь).
- **Сайдбар настроек скроллится** (`components/echo/app/settings/settings-sidebar.tsx`, `app/globals.css`):
  - у `aside` добавлены `overflow-y-auto` + `min-h-0` — пункты ниже сгиба больше не обрезаются; у сайдбара и контента теперь собственные скроллы;
  - новый класс `.settings-scroll` — тонкий видимый скроллбар (глобально в `app/app` скроллбары скрыты — было непонятно, что внизу есть ещё).
- **Контекстное меню больше не блюрит сообщение** (`message-context-menu.tsx`): оверлей `bg-black/60 backdrop-blur-md` поверх всего, включая выбранное сообщение (текст было не прочитать), заменён на прозрачный кликкетчер; приглушение фона остаётся через `isDimmed` соседних бабблов.
- **Шумные 401/404 в консоли и Supabase edge-логах** (`lib/db.ts`, `hooks/echo/use-connection.ts`, `app/app/page.tsx`):
  - connectivity-probe переведён с `GET /rest/v1/` на `GET /auth/v1/health` (200 без ключа; раньше — 401 на каждый опрос, в StrictMode дублями);
  - `noise.png` (404, файла нет в `public/`) заменён инлайн SVG-noise.

### Удалено

- **Устаревшая веб-архитектура** — полностью вырезаны старые папки проекта, предназначенные исключительно для веб-версии (времена до миграции на десктопный стек Tauri).
- **Шаблонный код** — зачищена случайно оставшаяся папка `src` с дефолтным `main.rs` («Hello World» на Rust), созданная при инициализации сторонних инструментов.
- **Файлы для IDE и AI агентов** - полностью очищены из общего github файлы разных IDE и skills для agents ai.

## [0.3.1] - 2026-10-03
### Message-кэш в SQLCipher — plaintext переписки больше не в localStorage

#### Изменено
- **Message-кэш переехал в Rust-слой (SQLCipher)** (`hooks/echo/use-messages.ts`):
  ключи `echo_msgs_cache_${userId}_${chatId}` теперь читаются/пишутся через
  `cacheGet`/`cacheSet` из `hooks/echo/chat-cache.ts` → `secure_store`
  зашифрованной БД (через `save/get_auth_progress`, fallback plugin-sql).
  Прежние прямые `localStorage.getItem/setItem` убраны. Чтение кэша
  асинхронное, до сетевого fetch — офлайн-рендер из кэша сохранён.
- **Кэш списка чатов** (`hooks/echo/use-chat-list.ts`) — там же, в
  `secure_store` (переведён ранее в этой итерации).
- **Прозрачная одноразовая миграция** (`hooks/echo/chat-cache.ts`):
  при первом `cacheGet` в Tauri, если в `secure_store` пусто, а в
  localStorage есть legacy-ключ — значение переносится в SQLCipher
  и из localStorage удаляется (plaintext-следы чистим). Если SQL
  недоступен — legacy-копия сохраняется, warn в консоли.
  При чтении из SQL устаревшая localStorage-копия ключа удаляется
  (`cleanupLegacyCopy`). Провал записи в SQL никогда не удаляет
  localStorage-оригинал.

#### Инвариант (новый)
- **Plaintext переписки в localStorage — запрещено.** Расшифрованные
  сообщения живут только в памяти + SQLCipher через `chat-cache.ts`.
  Все новые кэши с расшифрованным контентом — только там.

#### Известные ограничения
- **[KNOWN] plaintext-in-localstorage**: ключи `echo_drafts_${userId}`,
  `echo_accounts`, `echo_device_hwid` продолжают жить в localStorage —
  drafts содержат расшифрованный набранный текст. Не тронуты в этой
  итерации, выносятся в SQLCipher отдельным аудитом (drafts меняются
  на каждый keystroke → нужен debounce-план миграции).
- Миграция legacy message-кэша срабатывает per-chat при первом открытии
  чата, а не пачкой на старте — plaintext-ключ, который ни разу не
  открывали после обновления, останется в localStorage до открытия чата.

#### Фиксы зависания загрузки списка (эта же итерация)
- **Offline-init больше не ждёт `getSession()`** (`app/app/page.tsx`):
  supabase-js при отсутствии сети может виснуть в refresh-сессии
  (fetch без таймаута) → до чтения кэша дело не доходило. userId теперь
  достаётся синхронно из локального storage (`sb-<ref>-auth-token`,
  fallback `echo_accounts`) и сразу вызывается `fetchChats`.
- **IPC к Rust-слою ограничен таймаутом 1.5s** (`hooks/echo/chat-cache.ts`):
  `cacheGetBounded`/`cacheSetBounded` — если invoke завис/хранилище
  недоступно, отдаём null и продолжаем (онлайн-фетч загрузит с сервера).
  Кэш никогда не блокирует рендер.
- **Убран plugin-sql fallback** из `chat-cache.ts`: tauri-plugin-sql
  удалён из сборки (монополия rusqlite), fallback был мёртвым кодом.

#### Root cause: кэш и устройства мертвы на legacy-БД — баг версий миграций
- **Баг парсинга версии миграции** (`src-tauri/src/storage.rs`):
  `trim_matches('0')` срезал нули С ОБОИХ концов имени —
  `"001__initial_schema"` → `"1__initial_schema"` → `parse()` падал →
  `unwrap_or(0)` → V001 записывалась в `refinery_schema_history` как
  `version=0`, а V002+ при каждом старте «находились» применёнными
  (EXISTS(version=0) бил в запись V001) и **скипались навсегда**.
  На реальной БД (дамп через тест) подтверждено: HISTORY=[(0,V001)],
  secure_store/app_settings отсутствовали, devices без новых колонок —
  отсюда `no such table: secure_store` (кэш чатов/сообщений не работал),
  `devices has no column named device_type` и 401-каскад.
- **Фикс**: версия строго из числового префикса имени (`V001` → 1),
  плохое имя = ошибка, не молча 0.
- **`V003__repair_legacy_versioning.sql`**: удаляет испорченные записи
  (version=0), страховочно создаёт secure_store/app_settings и переносит
  данные из auth_progress.
- **Repair devices-колонок кодом** (SQLite не умеет условный ADD COLUMN):
  сверка PRAGMA table_info, недостающие колонки добавляются ALTER'ом.
  Верифицировано на реальной БД: HISTORY=[(1,V001),(2,V002),(3,V003)],
  secure_store/app_settings созданы, devices доколонован.
- **`cacheSet` теперь возвращает успех записи (boolean)**: раньше
  миграция удаляла legacy-копию из localStorage, даже если запись в
  SQL провалилась (ошибка глоталась) — данные терялись в обоих местах.
- CACHE_IO_TIMEOUT поднят до 3с (busy_timeout в Rust — 5с, 1.5с
  срезали легитимные операции под контеншном).

#### Cache-first старт: сначала БД, потом сеть
- `app/app/page.tsx` init перестроен по принципу «БД → сеть»:
  1. Юзер ставится из **локальной сессии** сразу (без ожидания сетевого
     `profiles`-запроса).
  2. `fetchChats` вызывается **до** всех сетевых старт-операций —
     список рендерится из SQLCipher-кэша, свежак подтягивается следом.
  3. Только потом сеть: профиль (уточняет `user_metadata`, обновляет
     юзера), регистрация устройства + geo-детект, quarantine-проверка.
- Раньше кэш списка читался ПОСЛЕ профиля/geo/регистрации устройства —
  список ждал сеть, хотя данные были локально.
- Убран дублирующий `fetchChats` в конце device-блока (уже вызван выше).
- Ошибка профиля больше не откатывает юзера: warn
  `[App] profile fetch failed, using local session` и работаем дальше
  на локальной сессии (важно для офлайна и медленной сети).

#### Офлайн-старт опирается на статус связи (без ожидания сети)
- `useChatList(user, connectionStatus)` / `useMessages(chats, connectionStatus)`:
  перед сетевым запросом проверяется `navigator.onLine` И статус из
  `useConnection`. Если статус `disconnected` — сеть **не трогаем вообще**:
  список/история рендерятся из SQLCipher-кэша мгновенно, вместо ожидания
  сетевых таймаутов (раньше именно их ждали десятки секунд, хотя сайдбар
  уже показывал Offline).
- **Жёсткий abort-таймаут сети** (8с) через `AbortSignal` на обоих запросах
  (`messages`, `profiles`) — защита от «статус connected, а сеть мертва»,
  больше никаких многоминутных зависаний.
- **Ресинк при возврате сети**: reconnect-коллбек `useConnection` теперь
  кроме досылки offline-очереди вызывает `fetchChats` — список
  синхронизируется с сервером, кэш на экране обновляется (unread counts,
  новые чаты) без ожидания пользователя.
- `page.tsx`: порядок хуков переставлен — `useNetworkQueue`/`useConnection`
  идут до `useChatList`, чтобы статус был доступен списку в первом рендере.
- Диагностика: `[CHAT-CACHE] offline (status), using cached chats —
  network skipped` / `... using cached messages — network skipped`.

#### Latenсу офлайн-старта: L1-память, single-flight, сериализация записей
- Причина медленного появления списка: IPC к Rust (в логе —
  `IPC custom protocol failed, Tauri will now use the postMessage
  interface`) + дублирующиеся вызовы (StrictMode даёт по 2 одинаковых
  invoke на ключ) + WAL (один писатель; параллельные записи ждали
  busy_timeout 5с). Итог: одно чтение кэша растягивалось на секунды.
- **`hooks/echo/chat-cache.ts`**: L1 in-memory Map (повторные чтения —
  0 IPC), single-flight (одинаковые параллельные чтения делят один
  invoke), `enqueueWrite` — записи строго по одной. Тайминги: warn
  `slow get/save_auth_progress <key>: Nms` при >300мс.
- **Записи кэша — fire-and-forget** в `use-chat-list`/`use-messages`:
  UI не ждёт Rust-слой, при таймауте bounded-обёртки запись всё равно
  доезжает (память обновляется по факту успеха).
- CACHE_IO_TIMEOUT поднят до 5с (равен busy_timeout в Rust).
- **CSP**: в `connect-src` добавлен `ipc://localhost` — чтобы вернуть
  быстрый custom-protocol IPC вместо postMessage-fallback.

#### Фикс слетающей авторизации в офлайне (эта же итерация)
- **`autoRefreshToken: false`** (`lib/db.ts`): gotrue при обрыве сети
  уходил в retry-цикл обновления токена (fetch без таймаута →
  AuthRetryableFetchError, в логе — `Failed to load resource: token,
  network connection was lost`), после исчерпания попыток **сам удалял
  сессию** → пользователь вылетал на /auth после airplane mode.
- **Ручной guarded refresh** вместо автомата: `ensureSessionFresh`
  (margin 120с) → перед refresh живой probe `/rest/v1/` с AbortController
  (5s); офлайн gotrue не вызывается вообще, сессия сохраняется.
  Watchdog: refresh на `online`-событии и раз в минуту (только online),
  плюс `ensureSupabaseSessionFresh()` в app-init.
- **`detectSessionInUrl: false`**: QR-логин идёт через `verifyOtp`
  (API), URL-токены не используются; флаг исключает и ложный парсинг
  deep-link `?chat=username` как auth-параметров.

#### Прочее
- Удалён мёртвый дублирующий хук `hooks/echo/use-echo-app.ts` (никем
  не импортировался, содержал собственную копию кэш-логики чатов).

### Shield Media: приватные bucket'ы — без 400 на старых фото и с видимым зашифрованным аватаром

#### Исправлено
- **Спам 400 на старых фото** (`cover-*.jpg`, `pub-*.jpg`): после того как
  `avatars`/`tracks`/`publications`/`stories` стали приватными (`0007`), часть
  компонентов всё ещё рендерила сохранённые в БД ПУБЛИЧНЫЕ URL напрямую в `<img>`
  → `GET /storage/v1/object/public/...` отдаёт 400. Сами объекты в бакете целы.
- **`SecureImage`** (`secure-image.tsx`) пересобрал приоритет источника:
  `расшифрованный blob (path+nonce)` → `signed-URL для legacy` → `внешний src`.
  Раньше был `src || secure`, из-за чего зашифрованный формат вообще не
  достигал применения, а legacy-ссылка 400-илась без фоллбэка.
- **`use-secure-media.ts`**: добавлены `publicUrlToStoragePath()`,
  `loadSignedStorageUrl()` и `useSignedStorageUrl()` — извлекают storage-путь из
  публичной ссылки (`/storage/v1/object/public/<bucket>/<path>`) и открывают
  объект короткоживущим signed-URL. Legacy-файлы не шифровались, поэтому
  расшифровка им не нужна. Внешние ссылки (giphy и т.п.) проходят как есть.
- **Свой профиль «не показывал» новое фото после сохранения**:
  `settings-modal.tsx` собирал `EditableProfile` из `user_metadata` и не
  прокидывал `avatar_storage_path`/`avatar_nonce`/`avatar_mime` (и
  `activity_cover_path`/`activity_cover_nonce`), а `ProfileViewer` показывала
  только `profile.avatar_url`. После загрузки нового аватара `avatar_url = null`
  → вместо картинки показывались инициалы (выглядело как «фото не отправилось»).
  Все аватары/обложки (`profile-edit-panel.tsx`, `profile-view-panel.tsx`,
  аватар в сайдбаре `app/app/page.tsx`, обложки в списке треков) переведены на
  `SecureAvatar`/`SecureImage`.
- **Реальная причина ошибки сохранения была не видна**: `handleSave` гасил её
  в общий тост «Не удалось сохранить профиль» — теперь показывает текст ошибки.

#### Исправлено (сборка)
- **`pnpm build` падал на type-check** (`hooks/echo/types.ts`): у `Message`
  отсутствовали поля `call_status` / `call_duration`, хотя они используются в
  `hooks/echo/use-messages.ts` (оптимистичный `reply_to`) и
  `components/echo/app/message-bubble.tsx`. Из-за этой ошибки Tauri-сборка не
  проходила вовсе → приложение продолжало запускаться со старым `out/`, что и
  давало ощущение «всё отвалилось». Типы дополнены, `tsc --noEmit` и
  `next build` проходят.

#### Добавлено
- **`ensureMediaKeyReady()`** (`lib/media.ts`): перед шифрованием медиа
  проверяет `media_key_status` и, если ключа нет, пытается выполнить
  device-bound `crypto_restore_key` для активной сессии. Медиа-ключ =
  `HKDF(E2EE seed, "echo/media")`, поэтому без загруженного сида шифровать
  нечем. Если ключ получить не удалось — бросается понятная ошибка
  («Медиа-ключ не загружен…»), а не общий toast.

## [0.3.0] - 2026-09-18
### Shield Media, голосовые, файлы и raw-bytes IPC — полный E2EE-контур медиа

#### Добавлено
- **Системное открытие файлов на мобильных** (`src-tauri/src/file_open.rs`):
  команды `open_file_system(path, mime)` и `open_file_ios(path)`.
  • **Android** — Kotlin-мост `MainActivity.echoOpenFileExternally(path, mime)`:
    `FileProvider.getUriForFile()` (content://, authority = `${packageName}.fileprovider`)
    + `Intent.createChooser(ACTION_VIEW)` с `FLAG_GRANT_READ_URI_PERMISSION` —
    юзер выбирает приложение, как в Telegram. Rust вызывает метод через JNI
    (`with_webview` → UI-поток) и маппит коды 0/1/2/3 на контракт ошибок
    (`file-not-found`, `no-app-for-mime`). mime пустой → `application/octet-stream`.
    Почему не чистый JNI из Rust: wry грузит классы кастомным app-classloader —
    резолюция androidx-методов (`FileProvider.getUriForFile`) из Rust ловит
    `NoSuchMethodError`. Kotlin видит androidx напрямую (рядом с FCM-мостом).
    ⚠ `-keep class com.theravanz.echo_tauri.MainActivity { *; }` в
    `proguard-rules.pro` ОБЯЗАТЕЛЕН: R8 в release (`isMinifyEnabled = true`)
    вырезает метод → `NoSuchMethodError` на UI-потоке → FATAL-краш.
  • **iOS** — Swift-мост `gen/apple/Sources/app/EchoFileOpener.swift`
    (`@_cdecl("echo_open_file_ios")`): `QLPreviewController` с одним `QLPreviewItem`,
    презентация модалкой поверх rootViewController с анимацией (системный предпросмотр).
    Rust вызывает его через `run_on_main_thread` (UIKit — только main thread) и ждёт код ответа.
    tauri-plugin-скелет не нужен: Swift-файл компилируется в тот же бинарник.
  • На не-мобильных таргетах обе команды → `Err("unsupported")`; desktop-путь `openPath` не тронут.
- `gen/android/.../res/xml/file_paths.xml`: корни `cache-path` (AppCache = `Activity.getCacheDir()`,
  куда пишет `ensureCachedFile`), `files-path`, `external-cache-path`, `external-files-path`,
  `external-path` — иначе `getUriForFile()` падает с IllegalArgumentException.
- `<queries>` (ACTION_VIEW + `mimeType="*/*"`) в `AndroidManifest.xml`: без него на Android 11+
  `queryIntentActivities()` не видит чужие приложения и проверка «нет вьюера» врала бы.
- **Мобильная диагностика логов (Rust + JS в release)**:
  • `tauri-plugin-log` инициализируется на Android/iOS **всегда** (не только
    debug): Android → Stdout таргет уходит в `android_logger` → `adb logcat`,
    iOS → os_log → Console.app. Без этого release-сборка немая — JNI-сбои
    не видно. Capability `log:default` добавлена в `capabilities/default.json`.
  • `components/echo/app/log-bridge.tsx` (`<LogBridge />` в `app/layout.tsx`):
    форвардер `console.log/info/warn/error` → `plugin:log|log` — любой
    console-вывод фронтенда виден в системном логе мобильной сборки
    (`[webview:console.log]` в logcat). StrictMode-safe (рестор оригиналов).
- `app/layout.tsx`: смонтирован `<Toaster />` (sonner) — раньше его не было,
  все `toast()` молча терялись: ошибки открытия файлов не показывались на экране.
- `lib/files.ts`: пустой mime перед системным открытием →
  `application/octet-stream` (иначе Android Intent падает на null-mime).
- **Локальные шрифты**: `next/font/google` (Geist/GeistMono с fonts.gstatic.com)
  → пакет `geist` (`geist/font/sans`, `geist/font/mono`), те же CSS-переменные
  `--font-geist-sans/--font-geist-mono`. Сборка больше не падает и не требует
  сети: Turbopack падал на офлайн-скачивании woff2 (11 ошибок module-not-found).
- **Мини-плеер аудио-файлов** (`components/echo/app/audio-file-bubble.tsx`): файлы с
  `meta.mime.startsWith("audio/")` играются прямо в баббле — круглая Play/Pause, ЛИНЕЙНЫЙ
  прогресс-бар (волна осталась только у голосовых, чтобы их не путать), длительность из
  `loadedmetadata` («—:—» пока неизвестна), seek кликом по бару, повтор после конца — с начала,
  спиннер на месте кнопки при загрузке. Ленивая загрузка: сеть/расшифровка только по первому
  Play (`ensureCachedFile` → `readFile` → `blob:` URL); blob живёт в компоненте и
  `revokeObjectURL()` на размонтировании (глобального кэша, как `voiceUrlCache`, нет).
- **Клиентское шифрование медиа (Rust `media.rs`)**: медиа шифруется
  AES-256-GCM **до** загрузки в Supabase Storage. Медиа-ключ —
  детерминированный `HKDF-SHA256(ikm = E2EE seed, info = "echo/media")`
  из уже загруженного в `KeyStore` сида: ключ никогда не покидает Rust.
  Команды: `media_encrypt`, `media_decrypt`, `media_key_status`.
  Unit-тесты: roundtrip + отказ на чужом ключе.
- **Приватные bucket'ы + RLS** (`0007_media_privacy.sql`):
  `avatars`, `tracks`, `publications`, `stories` → `public = false`.
  Чтение — только аутентифицированным через короткоживущий signed-URL,
  запись/удаление — только владельцу. По прямой ссылке — только шифротекст.
- **Фронтенд-слой Shield**: `lib/media.ts` (encrypt/decrypt/compress),
  `hooks/echo/use-secure-media.ts` (`loadSecureMediaUrl` +
  `useSecureMediaUrl`), компоненты `secure-image.tsx` / `secure-avatar.tsx`.
- **Сжатие «как в Telegram»**: canvas-ресайз + WebP Q82
  (аватар ≤512px, обложки ≤1000px, публикации/истории ≤1440px);
  в БД — `storage_path` + `nonce` + `mime` вместо публичных URL
  (`0008_media_columns.sql`).
- **Голосовые сообщения (E2EE + Shield-хранение)**: hold-to-record
  (touch + mouse), свайп вверх → закрепление, свайп влево → отмена,
  живые круги громкости (WebAudio AnalyserNode, без ререндеров).
  Запись — webm/opus (Chromium) или mp4 (WebKit), mime в мете.
- **Файловые сообщения (≤10 МБ)**: прогресс-кольцо в TG-стиле
  (отмена/пауза/повтор), seek-плеер голосовых, drag & drop файлов
  в окно (desktop): геометрический hit-test, блюр-оверлей ChatArea,
  подсветка чата + отложенное открытие (600 мс).
- **Загрузка**: TUS-probe с авто-fallback на POST + ретраи при обрыве
  сети (~64 с). Кэш в AppCache, открытие системным приложением,
  reveal в Finder как fallback, «Скачать» в Downloads из контекст-меню.
- `lib/files.ts` → `openFileMessage`: платформенная ветка (`openPlatform()`):
  android → `invoke("open_file_system", { path: abs, mime })`, ios → `invoke("open_file_ios", { path: abs })`,
  desktop → прежний `openPath`. Абсолютный путь логируется в `[OPEN-MOBILE]` ДО вызова;
  ошибки мобильной ветки → тост «Нет приложения для этого файла» / «Не удалось открыть файл».
- `message-bubble.tsx`: `FileBubble` ветвится по mime — `audio/*` (и файл уже залит,
  `!uploadState`) → `AudioFileBubble`, всё остальное (video/*, документы, архивы) → как было.
  `VoiceBubble`, `ensureCachedFile`, `keyUserFor`, `meta.to` не тронуты (инварианты целы).
- **Raw-bytes IPC для медиа**: `crypto_encrypt_bytes` /
  `crypto_decrypt_bytes` (raw body: `[32B pub][plain]` → `[24B nonce][ct]`)
  — desktop/iOS; `crypto_*_bytes_json` (base64) — Android (raw body там
  невозможен). Общая криптология в `encrypt_inner`/`decrypt_inner` →
  шифротекст `v: 2` идентичен на всех транспортах
  (кросс-инвариант зафиксирован тестом).
- Лимит 10 МБ на трёх уровнях (клиент, бакет, TUS-Upload-Length);
  удаление медиа из Storage при «удалить у всех».

#### Исправлено
- **Краш приложения при тапе на файл (Android release)**: R8/minify вырезал
  Kotlin-метод `echoOpenFileExternally` → `NoSuchMethodError` из JNI на
  UI-потоке → FATAL. Лечится keep-правилом в `proguard-rules.pro`
  (см. раздел «Добавлено»); JNI-диагностика дополняет ошибку текстом
  Java-исключения — важен порядок: `exception_occurred()` → `exception_clear()`
  → только потом `toString()` (с pending-exception JNI-вызовы тихо фейлятся
  и текст теряется).
- **Немые ошибки открытия файлов**: `<Toaster />` не был смонтирован —
  тосты «Не удалось открыть файл» не показывались; Rust-логи не писались
  в logcat в release-сборке (плагин логов инициализировался только в debug).
- **Расшифровка медиа строилась неверным DH-секретом** — ключ определяется
  второй стороной (`meta.to` для своих, `sender` для входящих), а не
  sender всегда. Добавлено поле `to` в VoiceMeta/FileMeta.
- Файловые сообщения проходили текстовый decrypt-пайплайн →
  «[E2EE Data Error]»/невидимость после перезагрузки.
- `BaseDirectory.Cache` vs `appCacheDir()` mismatch — файлы «исчезали»
  после перезапуска.
- Context menu не работал на voice/file бабблах.
- Hold-to-record на ПК: очистка hold-таймера при микродвижениях мыши
  отбраковывала запись — таймер чистится только для touch.
- Починен тест `device_bound_roundtrip_and_hwid_change` в `crypto.rs`.

#### Изменено
- Медиа-конвейер (voice/files) переведён с двойного base64 на сырые
  байты: −25% IPC payload, −62% пиковая память JS на 7.4 МБ файле.
  Мета: `v: 2`; legacy-сообщения играются через старый путь.
- Транспорт IPC выбирается детерминированно по UA (Android → json,
  остальные → raw). Транспорт не влияет на формат хранения.
- Отображение защищённого медиа подключено: профиль (3 уровня аватара),
  шапка чата, сайдбар (список + поиск), мини-карточка упоминания,
  обложка «сейчас играет», сетка публикаций.
- Legacy-медиа (залитые по публичным ссылкам) продолжают отображаться
  по прежним ссылкам.

#### Инварианты (НЕ нарушать)
- Hold-таймер записи НЕ отменяется движением мыши (ПК сломан дважды).
- Ключ расшифровки медиа = вторая сторона DH, не sender.
- `String::from_utf8` запрещён в media-командах (plaintext — произвольные
  байты).
- `elementFromPoint` врёт во время нативного drag — только
  getBoundingClientRect.
- over-события Tauri v2 НЕ содержат `paths` — гарды на paths убивают их.
- `BaseDirectory.Cache` ≠ `appCacheDir()` — читать/писать одну директорию.
- JNI-вызовы Android: метод Kotlin-моста (`echoOpenFileExternally`) ищется по
  точному имени — proguard keep для `MainActivity` нельзя снимать; при
  чтении текста Java-исключения сначала `exception_clear()`, потом вызовы
  методов Throwable (иначе пусто).
- `ImageBubble` НЕ имеет onClick — тап по картинке системное открытие не
  вызывает (только `FileBubble`, кроме `audio/*` — там мини-плеер).
- Новый type в `messages_type_check` — только полным списком
  существующих типов.

#### Прочее
- `crypto.rs`: `KEY_SIZE` экспортирован (`pub`) для `media.rs`.
- Транспорт-пробник (raw IPC) на MockRuntime: 5/5; cargo test 18/18;
  Node-тест раскладки байтов 8/8.
- Проверки релиза: `cargo check` (desktop) и `cargo check --target
  aarch64-linux-android` — 0 ошибок (из `file_open.rs` предупреждений нет);
  `npx tsc --noEmit` — чисто. `xcodebuild`/Xcode на Linux-машине недоступен:
  Swift проверен ревью и подключён через `project.pbxproj`; живой прогон
  (PNG/PDF/md/mp4 + mp3) — на устройствах (S25, iPhone 13 Pro).

## [0.2.9] - 2026-09-16
## [Фаза 1] — SQLCipher + версионированные миграции

### Добавлено
- **SQLCipher шифрование БД**: `rusqlite` с feature `bundled-sqlcipher` —
  весь файл `echo.db` зашифрован. Системный `sqlite3 .dump` без ключа
  не возвращает метаданные.
- **Двухслойная модель ключей**: DB-ключ device-bound (Argon2id от HWID +
  соль, расширен через HKDF-SHA256 в sub-key `echo/db-cipher`), Vault-ключ
  от seed пользователя по-прежнему шифрует чувствительные строки
  (seed, токены, OTP). Никакого `PRAGMA rekey` — безопасно для
  мультиаккаунта и boot-до-логина.
- **Собственный connection pool**: 4 пред-ключованных SQLCipher-соединения
  в LIFO-очереди. `PoolGuard` derefs на `rusqlite::Connection`, поэтому
  все 22 существующие `conn.lock()` вызова работают без изменений.
- **Версионированные миграции** (`migrations/V001__initial_schema.sql`,
  `V002__split_auth_progress.sql`): идемпотентные, транзакционные,
  версия хранится в `refinery_schema_history` (version + checksum).
  Запускаются один раз при старте, до инициализации Vault.
- **`secure_store` / `app_settings`**: таблица `auth_progress`
  семантически разделена. `active_theme_id` → `app_settings`
  (публичные настройки внутри зашифрованной БД), всё остальное
  (`seed`, токены, `auth_progress` JSON) → `secure_store`.
  `auth_progress` помечена DEPRECATED, больше не пишется новым кодом.
- **Один разовый миграционный скрипт**: `migrate_legacy_to_sqlcipher()`
  переносит существующие plaintext-БД в SQLCipher. При ошибке старый
  файл **не удаляется** — показывается экран восстановления.
- **HKDF** (`hkdf = "0.12"`) для domain-separated расширения
  device-ключа в под-ключи.

### Изменено
- `Cargo.toml`: `rusqlite` → `features = ["bundled-sqlcipher"]`
- `storage.rs`: `Mutex<Connection>` → `Pool` (4 соединения).
  `run_migrations()` заменяет runtime `CREATE TABLE`/`ALTER TABLE`
  логику в `StorageManager::new()`.
- Порядок init в `lib.rs` сохранён: storage (таблицы + миграции) → vault.

### Безопасность
- HWID-смена: БД становится недоступной (ключ не деривируется) →
  файл архивируется в `echo.db.stale`, recovery мнемоникой.
- Никаких rekey-операций (исключает риск битой БД при прерывании).

### Тесты (все 8 pass)
- `pool_concurrent_queries_no_deadlock` — 8 паралл. потоков, 0 deadlock.
- `legacy_db_migrates_to_sqlcipher_and_reads_back` — миграция данных.

## [0.2.8] - 2026-08-21

### Исправлено (Android)
- **SQLCipher на Android**: `bundled-sqlcipher` в одиночку не собирается под
  `aarch64-linux-android` — SQLCipher падает в дефолтный крипто-бэкенд
  OpenSSL и не может найти `<openssl/crypto.h>` в NDK. Добавлена
  таргетная перегрузка зависимости для Android c
  `bundled-sqlcipher-vendored-openssl`: собирает и статически линкует
  OpenSSL 3 (openssl-src) через openssl-sys, отдаёт заголовки через
  `DEP_OPENSSL_INCLUDE`. Десктоп/iOS не затронуты (системный OpenSSL /
  CommonCrypto). Валидировано: release-сборка `aarch64-linux-android`
  завершается без ошибок (1m45s).
- В `Cargo.lock` добавлены `openssl-src` и `openssl-sys`.

## [0.2.7] - 2026-08-14
## [Фаза 0] — ЭКСТРЕННАЯ ЛИКВИДАЦИЯ УТЕЧЕК КЛЮЧЕЙ

### Шаги:

1.  **Удаленны команды-утечки из `lib.rs`:**
  - `vault_save_private_key`
  - `vault_load_private_key`
  - `crypto::generate_keys_from_mnemonic` (в текущем виде)

2.  **Переписан `crypto.rs`:**
  - Создано `KeyStore` struct, который хранит приватный ключ в `Zeroizing<[u8; 32]>` внутри Rust.
  - Реализованно правильное вычисление публичного ключа через `x25519-dalek` (с clamping по RFC 7748). Устраннено расхождение с tweetnacl-js.
  - Новые команды:
    - `crypto_derive_keys(mnemonic) → { public_key }` (приватный остаётся в KeyStore)
    - `crypto_encrypt(recipient_pubkey, plaintext) → { ciphertext, nonce }`
    - `crypto_decrypt(sender_pubkey, ciphertext, nonce) → plaintext`
    - `crypto_sign(message) → signature`
    - `crypto_verify(sender_pubkey, message, signature) → bool`
  - **НИ ОДНА команда не возвращает приватный ключ или seed.**

3.  **Переписан `vault.rs`:**
  - Убран `vault_save/load_private_key`.
  - Vault теперь шифрует/расшифровывает **только данные БД** (токены, настройки).
  - Ключ Vault деривируется из user credentials (пароль или seed hash), а не device-only. Добавить `vault_derive_key(user_secret)`.
  - При logout: `zeroize()` ключа в памяти + удаление файла `.echo_key.bin`.

4.  **Полная переделка `use-e2ee.ts`:**
  - Удалено `privateKeyRef`, `nacl.box`, `decodeBase64(privateKey)`.
  - Удалено `tweetnacl` и `tweetnacl-util` из `package.json`.
  - Хук становится тонким proxy:
      ```
      encryptMessage(text, recipientId) → invoke('crypto_encrypt', { ... })
      decryptMessage(ciphertext, nonce, senderId) → invoke('crypto_decrypt', { ... })
      ```
  - Фронтенд работает ТОЛЬКО с публичными ключами и шифротекстом.

5.  **Обновлеенно `storage.rs`:**
  - Убрано двойное шифрование seed.
  - Таблица `accounts`: убрана колонка `encrypted_seed`. Seed больше не хранится в БД вообще. Он хранится только в KeyStore в памяти.
  - Если нужно восстановление по seed — mnemonic шифруется Vault-ключом (один слой), но **никогда не передаётся на фронтенд**.

### Критерии завершения Фазы 0:
- [✔] `grep -r "private_key" src-tauri/src/` не находит ни одного возврата приватного ключа в IPC-командах
- [✔] `grep -r "tweetnacl" app/ hooks/ lib/` возвращает пустой результат
- [✔] grep -r "privateKeyRef" hooks/ возвращает пустой результат
- [✔] Unit-тесты в Rust: derive → encrypt → decrypt roundtrip проходит корректно
- [✔] Ручный тест: авторизация → отправка сообщения → получение → расшифровка работают через новый IPC
- [✔] DevTools → Memory → поиск по приватному ключу возвращает 0 результатов

## [0.2.6] - 2026-08-06
### Fixed

### Added
- **Multi-provider geo + VPN detection** (`lib/device-info.ts`): cross-platform detector определяет ОС/браузер/тип устройства, получает гео по IP через цепочку `ipwho.is` → `ipinfo.io` → `ipapi.co` и считает VPN при несовпадении IP-таймзоны и таймзоны устройства. Используется и при регистрации, и в реальном времени в Settings → Devices.
- **Supabase migration `0006_devices.sql`**: `devices.id` изменён с UUID на TEXT (приложение пишет `device_<uuid>_<ts>`), добавлены колонки `device_type`, `os_name`, `browser_name`, `ip_address`, `location`, `timezone`, `is_vpn`, создан уникальный индекс `(user_id, hwid)`, добавлены RLS-политики и SECURITY DEFINER-функция `terminate_device_session` для удаления чужих сессий.

### Changed
- **`lib/db.ts`**: интерфейс `Device` и `saveDevice` расширены новыми полями гео/устройства; SQLite слой теперь принимает и сохраняет `device_type`, `os_name`, `browser_name`, `ip_address`, `location`, `timezone`, `is_vpn`.
- **`src-tauri/src/storage.rs`**: схема SQLite `devices` расширена новыми колонками, добавлена идемпотентная авто-миграция существующих таблиц, `save_device`/`get_devices` возвращают и принимают расширенный набор полей.
- **`app/app/page.tsx`**: при регистрации устройства вызывается `detectDevice(true)` и собираются метаданные ОС/браузера/гео; запись в нативный SQLite и Supabase выполняется через `upsert` по `(user_id, hwid)` с фолбэком на базовый набор колонок; при перелогине метаданные устройства обновляются, а устаревшие локальные записи с другим `hwid` очищаются.
- **Settings → Devices** (`components/echo/app/settings-modal.tsx`): локация/VPN отображается "живым" гео текущего устройства даже если запись в БД устарела; добавлена плашка карантина с таймером, блокирующая смену приватных настроек для новых устройств в течение 32 часов; улучшена иконка платформы (iOS/macOS/Windows/Linux/ChromeOS).

### Security
- **Push diagnostic**: `send-message-push` и `send-call-push` в клиенте (`hooks/echo/use-messages.ts`, `app/app/page.tsx`) теперь логируют результат/ошибку edge-функции с полным контекстом (`e?.context ?? e?.message ?? e`), чтобы видеть 404 (не задеплоена), 500 (секреты FCM) или `skipped: no_device_token` (у получателя нет токена).
- Карантин нового устройства: действия с приватными настройками блокируются до окончания 32-часового периода.
- RLS + SECURITY DEFINER-функция `terminate_device_session` исключают возможность удаления чужих сессий из клиента.
- Гео-детекция не раскрывает детали ошибок внешних сервисов в UI, все фолбэки тихие.

### Fixed
- `invalid input syntax for type uuid: "device_..."` при регистрации устройства — `devices.id` приведён к TEXT в миграции, клиент и Rust пишут строковые идентификаторы.
- Отображение "iOS Chrome" / "Linux armv8l" в списке устройств — канонизация ОС через `userAgent`/`userAgentData` и явная карта иконок.
- Пустые или устаревшие локации/VPN в Devices — теперь показывается live-гео текущей сессии; при VPN-расхождении в `location` сохраняются оба варианта через `/`.

## [0.2.5] - 2026-08-02

### Added
- **Edge Function `send-call-push`** (`supabase/functions/send-call-push/index.ts`): отправляет высокоприоритетный FCM **data-only** пуш для пробуждения Tauri/Rust-бэкенда Android из глубокого сна. Принимает `target_fcm_token`, `room_id`, `caller_id`, `caller_name`, `caller_avatar`; отправляет на `https://fcm.googleapis.com/v1/projects/<PROJECT_ID>/messages:send` с `priority: "high"`, `ttl: "0s"` и объектом `data: { type: "incoming_call", ... }`. Объект `notification` **категорически отсутствует** — только data-payload, чтобы ОС не показывала стандартную шторку и Rust мог сам управлять экраном входящего звонка.
- **Call-log helper** (`hooks/echo/call-log.ts`): общий модуль с `CallLogMeta` (`status: "outgoing" | "incoming" | "missed"`, `duration`, `withVideo`), `parseCallLogJson(content)` (безопасный парсинг с фолбэком в `missed` при повреждённом JSON) и `serializeCallLog(meta)` для подготовки payload перед INSERT.
- **Реальный INSERT логов звонков** в `app/app/page.tsx`: `handleCallLog` теперь сериализует метаданные лога в JSON через `serializeCallLog` и выполняет `supabase.from("messages").insert({ ..., type: "call_log", status: "sent" })` вместо оптимистичного append-only в локальный стейт.

### Changed
- **E2EE-пайплайн защищён от `call_log`**:
  - `hooks/echo/use-messages.ts` (fetch истории): добавлен байпас `if (m.type === "call_log")` — для таких сообщений `decryptMessage` не вызывается, вместо этого парсится незашифрованный JSON из `content` и добавляются `call_status`/`call_duration`. Для остальных типов дешифратор обёрнут в `try/catch` (возвращает `"[E2EE Error]"` вместо падения при гонке ключей или bad-padding).
  - `hooks/echo/use-realtime.ts` (INSERT и UPDATE события): добавлен байпас `call_log` в оба обработчика (`postgres_changes` INSERT и UPDATE). Для `call_log`: парсится JSON, сообщение доставляется в чат через `onNewMessage`/`onUpdateMessage` с полями `call_status`/`call_duration`, а в шторку уведомлений передаётся пустая строка (логи не должны отображаться в системных уведомлениях). Для остальных сообщений E2EE-дешифратор работает без изменений.

### Security
- Логи звонков (`type: "call_log"`) **не шифруются E2EE** — поле `content` хранит plain JSON с системными метаданными (`status`, `duration`, `withVideo`). Это сознательное решение: дешифратор `nacl.box.open` вызывается только для приватных сообщений; для системных данных вызов исключён, что исключает падение дешифратора на неожиданных типах и предотвращает утечку padding-ошибок в консоль.
- Edge-функция валидирует входные поля (400 на `missing required fields`), проверяет наличие `FIREBASE_PROJECT_ID`/`FIREBASE_ACCESS_TOKEN` в окружении (500 при misconfiguration) и не раскрывает внутренние детали ошибок FCM клиенту.
- CORS настроен на `Access-Control-Allow-Origin: "*"` + allowlisted методы `POST, OPTIONS` и заголовки `authorization, x-client-info, apikey, content-type`.

---


## [0.2.4] - 2026-08-02

### Added
- **QR-based E2EE key exchange** between desktop (Tauri/React) and mobile (Rust): dynamic QR code replaces the old `echo.app` stub. Desktop generates an ephemeral X25519 keypair via tweetnacl, renders a QR with `app://auth?session_id=<id>&web_pub_key=<base64url>` and subscribes to a Supabase Realtime channel `auth_<id>` via `postgres_changes`.
- **Mobile QR scanner** (`components/echo/app/qr-login-scanner.tsx`): in-app camera scanner using `jsQR`, integrated into Settings → Devices. Parses the deep-link QR, invokes the Rust backend to encrypt the local E2EE key and broadcasts it to the desktop.
- **Rust QR auth module** (`src-tauri/src/qr_auth.rs`): new Tauri command `qr_send_e2ee_key` — loads the E2EE key from the local vault, generates an ephemeral `crypto_box` (XSalsa20-Poly1305 / X25519, tweetnacl-compatible) keypair, encrypts the key, and sends the payload to Supabase via `reqwest` POST to `broadcast_message` RPC.
- **Supabase Realtime transport**: new migration `0003_auth_broadcasts.sql` — `auth_broadcasts` table + `broadcast_message` SECURITY DEFINER RPC + `ALTER PUBLICATION supabase_realtime ADD TABLE auth_broadcasts`. Removes the need for a dedicated WebSocket signaling server.
- **Android CAMERA permission** (`AndroidManifest.xml`): required for the in-app QR scanner.

### Changed
- **QR payload format**: switched from hex to base64url for `web_pub_key`, and shortened query params to `s` (session_id) and `k` (web_pub_key), reducing QR density from version 25+ to version 11 (61×61 modules).
- **QR code size**: increased from 140px to 220px for better mobile camera readability.
- **Camera constraints**: scanner now requests `facingMode: "environment"` with `ideal` width/height 1280×720 and `audio: false`, preferring the main rear camera over ultra-wide (0.6×) lenses.
- **Settings modal**: added "Scan QR to Sign In" button under Devices; scanner overlays the modal without clipping.
- **Vault migration**: private key is now migrated from `localStorage` to Tauri vault before QR login if needed (`migratePrivateKeyToVault`), fixing "Vault is empty" errors for users who previously stored keys in localStorage.

### Fixed
- QR code unscannable on mobile due to excessive density (139 hex chars in 140px QR).
- Ultra-wide camera (0.6×) failing to focus at close range during QR scan.
- `savePrivateKey` silently swallowing vault errors and falling back to localStorage; now throws so the caller can handle the failure.
- Scanner overlay clipped by `overflow-hidden` on the Settings modal (moved overlay to sibling level + added `stopPropagation`).

### Security
- End-to-end encryption: the shared secret is derived via X25519 Diffie-Hellman (ephemeral keypairs) and the E2EE key is sealed with XSalsa20-Poly1305. Supabase only sees ciphertext; keys never leave the devices.
- Ephemeral key material (`webKeyPairRef`) is zeroized from memory after successful exchange or component unmount.
- `broadcast_message` RPC validates that channel names start with `auth_` and uses `SECURITY DEFINER` to prevent privilege escalation.

---

## [0.2.3] - 2026-07-30

### Added
- Public profile page `/p?u=[username]`: sticky header with full Echo logo and a "Скачать" button, avatar, display name, bio and channel subscribers count.
- Primary action button on profile page: "Написать сообщение" (user) / "Перейти в канал" (channel) — checks Supabase session and opens the chat, or redirects to `/auth?returnTo=/p?u=[username]`.
- Secondary button "Открыть в браузере" on profile page — opens the public web profile at `https://echo-mes.vercel.app/@username`.
- Text & Icon color override system: new CSS class `echo-color-override` on `<body>` remaps hardcoded `text-white/X`, `bg-white/X`, and `border-white/X` utilities to theme CSS variables (`--icon-primary`, `--icon-muted`, `--surface-white`) via `color-mix(in oklch, ...)`, so theme colors now affect text and icons without reload.
- New **Block 6 — Text & Icon Colors** in Interface Settings: toggle "Override Hardcoded Colors", "Text Sharpness / Contrast" slider (maps to `--text-sharpness`), "Sync All Text Colors" button, and 7 color pickers (Primary Text, Muted Text, Card Text, Sidebar Text, Icon Primary, Icon Muted, Surface White).
- Exported `applyColorOverride(enabled: boolean)` in `lib/themes/engine.ts`.
- Added `colorOverrideEnabled` and `textSharpness` fields to `LocalThemeState` and wired them through persist/load, export/import, and Supabase sync.
- Settings modal badges: **Beta** for Interface and Alerts; **In Development** for Storage, Network, and Language.
- Settings navigation restructure: Privacy and Devices moved under **Security**.
- Desktop Settings sidebar: Security is now a collapsible accordion with expandable Privacy/Devices sub-items.
- Mobile Settings: Security opens as a separate fullscreen drill-down screen/modal with Privacy and Devices choices.
- Chat wallpapers now use theme-aware colors (`--chat-wallpaper`, `--chat-wallpaper-overlay`, `--icon-primary`) so they adapt to light/dark themes.

### Changed
- `app/p/`: converted dynamic route `[username]` to a static route with a `u` query parameter, because `output: 'export'` (static export for Tauri) does not support runtime dynamic segments.
- `app/p/page.tsx`: new server entry that renders the client component.
- `app/p/PublicProfilePage.tsx`: client component now reads `useSearchParams().get('u')` (wrapped in `<Suspense>` as required by Next 16); rebuilt profile card with sticky header, primary action and browser fallback.
- Deep-link handlers in `app/page.tsx` and `app/app/page.tsx`: all `/p/[username]` navigations replaced with `/p?u=[username]` (including `returnTo`).
- `app/globals.css`: added ~100 new CSS override rules under `body.echo-color-override` plus `--text-sharpness` default in `:root`.
- `components/echo/app/interface-settings.tsx`: extended color items with `TEXT_ICON_ITEMS`, updated theme init/load, preset export/import, and cloud sync to include new override fields.
- `components/echo/app/settings-modal.tsx`: added `Badge` component, `isSecurity` section grouping, `securityExpanded` desktop accordion state, and mobile Security drill-down view.
- `components/echo/app/chat-wallpaper.tsx`: replaced hardcoded dark gradients with theme-aware CSS variables so wallpapers follow the active theme.
- `components/echo/app/mobile-tab-bar.tsx`: restyled hotbar to use theme-aware background and active/muted foreground colors; added active indicator pill.
- `components/echo/app/chat-sidebar.tsx`: replaced hardcoded `text-white/...` in search inputs/placeholders with `text-foreground`, `text-muted-foreground`, `hover:bg-primary/5`, etc., for light-theme readability.

### Fixed
- `GET /p/[username]` returned HTTP 500 ("missing exported function generateStaticParams()" / "dynamicParams: true cannot be used with output: export"). Resolved by moving to a static route + query param.
- Cold start deep-link bug where links were ignored for already authenticated users.
- Added missing deep-link scheme registration for Android in `tauri.conf.json`.
- Missing `?chat=username` parameter handling in the main app (now automatically opens the requested chat).
- UX: User is now redirected directly to the chat after authentication if coming from a profile link.
- Removed unused `Share2`/`Copy` icon imports and the "Скопировать ссылку" button from the profile page.
- TypeScript compilation clean (`npx tsc --noEmit` 0 errors) and Rust check clean (`cargo check` 0 errors) after adding the override system.
- Chat wallpaper dark gradient bleed on light theme; wallpapers now inherit theme colors instead of hardcoded values.
- Mobile hotbar unreadable text on light theme due to hardcoded `text-white/...` utilities.
- Mobile search field unreadable placeholders/borders on light theme due to hardcoded white opacities.

---


## [0.2.2] - 2026-07-28

### Added
- Chat redesign: new message bubbles, improved shell, shadows and states.
- Chat background system: wallpaper presets and background picker.
- Message context menu: reply, edit, copy and related actions.
- Mentions in chat (`@username`) with clickable mini profile cards.
- Profile mini card: avatar, username, display name and bio snippet; separate card styling outside bubble.
- App icon regenerated via `pnpm tauri icon` and linked in app metadata.

### Changed
- `app/layout.tsx`: added app icons.
- `src-tauri/tauri.conf.json`: branding renamed to `Echo`.
- Updated chat/profile panels, accent color helpers and mobile behavior.

### Fixed
- Restored missing/broken app icon after earlier UI changes.
- Bubble/style regressions mentioned in recent bugfix commits.

package com.theravanz.echo_tauri.media

import android.app.Activity
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.util.LruCache
import android.util.Size
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.math.roundToInt

// ─────────────────────── Pure helpers (unit-testable) ───────────────────────

internal const val MEDIA_TYPE_IMAGE = 1
internal const val MEDIA_TYPE_VIDEO = 3

internal const val MEDIA_QUERY_SORT = "DATE_ADDED DESC, _ID DESC"
internal const val MEDIA_LIST_SELECTION = "((media_type = 1 OR media_type = 3) AND _size > 0)"
internal const val GALLERY_MAX_LIMIT = 100
internal const val GALLERY_DEFAULT_LIMIT = 30

/**
 * Разбор непрозрачного id: строго `android:(image|video):<positive long>`.
 * Пути/URI из JS не принимаются.
 */
internal fun parseMediaId(raw: String): ParsedMediaId? {
    val match = MEDIA_ID_REGEX.matchEntire(raw) ?: return null
    val id = match.groupValues[2].toLongOrNull() ?: return null
    if (id <= 0L) return null
    return ParsedMediaId(match.groupValues[1], id)
}

internal fun buildMediaId(kind: String, id: Long): String = "android:$kind:$id"

internal data class ParsedMediaId(val kind: String, val id: Long)

internal data class MediaQueryArgs(
    val sortOrder: String,
    /** `limit + 1`: лишняя строка нужна, чтобы вычислить `has_more` без COUNT(*). */
    val fetchLimit: Int,
    val offset: Int,
)

internal fun buildQueryArgs(limit: Int, offset: Int): MediaQueryArgs {
    val safeLimit = limit.coerceIn(1, GALLERY_MAX_LIMIT)
    val safeOffset = offset.coerceAtLeast(0)
    return MediaQueryArgs(MEDIA_QUERY_SORT, safeLimit + 1, safeOffset)
}

/** API 29: пагинация добавляется в строку sortOrder (`LIMIT/OFFSET`). */
internal fun buildLegacySortOrder(args: MediaQueryArgs): String =
    "${args.sortOrder} LIMIT ${args.fetchLimit} OFFSET ${args.offset}"

internal fun hasMoreFromFetched(fetched: Int, limit: Int): Boolean = fetched > limit

internal fun nextOffsetFor(offset: Int, consumed: Int, hasMore: Boolean): Int? =
    if (hasMore) offset + consumed else null

/**
 * EXIF Orientation 5–8 (и углы 90/270) меняют местами ширину/высоту:
 * DTO отдаёт размеры так, как их увидит пользователь.
 */
internal fun normalizeDimensionsForOrientation(
    width: Int,
    height: Int,
    orientation: Int,
): Pair<Int, Int> {
    val swap = orientation in 5..8 ||
        orientation == 90 || orientation == 270 || orientation == -90 || orientation == -270
    return if (swap) height to width else width to height
}

/** Расширение для кэш-копии видео: из имени файла, иначе из mime. */
internal fun extensionForMedia(mime: String?, fileName: String?): String {
    val fromName = fileName
        ?.substringAfterLast('.', "")
        ?.lowercase()
        ?.takeIf { ext ->
            ext.length in 1..5 && ext.all { it in 'a'..'z' || it in '0'..'9' } && ext != "tmp"
        }
    if (fromName != null) return fromName
    val sub = mime
        ?.substringAfter('/', "")
        ?.substringBefore(';')
        ?.trim()
        ?.lowercase()
        .orEmpty()
    return when {
        sub.isEmpty() -> "mp4"
        sub == "quicktime" -> "mov"
        sub == "x-matroska" -> "mkv"
        sub == "3gpp" -> "3gp"
        sub.length in 1..5 && sub.all { it in 'a'..'z' || it in '0'..'9' } -> sub
        else -> "mp4"
    }
}

/**
 * Проекция для чтения одной записи из коллекции Images/Video.
 * `duration` нужен только видео, `orientation` доступна начиная с API 29;
 * лишние колонки на части версий Android приводят к IllegalArgumentException.
 */
internal fun readProjectionForKind(kind: String, withOrientation: Boolean): Array<String> {
    val cols = mutableListOf(
        "_id",
        "media_type",
        "width",
        "height",
        "date_added",
        "mime_type",
        "_display_name",
        "_size",
    )
    if (kind == "video") cols.add("duration")
    if (withOrientation) cols.add("orientation")
    return cols.toTypedArray()
}

private val MEDIA_ID_REGEX = Regex("^android:(image|video):([0-9]{1,19})$")

// ─────────────────────────────── Store ───────────────────────────────

/**
 * Нативный мост галереи Android (MediaStore).
 *
 * Вызывается из Rust (`media_gallery.rs`) через JNI с фонового потока
 * (`spawn_blocking`), поэтому тяжёлые операции не блокируют UI-поток.
 * Единственное исключение — запрос разрешений: `requestPermissions`
 * выполняется строго на UI-потоке через `runOnUiThread`, а фоновый поток
 * ждёт `CountDownLatch` (таймаут 60 с). Результат приходит в
 * `MainActivity.onRequestPermissionsResult` → [onPermissionResult].
 *
 * Наружу каждый публичный метод отдаёт JSON-конверт:
 * `{"ok":true,"data":...}` / `{"ok":false,"error":{"code":"...","message":"..."}}`.
 */
object EchoMediaStore {
    private const val TAG = "EchoMediaStore"
    private const val PREFS = "echo_gallery_perm"
    private const val KEY_REQUESTED = "requested_v1"
    private const val REQUEST_CODE_MEDIA = 0xE0A1

    private const val PERMISSION_TIMEOUT_MS = 60_000L
    private const val THUMB_SIZE = 256
    private const val THUMB_QUALITY = 72
    private const val THUMB_BUDGET_MS = 4_000L
    private const val THUMB_CACHE_CAPACITY = 200
    private const val DIM_CACHE_CAPACITY = 500
    private const val INLINE_LIMIT = 24 * 1024 * 1024
    private const val PICK_SUBDIR = "echo-media-pick"
    private const val COPY_BUFFER = 64 * 1024

    /** 1×1 серый PNG (#27272a) — совпадает с GALLERY_PLACEHOLDER_THUMBNAIL в lib/gallery.ts. */
    const val PLACEHOLDER_THUMBNAIL =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQV9cCAADxAHkS5TrzAAAAAElFTkSuQmCC"

    private const val STATE_GRANTED = "granted"
    private const val STATE_LIMITED = "limited"
    private const val STATE_DENIED = "denied"
    private const val STATE_PROMPT = "prompt"

    @Volatile
    private var appContext: Context? = null

    private val thumbCache = LruCache<String, String>(THUMB_CACHE_CAPACITY)
    private val dimCache = LruCache<Long, IntArray>(DIM_CACHE_CAPACITY)

    private val thumbPool: ExecutorService = Executors.newFixedThreadPool(
        Runtime.getRuntime().availableProcessors().coerceIn(1, 4),
    )

    private val permissionLock = Any()

    @Volatile
    private var pendingPermissionLatch: CountDownLatch? = null

    /** Вызывать из `MainActivity.onCreate`; чистит устаревший кэш в фоне. */
    fun init(context: Context) {
        appContext = context.applicationContext
        thumbPool.execute {
            try {
                cleanupPickCache(appContext!!, System.currentTimeMillis())
            } catch (t: Throwable) {
                Log.w(TAG, "pick cache cleanup failed: ${t.javaClass.simpleName}")
            }
        }
    }

    private fun requireContext(fallback: Context): Context {
        val existing = appContext
        if (existing != null) return existing
        val ctx = fallback.applicationContext
        appContext = ctx
        return ctx
    }

    // ───────────────────────────── list ─────────────────────────────

    fun list(activity: Activity, limit: Int, offset: Int): String {
        return try {
            val safeLimit = limit.coerceIn(1, GALLERY_MAX_LIMIT)
            val safeOffset = offset.coerceAtLeast(0)
            val ctx = requireContext(activity)

            var permission = currentPermission(activity)
            if (permission == STATE_PROMPT) {
                permission = awaitPermissionResult(activity)
            }
            if (permission == STATE_DENIED) {
                return okEnvelope(
                    pageJson(emptyList(), null, false, permission),
                )
            }

            val page = queryPage(ctx, safeLimit, safeOffset, permission)
            okEnvelope(page)
        } catch (e: SecurityException) {
            Log.w(TAG, "list: permission revoked: ${e.javaClass.simpleName}")
            errorEnvelope("permission_denied", "Нет доступа к галерее")
        } catch (t: Throwable) {
            Log.e(TAG, "list failed", t)
            errorEnvelope("native_error", "android list: ${t.javaClass.simpleName}: ${t.message ?: ""}")
        }
    }

    private fun queryPage(
        ctx: Context,
        limit: Int,
        offset: Int,
        permission: String,
    ): JSONObject {
        val resolver = ctx.contentResolver
        val qa = buildQueryArgs(limit, offset)
        val cursor = queryWithProjectionFallback(
            resolver = resolver,
            uri = filesCollectionUri(),
            selection = MEDIA_LIST_SELECTION,
            selectionArgs = null,
            args = qa,
        )
        if (cursor == null) {
            throw IllegalStateException("MediaStore query returned null")
        }

        val rows = ArrayList<RawRow>(qa.fetchLimit)
        try {
            while (rows.size < qa.fetchLimit && cursor.moveToNext()) {
                val row = readRow(cursor) ?: continue
                rows.add(row)
            }
        } finally {
            cursor.close()
        }

        val hasMore = hasMoreFromFetched(rows.size, limit)
        val pageRows = if (rows.size > limit) rows.subList(0, limit) else rows
        val resolved = pageRows.mapNotNull { row -> resolveRow(ctx, row) }
        val assets = buildAssetsWithThumbnails(ctx, resolved)
        val nextOffset = nextOffsetFor(offset, pageRows.size, hasMore)

        val items = JSONArray()
        for (asset in assets) items.put(assetToJson(asset))
        return JSONObject().apply {
            put("items", items)
            put("nextOffset", if (nextOffset == null) JSONObject.NULL else nextOffset)
            put("hasMore", hasMore)
            put("permission", permission)
        }
    }

    /**
     * Список строится строго по primary-хранилищу: непрозрачный id
     * `android:<kind>:<MediaStore _id>` не содержит имя тома, а id из разных
     * volume могут совпадать. Синтетический `VOLUME_EXTERNAL` объединяет SD-карту
     * и primary, из-за чего read() потом открывал чужую/несуществующую запись.
     */
    private fun filesCollectionUri(): Uri {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Files.getContentUri("external")
        }
    }

    // ───────────────────────────── read ─────────────────────────────

    fun read(activity: Activity, rawId: String): String {
        return try {
            val parsed = parseMediaId(rawId)
                ?: return errorEnvelope("invalid_argument", "Некорректный идентификатор медиа")
            val ctx = requireContext(activity)

            val permission = currentPermission(activity)
            if (permission != STATE_GRANTED && permission != STATE_LIMITED) {
                return errorEnvelope("permission_denied", "Нет доступа к галерее")
            }

            val resolver = ctx.contentResolver
            val row = queryRowById(resolver, parsed)
                ?: return errorEnvelope("not_found", "Файл не найден в галерее")
            val expectedType = if (parsed.kind == "video") MEDIA_TYPE_VIDEO else MEDIA_TYPE_IMAGE
            if (row.mediaType != expectedType) {
                return errorEnvelope("not_found", "Файл не найден в галерее")
            }

            val resolved = resolveRow(ctx, row)
                ?: return errorEnvelope("not_found", "Не удалось определить параметры файла")
            val thumbUrl = getOrGenerateThumbnailSync(ctx, resolved)
            val asset = AssetOut(
                id = rawId,
                mediaType = row.mediaType,
                width = resolved.width,
                height = resolved.height,
                durationMs = if (row.mediaType == MEDIA_TYPE_VIDEO) resolved.durationMs else null,
                thumbnailUrl = thumbUrl,
                createdAt = row.createdAt,
            )
            val assetJson = assetToJson(asset)

            if (row.mediaType == MEDIA_TYPE_IMAGE) {
                val mime = row.mime?.takeIf { it.isNotBlank() } ?: "image/jpeg"
                val fileName = row.displayName?.takeIf { it.isNotBlank() } ?: "image_${row.id}.jpg"

                // Большие фото не отдаём ошибкой too_large: читаем поток
                // ContentResolver в AppCache и возвращаем cachedPath — так же,
                // как видео. Иначе фото > 24 МБ (48/108 МП) вообще нельзя открыть.
                val knownTooLarge = row.size > INLINE_LIMIT
                val inline = if (knownTooLarge) null else readImageBytes(ctx, resolved.uri)
                if (inline == null && !knownTooLarge) {
                    return errorEnvelope("not_found", "Файл не найден в галерее")
                }
                if (inline != null && inline.isEmpty()) {
                    return errorEnvelope("not_found", "Файл пуст")
                }
                if (inline != null && inline.size <= INLINE_LIMIT) {
                    val data = JSONObject().apply {
                        put("asset", assetJson)
                        put("mime", mime)
                        put("fileName", fileName)
                        put("size", inline.size.toLong())
                        put("dataBase64", Base64.encodeToString(inline, Base64.NO_WRAP))
                        put("cachedPath", JSONObject.NULL)
                    }
                    okEnvelope(data)
                } else {
                    val copied = copyToCache(ctx, resolved.uri, rawId, row)
                        ?: return errorEnvelope("not_found", "Файл не найден в галерее")
                    val data = JSONObject().apply {
                        put("asset", assetJson)
                        put("mime", mime)
                        put("fileName", fileName)
                        put("size", copied.length())
                        put("dataBase64", JSONObject.NULL)
                        put("cachedPath", copied.absolutePath)
                    }
                    okEnvelope(data)
                }
            } else {
                val copied = copyToCache(ctx, resolved.uri, rawId, row)
                    ?: return errorEnvelope("not_found", "Файл не найден в галерее")
                val mime = row.mime?.takeIf { it.isNotBlank() } ?: "video/mp4"
                val fileName = row.displayName?.takeIf { it.isNotBlank() }
                    ?: "video_${row.id}.${extensionForMedia(mime, null)}"
                val data = JSONObject().apply {
                    put("asset", assetJson)
                    put("mime", mime)
                    put("fileName", fileName)
                    put("size", copied.length())
                    put("dataBase64", JSONObject.NULL)
                    put("cachedPath", copied.absolutePath)
                }
                okEnvelope(data)
            }
        } catch (e: SecurityException) {
            Log.w(TAG, "read: permission revoked: ${e.javaClass.simpleName}")
            errorEnvelope("permission_denied", "Нет доступа к галерее")
        } catch (t: Throwable) {
            Log.e(TAG, "read failed", t)
            errorEnvelope("native_error", "android read: ${t.javaClass.simpleName}: ${t.message ?: ""}")
        }
    }

    private fun queryRowById(resolver: ContentResolver, parsed: ParsedMediaId): RawRow? {
        val uri = contentUriForKind(parsed.kind, parsed.id)
        // Проекция зависит от типа: у Images до API 29 нет колонки duration,
        // а orientation появилась только в API 29 — иначе query падает
        // IllegalArgumentException и чтение фото превращается в native_error.
        val canUseOrientation = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val cursor = try {
            resolver.query(uri, readProjectionForKind(parsed.kind, canUseOrientation), null, null, null)
        } catch (e: Exception) {
            Log.w(TAG, "single query with orientation failed: ${e.javaClass.simpleName}")
            resolver.query(uri, readProjectionForKind(parsed.kind, false), null, null, null)
        } ?: return null
        try {
            if (!cursor.moveToFirst()) return null
            val row = readRow(cursor) ?: return null
            // Убеждаемся, что вернулась именно запрошенная запись.
            if (row.id != parsed.id) return null
            return row
        } finally {
            cursor.close()
        }
    }

    private fun readImageBytes(ctx: Context, uri: Uri): ByteArray? {
        val stream = openMediaStream(ctx, uri) ?: return null
        return stream.use { readLimited(it, INLINE_LIMIT + 1) }
    }

    /**
     * Открыть оригинал через ContentResolver (Scoped Storage friendly):
     * никаких путей из MediaStore.DATA и прямого доступа к /storage/emulated/0.
     * На некоторых прошивках item-URI коллекции Images/Video не открывается —
     * пробуем Files-URI того же primary-тома.
     */
    private fun openMediaStream(ctx: Context, uri: Uri): InputStream? {
        val resolver = ctx.contentResolver
        try {
            resolver.openInputStream(uri)?.let { return it }
        } catch (e: Exception) {
            Log.w(TAG, "openInputStream failed for $uri: ${e.javaClass.simpleName}: ${e.message ?: ""}")
        }
        val fallbackUri = runCatching {
            val id = ContentUris.parseId(uri)
            val files = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            } else {
                MediaStore.Files.getContentUri("external")
            }
            ContentUris.withAppendedId(files, id)
        }.getOrNull()
        if (fallbackUri != null && fallbackUri != uri) {
            try {
                resolver.openInputStream(fallbackUri)?.let { return it }
            } catch (e: Exception) {
                Log.w(TAG, "openInputStream fallback failed for $fallbackUri: ${e.javaClass.simpleName}: ${e.message ?: ""}")
            }
        }
        return null
    }

    private fun readLimited(input: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream(minOf(maxBytes, 256 * 1024))
        val buffer = ByteArray(COPY_BUFFER)
        var total = 0
        while (total < maxBytes) {
            val want = minOf(buffer.size, maxBytes - total)
            val read = input.read(buffer, 0, want)
            if (read < 0) break
            if (read == 0) continue
            out.write(buffer, 0, read)
            total += read
        }
        return out.toByteArray()
    }

    private fun copyToCache(
        ctx: Context,
        uri: Uri,
        rawId: String,
        row: RawRow,
    ): File? {
        val dir = File(ctx.cacheDir, PICK_SUBDIR)
        if (!dir.exists() && !dir.mkdirs()) {
            throw IllegalStateException("cannot create $PICK_SUBDIR")
        }
        val ext = extensionForMedia(row.mime, row.displayName)
        val hash = sha1Hex(rawId)
        val dest = File(dir, "$hash.$ext")
        val tmp = File(dir, "$hash.$ext.tmp")
        val input = openMediaStream(ctx, uri) ?: return null

        try {
            input.use { ins ->
                FileOutputStream(tmp).use { out ->
                    val buffer = ByteArray(COPY_BUFFER)
                    while (true) {
                        val read = ins.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        out.write(buffer, 0, read)
                    }
                    out.flush()
                }
            }
            if (tmp.length() <= 0L) {
                tmp.delete()
                return null
            }
            if (dest.exists() && !dest.delete()) {
                // Не критично: renameTo ниже перезапишет/упадёт, обработаем копией.
                Log.w(TAG, "cannot delete old cached video ${dest.name}")
            }
            if (!tmp.renameTo(dest)) {
                tmp.copyTo(dest, overwrite = true)
                tmp.delete()
            }
            if (!dest.exists() || dest.length() <= 0L) return null
            return dest
        } catch (t: Throwable) {
            try {
                if (tmp.exists()) tmp.delete()
            } catch (_: Throwable) {
            }
            throw t
        }
    }

    private fun sha1Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-1").digest(input.toByteArray(Charsets.UTF_8))
        val chars = "0123456789abcdef"
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xFF
            sb.append(chars[v ushr 4])
            sb.append(chars[v and 0x0F])
        }
        return sb.toString()
    }

    // ─────────────────────────── permissions ───────────────────────────

    private fun requiredReadPermissions(): Array<String> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            arrayOf(
                android.Manifest.permission.READ_MEDIA_IMAGES,
                android.Manifest.permission.READ_MEDIA_VIDEO,
            )
        } else {
            arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    private fun permissionRequestList(): Array<String> {
        val list = requiredReadPermissions().toMutableList()
        if (Build.VERSION.SDK_INT >= 34) {
            list.add(android.Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        }
        return list.toTypedArray()
    }

    private fun isGranted(context: Context, permission: String): Boolean =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun currentPermission(activity: Activity): String {
        val required = requiredReadPermissions()
        if (required.all { isGranted(activity, it) }) return STATE_GRANTED

        // Android 14+: частичный доступ «Выбрать фото и видео» даёт
        // READ_MEDIA_VISUAL_USER_SELECTED при отказе от полного доступа.
        if (Build.VERSION.SDK_INT >= 34 &&
            isGranted(activity, android.Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        ) {
            return STATE_LIMITED
        }
        // Частичная выдача (например, только фото в настройках) — тоже limited.
        if (required.any { isGranted(activity, it) }) return STATE_LIMITED

        val requested = activity
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getBoolean(KEY_REQUESTED, false)
        return if (requested) STATE_DENIED else STATE_PROMPT
    }

    private fun canRequestAgain(activity: Activity): Boolean {
        if (currentPermission(activity) == STATE_LIMITED) return true
        val missing = requiredReadPermissions().filter { !isGranted(activity, it) }
        if (missing.isEmpty()) return false
        val requested = activity
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getBoolean(KEY_REQUESTED, false)
        if (!requested) return true
        return missing.any { activity.shouldShowRequestPermissionRationale(it) }
    }

    /**
     * Запускает системный запрос на UI-потоке и ждёт результат на текущем
     * (фоновом) потоке. Параллельные вызовы присоединяются к уже идущему
     * запросу вместо повторного показа диалога.
     */
    private fun awaitPermissionResult(activity: Activity): String {
        var created = false
        val latch: CountDownLatch
        synchronized(permissionLock) {
            val existing = pendingPermissionLatch
            if (existing != null) {
                latch = existing
            } else {
                latch = CountDownLatch(1)
                pendingPermissionLatch = latch
                created = true
            }
        }

        if (created) {
            markPermissionRequested(activity)
            val permissions = permissionRequestList()
            activity.runOnUiThread {
                try {
                    activity.requestPermissions(permissions, REQUEST_CODE_MEDIA)
                } catch (t: Throwable) {
                    Log.e(TAG, "requestPermissions failed", t)
                    synchronized(permissionLock) {
                        if (pendingPermissionLatch === latch) pendingPermissionLatch = null
                    }
                    latch.countDown()
                }
            }
        }

        try {
            val completed = latch.await(PERMISSION_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            if (!completed) {
                Log.w(TAG, "permission request timed out after ${PERMISSION_TIMEOUT_MS}ms")
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }

        synchronized(permissionLock) {
            if (pendingPermissionLatch === latch) pendingPermissionLatch = null
        }
        return currentPermission(activity)
    }

    private fun markPermissionRequested(activity: Activity) {
        activity
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(KEY_REQUESTED, true)
            .apply()
    }

    /** Вызывать из `MainActivity.onRequestPermissionsResult`. */
    fun onPermissionResult(requestCode: Int, grantResults: IntArray?) {
        if (requestCode != REQUEST_CODE_MEDIA) return
        val latch: CountDownLatch?
        synchronized(permissionLock) {
            latch = pendingPermissionLatch
            pendingPermissionLatch = null
        }
        latch?.countDown()
    }

    fun requestPermission(activity: Activity): String {
        return try {
            var state = currentPermission(activity)
            if (state == STATE_GRANTED) return permissionEnvelope(state)

            if (state == STATE_PROMPT || canRequestAgain(activity)) {
                // Повторный системный запрос (после первого отказа с
                // shouldShowRequestPermissionRationale == true или limited).
                state = awaitPermissionResult(activity)
            } else {
                // Постоянный отказ («больше не спрашивать») — открываем
                // экран настроек приложения.
                openAppSettings(activity)
            }
            permissionEnvelope(state)
        } catch (t: Throwable) {
            Log.e(TAG, "requestPermission failed", t)
            errorEnvelope("native_error", "android permission: ${t.javaClass.simpleName}: ${t.message ?: ""}")
        }
    }

    private fun openAppSettings(activity: Activity) {
        // Запуск активити — всегда на UI-потоке (метод вызывается из JNI
        // на фоновом потоке).
        activity.runOnUiThread {
            try {
                val intent = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", activity.packageName, null),
                ).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(intent)
            } catch (t: Throwable) {
                Log.e(TAG, "open app settings failed", t)
            }
        }
    }

    // ───────────────────────────── rows ─────────────────────────────

    private val CORE_COLUMNS = arrayOf(
        "_id",
        "media_type",
        "width",
        "height",
        "duration",
        "date_added",
        "mime_type",
        "_display_name",
        "_size",
    )

    private val COLUMNS_WITH_ORIENTATION = CORE_COLUMNS + "orientation"

    private data class RawRow(
        val id: Long,
        val mediaType: Int,
        val width: Int,
        val height: Int,
        val durationMs: Long,
        val dateAddedSeconds: Long,
        val mime: String?,
        val displayName: String?,
        val size: Long,
        val orientation: Int,
    ) {
        val createdAt: Long get() = if (dateAddedSeconds > 0) dateAddedSeconds * 1000L else 0L
    }

    private data class ResolvedRow(
        val row: RawRow,
        val uri: Uri,
        val width: Int,
        val height: Int,
        val durationMs: Long,
    )

    private data class AssetOut(
        val id: String,
        val mediaType: Int,
        val width: Int,
        val height: Int,
        val durationMs: Long?,
        val thumbnailUrl: String,
        val createdAt: Long,
    )

    private fun readRow(cursor: android.database.Cursor): RawRow? {
        val id = cursor.safeLong("_id")
        if (id <= 0L) return null
        val mediaType = cursor.safeInt("media_type")
        if (mediaType != MEDIA_TYPE_IMAGE && mediaType != MEDIA_TYPE_VIDEO) return null
        val duration = if (mediaType == MEDIA_TYPE_VIDEO) cursor.safeLong("duration").coerceAtLeast(0L) else 0L
        return RawRow(
            id = id,
            mediaType = mediaType,
            width = cursor.safeInt("width"),
            height = cursor.safeInt("height"),
            durationMs = duration,
            dateAddedSeconds = cursor.safeLong("date_added").coerceAtLeast(0L),
            mime = cursor.safeString("mime_type"),
            displayName = cursor.safeString("_display_name"),
            size = cursor.safeLong("_size").coerceAtLeast(0L),
            orientation = cursor.safeInt("orientation"),
        )
    }

    private fun android.database.Cursor.safeInt(column: String): Int {
        val idx = getColumnIndex(column)
        if (idx < 0 || isNull(idx)) return 0
        return try {
            getInt(idx)
        } catch (_: Throwable) {
            try {
                getLong(idx).toInt()
            } catch (_: Throwable) {
                0
            }
        }
    }

    private fun android.database.Cursor.safeLong(column: String): Long {
        val idx = getColumnIndex(column)
        if (idx < 0 || isNull(idx)) return 0L
        return try {
            getLong(idx)
        } catch (_: Throwable) {
            try {
                getInt(idx).toLong()
            } catch (_: Throwable) {
                0L
            }
        }
    }

    private fun android.database.Cursor.safeString(column: String): String? {
        val idx = getColumnIndex(column)
        if (idx < 0 || isNull(idx)) return null
        return try {
            getString(idx)
        } catch (_: Throwable) {
            null
        }
    }

    private fun contentUriForKind(kind: String, id: Long): Uri {
        val collection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (kind == "video") {
                MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            } else {
                MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            }
        } else if (kind == "video") {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        return ContentUris.withAppendedId(collection, id)
    }

    private fun contentUriForRow(row: RawRow): Uri =
        contentUriForKind(if (row.mediaType == MEDIA_TYPE_VIDEO) "video" else "image", row.id)

    private fun resolveRow(ctx: Context, row: RawRow): ResolvedRow? {
        var width = row.width
        var height = row.height

        if (width <= 0 || height <= 0) {
            val cached = dimCache.get(row.id)
            if (cached != null && cached.size >= 2) {
                width = cached[0]
                height = cached[1]
            } else {
                val uri = contentUriForRow(row)
                val measured = measureDimensions(ctx, row.mediaType, uri)
                if (measured != null) {
                    val orientation = if (row.orientation != 0) row.orientation else measured.orientation
                    val normalized = normalizeDimensionsForOrientation(
                        measured.width,
                        measured.height,
                        orientation,
                    )
                    width = normalized.first
                    height = normalized.second
                    if (width > 0 && height > 0) {
                        dimCache.put(row.id, intArrayOf(width, height))
                    }
                }
            }
        } else {
            val normalized = normalizeDimensionsForOrientation(width, height, row.orientation)
            width = normalized.first
            height = normalized.second
        }

        if (width <= 0 || height <= 0) return null
        return ResolvedRow(
            row = row,
            uri = contentUriForRow(row),
            width = width,
            height = height,
            durationMs = if (row.mediaType == MEDIA_TYPE_VIDEO) row.durationMs else 0L,
        )
    }

    private data class MeasuredDimensions(
        val width: Int,
        val height: Int,
        val orientation: Int,
    )

    private fun measureDimensions(
        ctx: Context,
        mediaType: Int,
        uri: Uri,
    ): MeasuredDimensions? {
        return try {
            if (mediaType == MEDIA_TYPE_VIDEO) {
                val mmr = MediaMetadataRetriever()
                try {
                    mmr.setDataSource(ctx, uri)
                    val w = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
                        ?.toIntOrNull() ?: 0
                    val h = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
                        ?.toIntOrNull() ?: 0
                    val rotation = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)
                        ?.toIntOrNull() ?: 0
                    if (w > 0 && h > 0) MeasuredDimensions(w, h, rotation) else null
                } finally {
                    try {
                        mmr.release()
                    } catch (_: Throwable) {
                    }
                }
            } else {
                val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                ctx.contentResolver.openInputStream(uri)?.use { stream ->
                    BitmapFactory.decodeStream(stream, null, opts)
                }
                if (opts.outWidth <= 0 || opts.outHeight <= 0) return null
                MeasuredDimensions(opts.outWidth, opts.outHeight, readExifOrientation(ctx, uri))
            }
        } catch (t: Throwable) {
            Log.w(TAG, "measureDimensions failed: ${t.javaClass.simpleName}")
            null
        }
    }

    private fun readExifOrientation(ctx: Context, uri: Uri): Int {
        return try {
            ctx.contentResolver.openInputStream(uri)?.use { stream ->
                val exif = ExifInterface(stream)
                val value = exif.getAttributeInt(
                    ExifInterface.TAG_ORIENTATION,
                    ExifInterface.ORIENTATION_NORMAL,
                )
                if (value in 0..8) value else 0
            } ?: 0
        } catch (_: Throwable) {
            0
        }
    }

    // ─────────────────────────── thumbnail ───────────────────────────

    private fun thumbKey(row: RawRow): String = "${row.mediaType}:${row.id}"

    private fun getOrGenerateThumbnailSync(ctx: Context, resolved: ResolvedRow): String {
        val key = thumbKey(resolved.row)
        thumbCache.get(key)?.let { return it }
        val url = generateThumbnail(ctx, resolved.row, resolved.uri)
        if (url != PLACEHOLDER_THUMBNAIL) thumbCache.put(key, url)
        return url
    }

    private fun generateThumbnail(ctx: Context, row: RawRow, uri: Uri): String {
        val bitmap = loadThumbBitmap(ctx, row, uri) ?: return PLACEHOLDER_THUMBNAIL
        return bitmapToJpegDataUrl(bitmap) ?: PLACEHOLDER_THUMBNAIL
    }

    /**
     * Страница миниатюр: генерация параллельно в пуле (<= 4 потоков),
     * результат в исходном порядке, общий бюджет 4 с; не успевшие
     * получают placeholder и всё равно попадают в items.
     */
    private fun buildAssetsWithThumbnails(
        ctx: Context,
        rows: List<ResolvedRow>,
    ): List<AssetOut> {
        if (rows.isEmpty()) return emptyList()

        class PendingThumb(
            val resolved: ResolvedRow,
            val cached: String?,
            val future: Future<String>?,
        )

        val pending = rows.map { resolved ->
            val key = thumbKey(resolved.row)
            val cached = thumbCache.get(key)
            val future = if (cached == null) {
                thumbPool.submit(
                    Callable {
                        try {
                            val url = generateThumbnail(ctx, resolved.row, resolved.uri)
                            if (url != PLACEHOLDER_THUMBNAIL) thumbCache.put(key, url)
                            url
                        } catch (t: Throwable) {
                            Log.w(TAG, "thumb failed id=${resolved.row.id}: ${t.javaClass.simpleName}")
                            PLACEHOLDER_THUMBNAIL
                        }
                    },
                )
            } else {
                null
            }
            PendingThumb(resolved, cached, future)
        }

        val deadlineNs = System.nanoTime() + THUMB_BUDGET_MS * 1_000_000L
        val out = ArrayList<AssetOut>(rows.size)
        for (p in pending) {
            var url = p.cached
            if (url == null) {
                val future = p.future
                if (future == null) {
                    url = PLACEHOLDER_THUMBNAIL
                } else {
                    val remaining = deadlineNs - System.nanoTime()
                    url = if (remaining > 0L) {
                        try {
                            future.get(remaining, TimeUnit.NANOSECONDS)
                        } catch (_: TimeoutException) {
                            future.cancel(true)
                            PLACEHOLDER_THUMBNAIL
                        } catch (_: Throwable) {
                            future.cancel(true)
                            PLACEHOLDER_THUMBNAIL
                        }
                    } else {
                        future.cancel(true)
                        PLACEHOLDER_THUMBNAIL
                    }
                }
            }
            val row = p.resolved
            out.add(
                AssetOut(
                    id = buildMediaId(
                        if (row.row.mediaType == MEDIA_TYPE_VIDEO) "video" else "image",
                        row.row.id,
                    ),
                    mediaType = row.row.mediaType,
                    width = row.width,
                    height = row.height,
                    durationMs = if (row.row.mediaType == MEDIA_TYPE_VIDEO) row.durationMs else null,
                    thumbnailUrl = url,
                    createdAt = row.row.createdAt,
                ),
            )
        }
        return out
    }

    private fun loadThumbBitmap(ctx: Context, row: RawRow, uri: Uri): Bitmap? {
        val resolver = ctx.contentResolver
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val bmp = resolver.loadThumbnail(uri, Size(THUMB_SIZE, THUMB_SIZE), null)
                if (bmp != null) return bmp
            } else {
                val bmp = if (row.mediaType == MEDIA_TYPE_VIDEO) {
                    MediaStore.Video.Thumbnails.getThumbnail(
                        resolver,
                        row.id,
                        MediaStore.Video.Thumbnails.MINI_KIND,
                        null,
                    )
                } else {
                    MediaStore.Images.Thumbnails.getThumbnail(
                        resolver,
                        row.id,
                        MediaStore.Images.Thumbnails.MINI_KIND,
                        null,
                    )
                }
                if (bmp != null) return bmp
            }
        } catch (t: Throwable) {
            Log.w(TAG, "thumbnail primary failed id=${row.id}: ${t.javaClass.simpleName}")
        }

        return try {
            if (row.mediaType == MEDIA_TYPE_VIDEO) {
                loadVideoFrameFallback(ctx, row, uri)
            } else {
                decodeSampledImage(ctx, uri, THUMB_SIZE)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "thumbnail fallback failed id=${row.id}: ${t.javaClass.simpleName}")
            null
        }
    }

    private fun loadVideoFrameFallback(ctx: Context, row: RawRow, uri: Uri): Bitmap? {
        val mmr = MediaMetadataRetriever()
        try {
            mmr.setDataSource(ctx, uri)
            val duration = if (row.durationMs > 0L) {
                row.durationMs
            } else {
                mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                    ?.toLongOrNull() ?: 0L
            }
            val timeUs = if (duration > 2000L) 1_000_000L else 0L
            return mmr.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: mmr.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: mmr.frameAtTime
        } finally {
            try {
                mmr.release()
            } catch (_: Throwable) {
            }
        }
    }

    private fun decodeSampledImage(ctx: Context, uri: Uri, targetMax: Int): Bitmap? {
        val resolver = ctx.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, bounds)
        }
        val outW = bounds.outWidth
        val outH = bounds.outHeight
        if (outW <= 0 || outH <= 0) return null

        var sample = 1
        val upper = targetMax * 4
        while (maxOf(outW, outH) / sample > upper) sample *= 2
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        return resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, opts)
        }
    }

    private fun scaleDownToMax(src: Bitmap, maxSide: Int): Bitmap {
        val w = src.width
        val h = src.height
        if (w <= 0 || h <= 0) return src
        val longest = maxOf(w, h)
        if (longest <= maxSide) return src
        val scale = maxSide.toFloat() / longest.toFloat()
        val nw = maxOf(1, (w * scale).roundToInt())
        val nh = maxOf(1, (h * scale).roundToInt())
        return Bitmap.createScaledBitmap(src, nw, nh, true)
    }

    private fun bitmapToJpegDataUrl(src: Bitmap): String? {
        var scaled: Bitmap? = null
        try {
            val target = scaleDownToMax(src, THUMB_SIZE)
            scaled = target
            val out = ByteArrayOutputStream()
            if (!target.compress(Bitmap.CompressFormat.JPEG, THUMB_QUALITY, out)) return null
            val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
            return "data:image/jpeg;base64,$b64"
        } catch (t: Throwable) {
            Log.w(TAG, "bitmap compress failed: ${t.javaClass.simpleName}")
            return null
        } finally {
            try {
                if (scaled != null && scaled !== src && !scaled.isRecycled) scaled.recycle()
            } catch (_: Throwable) {
            }
            try {
                if (!src.isRecycled) src.recycle()
            } catch (_: Throwable) {
            }
        }
    }

    // ─────────────────────────── query helpers ───────────────────────────

    /**
     * `MediaStore.Files` query с projection, включающим `orientation`.
     * На части прошивок колонки `orientation` нет — тогда повторяем без неё.
     */
    private fun queryWithProjectionFallback(
        resolver: ContentResolver,
        uri: Uri,
        selection: String?,
        selectionArgs: Array<String>?,
        args: MediaQueryArgs,
    ): android.database.Cursor? {
        return try {
            rawQuery(resolver, uri, COLUMNS_WITH_ORIENTATION, selection, selectionArgs, args)
        } catch (e: Exception) {
            Log.w(TAG, "query with orientation column failed: ${e.javaClass.simpleName}")
            rawQuery(resolver, uri, CORE_COLUMNS, selection, selectionArgs, args)
        }
    }

    private fun rawQuery(
        resolver: ContentResolver,
        uri: Uri,
        projection: Array<String>,
        selection: String?,
        selectionArgs: Array<String>?,
        args: MediaQueryArgs,
    ): android.database.Cursor? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val bundle = Bundle().apply {
                    putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, args.sortOrder)
                    if (selection != null) {
                        putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
                    }
                    if (selectionArgs != null) {
                        putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, selectionArgs)
                    }
                    putInt(ContentResolver.QUERY_ARG_LIMIT, args.fetchLimit)
                    putInt(ContentResolver.QUERY_ARG_OFFSET, args.offset)
                }
                return resolver.query(uri, projection, bundle, null)
            } catch (e: Exception) {
                Log.w(TAG, "bundle query failed, fallback to legacy: ${e.javaClass.simpleName}")
            }
        }
        // API 29 и fallback: LIMIT/OFFSET в строке sortOrder.
        return resolver.query(
            uri,
            projection,
            selection,
            selectionArgs,
            buildLegacySortOrder(args),
        )
    }

    // ─────────────────────────── JSON-envelope ───────────────────────────

    private fun assetToJson(asset: AssetOut): JSONObject {
        return JSONObject().apply {
            put("id", asset.id)
            put("mediaType", if (asset.mediaType == MEDIA_TYPE_VIDEO) "video" else "image")
            put("width", asset.width)
            put("height", asset.height)
            put("durationMs", asset.durationMs ?: JSONObject.NULL)
            put("thumbnailUrl", asset.thumbnailUrl)
            put("createdAt", asset.createdAt)
        }
    }

    private fun pageJson(
        assets: List<AssetOut>,
        nextOffset: Int?,
        hasMore: Boolean,
        permission: String,
    ): JSONObject {
        val items = JSONArray()
        for (asset in assets) items.put(assetToJson(asset))
        return JSONObject().apply {
            put("items", items)
            put("nextOffset", nextOffset ?: JSONObject.NULL)
            put("hasMore", hasMore)
            put("permission", permission)
        }
    }

    private fun okEnvelope(data: JSONObject): String {
        return JSONObject()
            .put("ok", true)
            .put("data", data)
            .toString()
    }

    private fun permissionEnvelope(state: String): String {
        return JSONObject()
            .put("ok", true)
            .put("data", state)
            .toString()
    }

    private fun errorEnvelope(code: String, message: String): String {
        val error = JSONObject()
            .put("code", code)
            .put("message", message)
        return JSONObject()
            .put("ok", false)
            .put("error", error)
            .toString()
    }

    // ─────────────────────────── cache cleanup ───────────────────────────

    /** Удаляет копии видео старше 24 часов (запускается в фоне из init). */
    internal fun cleanupPickCache(context: Context, nowMs: Long) {
        val dir = File(context.cacheDir, PICK_SUBDIR)
        if (!dir.exists()) return
        val cutoff = nowMs - 24L * 60L * 60L * 1000L
        dir.listFiles()?.forEach { file ->
            try {
                if (file.isFile && file.lastModified() < cutoff) file.delete()
            } catch (_: Throwable) {
            }
        }
    }
}

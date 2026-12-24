//
//  EchoMediaGallery.swift
//  Echo
//
//  Нативный мост галереи iOS (PhotoKit) для `AttachmentSheet`.
//  Вызывается из Rust (`src-tauri/src/media_gallery.rs`, `mod ios`) через
//  C-ABI с фонового потока (`spawn_blocking`):
//
//      echo_media_list(limit, offset)      → JSON-конверт MediaPage
//      echo_media_read(id)                 → JSON-конверт MediaAssetContent
//      echo_media_request_permission()     → JSON-конверт PermissionState
//      echo_media_present_limited_picker() → 0 ok | 1 не limited | 2 нет VC
//      echo_media_free_json(ptr)           → освобождает строку из strdup
//
//  Формат конверта (как у Android `EchoMediaStore.kt`):
//      {"ok":true,"data":…} / {"ok":false,"error":{"code":"…","message":"…"}}
//
//  Потоки: C-функции блокирующие (ждут ответа PhotoKit через семафоры), но
//  вызываются только из Rust `spawn_blocking` — UI-поток свободен.
//  Исключение — показ limited-picker и открытие настроек: только main thread
//  (DispatchQueue.main.async/sync). Тяжёлое чтение/рендер миниатюр идут на
//  фоновых очередях, не на main.
//

import CryptoKit
import Foundation
import Photos
import PhotosUI
import UIKit
import UniformTypeIdentifiers

// ───────────────────────────── Константы ─────────────────────────────

/// 1×1 серый PNG (#27272a); совпадает с GALLERY_PLACEHOLDER_THUMBNAIL в lib/gallery.ts.
private let echoPlaceholderThumbnail =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQV9cCAADxAHkS5TrzAAAAAElFTkSuQmCC"

private let echoInlineLimit = 24 * 1024 * 1024
private let echoThumbSide: CGFloat = 256
private let echoThumbQuality: CGFloat = 0.72
private let echoThumbBudget: TimeInterval = 4.0
private let echoPermissionTimeout: TimeInterval = 60.0
private let echoPickerTimeout: TimeInterval = 60.0
private let echoImageReadTimeout: TimeInterval = 30.0
private let echoVideoReadTimeout: TimeInterval = 60.0
private let echoPickSubdir = "echo-media-pick"

/// Фоновая очередь для рендера/кодирования миниатюр (не main).
private let echoThumbQueue = DispatchQueue(
    label: "com.echo.media.thumbnails",
    qos: .userInitiated,
    attributes: .concurrent
)

// ─────────────────────────── Примитивы синхронизации ───────────────────────────

/// Одноразовый флаг для completion-хендлеров (PhotoKit иногда вызывает
/// обработчик повторно; семафор/группу сигналим ровно один раз).
private final class EchoOnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

private final class EchoAuthBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: PHAuthorizationStatus?
    private var done = false

    func complete(_ status: PHAuthorizationStatus) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        stored = status
        return true
    }

    var status: PHAuthorizationStatus? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

private final class EchoImageBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: UIImage?
    private var done = false

    func complete(_ image: UIImage?) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        stored = image
        return true
    }

    var image: UIImage? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

private struct EchoImageDataPayload {
    let data: Data?
    let uti: String?
}

private final class EchoImageDataBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: EchoImageDataPayload?
    private var done = false

    func complete(data: Data?, uti: String?) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        stored = EchoImageDataPayload(data: data, uti: uti)
        return true
    }

    var payload: EchoImageDataPayload? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

private final class EchoErrorBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Error?
    private var done = false

    func complete(error: Error?) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        stored = error
        return true
    }

    /// Отличает «успех без ошибки» (payload nil) от «ещё не завершено».
    var finished: Bool {
        lock.lock()
        defer { lock.unlock() }
        return done
    }

    var error: Error? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

// ───────────────────────────── JSON-конверт ─────────────────────────────

private func echoShortMessage(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return "Ошибка нативного моста" }
    return String(trimmed.prefix(300))
}

private func echoCString(_ string: String) -> UnsafeMutablePointer<CChar>? {
    return string.withCString { strdup($0) }
}

private func echoJsonEnvelope(_ object: [String: Any]) -> UnsafeMutablePointer<CChar>? {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: []),
          let string = String(data: data, encoding: .utf8) else {
        return echoCString(
            "{\"ok\":false,\"error\":{\"code\":\"native_error\",\"message\":\"ios: не удалось сериализовать ответ\"}}"
        )
    }
    return echoCString(string)
}

private func echoOkEnvelope(_ data: Any) -> UnsafeMutablePointer<CChar>? {
    return echoJsonEnvelope(["ok": true, "data": data])
}

private func echoErrorEnvelope(_ code: String, _ message: String) -> UnsafeMutablePointer<CChar>? {
    return echoJsonEnvelope([
        "ok": false,
        "error": ["code": code, "message": echoShortMessage(message)],
    ])
}

private func echoPageEnvelope(
    items: [[String: Any]],
    nextOffset: Int?,
    hasMore: Bool,
    permission: String
) -> UnsafeMutablePointer<CChar>? {
    var data: [String: Any] = [
        "items": items,
        "hasMore": hasMore,
        "permission": permission,
    ]
    if let nextOffset = nextOffset {
        data["nextOffset"] = nextOffset
    } else {
        data["nextOffset"] = NSNull()
    }
    return echoOkEnvelope(data)
}

private func echoAssetJson(_ asset: EchoResolvedAsset, thumbnail: String) -> [String: Any] {
    var dict: [String: Any] = [
        "id": asset.dtoId,
        "mediaType": asset.mediaType,
        "width": asset.width,
        "height": asset.height,
        "thumbnailUrl": thumbnail,
        "createdAt": asset.createdAt,
    ]
    if let duration = asset.durationMs {
        dict["durationMs"] = duration
    } else {
        dict["durationMs"] = NSNull()
    }
    return dict
}

// ───────────────────────────── Авторизация ─────────────────────────────

private func echoMapAuthStatus(_ status: PHAuthorizationStatus) -> String {
    switch status {
    case .authorized:
        return "granted"
    case .limited:
        return "limited"
    case .denied:
        return "denied"
    case .restricted:
        return "restricted"
    case .notDetermined:
        return "prompt"
    @unknown default:
        return "denied"
    }
}

/// Запрос авторизации с ожиданием до 60 с (вызывается с фонового потока).
private func echoRequestAuthorizationAndWait() -> PHAuthorizationStatus {
    let semaphore = DispatchSemaphore(value: 0)
    let box = EchoAuthBox()
    PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
        if box.complete(status) {
            semaphore.signal()
        }
    }
    if semaphore.wait(timeout: .now() + echoPermissionTimeout) == .success,
       let status = box.status {
        return status
    }
    return PHPhotoLibrary.authorizationStatus(for: .readWrite)
}

/// Для list: если статус ещё не определён — показываем системный запрос и
/// ждём ответа; возвращаем фактическое состояние (включая prompt по таймауту).
private func echoResolveListPermission() -> String {
    let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    if current != .notDetermined {
        return echoMapAuthStatus(current)
    }
    return echoMapAuthStatus(echoRequestAuthorizationAndWait())
}

// ───────────────────────────── Top view controller ─────────────────────────────

private func echoTopViewController(from base: UIViewController? = nil) -> UIViewController? {
    if let base = base {
        if let presented = base.presentedViewController {
            return echoTopViewController(from: presented)
        }
        if let nav = base as? UINavigationController {
            return echoTopViewController(from: nav.visibleViewController)
        }
        if let tab = base as? UITabBarController {
            return echoTopViewController(from: tab.selectedViewController)
        }
        return base
    }

    let scenes = UIApplication.shared.connectedScenes
    let windowScene = (scenes.first { $0.activationState == .foregroundActive } as? UIWindowScene)
        ?? (scenes.first as? UIWindowScene)
    guard let window = windowScene?.windows.first(where: { $0.isKeyWindow })
        ?? windowScene?.windows.first else {
        return nil
    }
    return echoTopViewController(from: window.rootViewController)
}

/// Показ limited-picker (только main thread, без ожидания закрытия).
private func echoPresentLimitedPickerNoWait() -> Int32 {
    guard PHPhotoLibrary.authorizationStatus(for: .readWrite) == .limited else { return 1 }
    guard let controller = echoTopViewController() else { return 2 }
    if #available(iOS 15.0, *) {
        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: controller) { _ in }
    } else {
        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: controller)
    }
    return 0
}

/// Показ limited-picker с фонового потока и ожидание закрытия (iOS 15+),
/// чтобы клиент перечитал список уже после выбора пользователя.
private func echoPresentLimitedPickerAndWait() {
    if Thread.isMainThread {
        _ = echoPresentLimitedPickerNoWait()
        return
    }
    let semaphore = DispatchSemaphore(value: 0)
    let once = EchoOnceFlag()
    DispatchQueue.main.async {
        guard let controller = echoTopViewController() else {
            if once.claim() { semaphore.signal() }
            return
        }
        if #available(iOS 15.0, *) {
            PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: controller) { _ in
                if once.claim() { semaphore.signal() }
            }
        } else {
            PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: controller)
            if once.claim() { semaphore.signal() }
        }
    }
    _ = semaphore.wait(timeout: .now() + echoPickerTimeout)
}

private func echoOpenAppSettings() {
    let open = {
        if let url = URL(string: UIApplication.openSettingsURLString),
           UIApplication.shared.canOpenURL(url) {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }
    if Thread.isMainThread {
        open()
    } else {
        DispatchQueue.main.async(execute: open)
    }
}

// ───────────────────────────── DTO и парсинг ─────────────────────────────

private struct EchoResolvedAsset {
    let asset: PHAsset
    let dtoId: String
    let mediaType: String
    let width: Int
    let height: Int
    let durationMs: Int64?
    let createdAt: Int64
}

private func echoResolveAsset(_ asset: PHAsset) -> EchoResolvedAsset? {
    let width = Int(asset.pixelWidth)
    let height = Int(asset.pixelHeight)
    guard width >= 1, height >= 1 else { return nil }

    let isVideo = asset.mediaType == .video
    let durationMs: Int64?
    if isVideo {
        let rawMs = asset.duration * 1000.0
        durationMs = rawMs.isFinite && rawMs > 0 ? Int64(rawMs.rounded()) : 0
    } else {
        durationMs = nil
    }
    let createdAt: Int64
    if let date = asset.creationDate {
        let ms = date.timeIntervalSince1970 * 1000.0
        createdAt = ms.isFinite ? Int64(ms.rounded()) : 0
    } else {
        createdAt = 0
    }

    return EchoResolvedAsset(
        asset: asset,
        dtoId: "ios:\(asset.localIdentifier)",
        mediaType: isVideo ? "video" : "image",
        width: width,
        height: height,
        durationMs: durationMs,
        createdAt: createdAt
    )
}

// ───────────────────────────── Миниатюры ─────────────────────────────

private final class EchoMediaThumbCache: @unchecked Sendable {
    static let shared = EchoMediaThumbCache()

    private let cache = NSCache<NSString, NSString>()
    private var memoryWarningToken: NSObjectProtocol?

    private init() {
        cache.countLimit = 300
        memoryWarningToken = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.cache.removeAllObjects()
        }
    }

    deinit {
        if let token = memoryWarningToken {
            NotificationCenter.default.removeObserver(token)
        }
    }

    func key(for asset: PHAsset) -> NSString {
        let date = asset.modificationDate ?? Date(timeIntervalSince1970: 0)
        let stamp = Int(date.timeIntervalSince1970)
        return "\(asset.localIdentifier)|\(stamp)" as NSString
    }

    func get(_ key: NSString) -> String? {
        return cache.object(forKey: key) as String?
    }

    func set(_ value: String, for key: NSString) {
        guard value != echoPlaceholderThumbnail else { return }
        cache.setObject(value as NSString, forKey: key)
    }
}

private func echoInfoFlag(_ info: [AnyHashable: Any]?, _ key: String) -> Bool {
    guard let value = info?[key] else { return false }
    if let flag = value as? Bool { return flag }
    if let number = value as? NSNumber { return number.boolValue }
    return false
}

private func echoThumbnailOptions() -> PHImageRequestOptions {
    let options = PHImageRequestOptions()
    options.isSynchronous = false
    options.deliveryMode = .fastFormat
    options.resizeMode = .exact
    options.isNetworkAccessAllowed = true
    options.version = .current
    return options
}

private func echoEncodeThumbnail(_ image: UIImage) -> String? {
    let side = Int(echoThumbSide)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    let renderer = UIGraphicsImageRenderer(
        size: CGSize(width: side, height: side),
        format: format
    )
    let rendered = renderer.image { _ in
        let src = image.size
        guard src.width > 0, src.height > 0 else { return }
        let scale = max(CGFloat(side) / src.width, CGFloat(side) / src.height)
        let width = src.width * scale
        let height = src.height * scale
        let rect = CGRect(
            x: (CGFloat(side) - width) / 2.0,
            y: (CGFloat(side) - height) / 2.0,
            width: width,
            height: height
        )
        image.draw(in: rect)
    }
    guard let data = rendered.jpegData(compressionQuality: echoThumbQuality) else { return nil }
    return "data:image/jpeg;base64,\(data.base64EncodedString())"
}

/// Страница миниатюр: кэш → асинхронный requestImage, рендер на фоновой
/// очереди, общий бюджет 4 с; не успевшие получают placeholder.
private func echoBuildThumbnails(for items: [EchoResolvedAsset]) -> [String: String] {
    var result: [String: String] = [:]
    guard !items.isEmpty else { return result }

    let cache = EchoMediaThumbCache.shared
    var pending: [(item: EchoResolvedAsset, key: NSString)] = []
    for item in items {
        let key = cache.key(for: item.asset)
        if let cached = cache.get(key) {
            result[item.dtoId] = cached
        } else {
            pending.append((item, key))
        }
    }
    guard !pending.isEmpty else { return result }

    let group = DispatchGroup()
    let lock = NSLock()
    let deadline = DispatchTime.now() + echoThumbBudget
    let targetSize = CGSize(
        width: echoThumbSide * 3.0,
        height: echoThumbSide * 3.0
    )

    for entry in pending {
        let item = entry.item
        let key = entry.key
        let once = EchoOnceFlag()
        group.enter()

        PHImageManager.default().requestImage(
            for: item.asset,
            targetSize: targetSize,
            contentMode: .aspectFill,
            options: echoThumbnailOptions()
        ) { image, info in
            let degraded = echoInfoFlag(info, PHImageResultIsDegradedKey)
            let cancelled = echoInfoFlag(info, PHImageCancelledKey)
            let hasError = info?[PHImageErrorKey] != nil
            if degraded && !cancelled && !hasError {
                return
            }
            echoThumbQueue.async {
                guard once.claim() else { return }
                let url: String
                if let image = image, let encoded = echoEncodeThumbnail(image) {
                    cache.set(encoded, for: key)
                    url = encoded
                } else {
                    url = echoPlaceholderThumbnail
                }
                lock.lock()
                result[item.dtoId] = url
                lock.unlock()
                group.leave()
            }
        }

        // Страховка на случай, если PhotoKit вообще не вызовет обработчик
        // (iCloud-зависание): снимаем ожидание и отдаём placeholder.
        echoThumbQueue.asyncAfter(deadline: deadline) {
            guard once.claim() else { return }
            group.leave()
        }
    }

    _ = group.wait(timeout: deadline)
    lock.lock()
    let snapshot = result
    lock.unlock()
    return snapshot
}

private func echoLoadThumbnailSync(_ asset: PHAsset) -> String {
    let cache = EchoMediaThumbCache.shared
    let key = cache.key(for: asset)
    if let cached = cache.get(key) {
        return cached
    }

    let semaphore = DispatchSemaphore(value: 0)
    let box = EchoImageBox()
    let targetSize = CGSize(
        width: echoThumbSide * 3.0,
        height: echoThumbSide * 3.0
    )
    PHImageManager.default().requestImage(
        for: asset,
        targetSize: targetSize,
        contentMode: .aspectFill,
        options: echoThumbnailOptions()
    ) { image, info in
        let degraded = echoInfoFlag(info, PHImageResultIsDegradedKey)
        let cancelled = echoInfoFlag(info, PHImageCancelledKey)
        let hasError = info?[PHImageErrorKey] != nil
        if degraded && !cancelled && !hasError {
            return
        }
        if box.complete(image) {
            semaphore.signal()
        }
    }

    guard semaphore.wait(timeout: .now() + echoThumbBudget) == .success,
          let image = box.image,
          let encoded = echoEncodeThumbnail(image) else {
        return echoPlaceholderThumbnail
    }
    cache.set(encoded, for: key)
    return encoded
}

// ───────────────────────────── MIME / имена / пути ─────────────────────────────

private func echoNonEmpty(_ value: String?) -> String? {
    guard let value = value else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : value
}

private func echoSanitizedExtension(from fileName: String?) -> String? {
    guard let fileName = fileName,
          let dot = fileName.lastIndex(of: "."),
          dot < fileName.index(before: fileName.endIndex) else {
        return nil
    }
    let ext = String(fileName[fileName.index(after: dot)...]).lowercased()
    guard ext.count >= 1, ext.count <= 5, ext != "tmp" else { return nil }
    let valid = ext.unicodeScalars.allSatisfy { scalar in
        (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57)
    }
    return valid ? ext : nil
}

private func echoMimeFromUTI(_ uti: String?) -> String? {
    guard let uti = uti, !uti.isEmpty, let type = UTType(uti) else { return nil }
    guard let mime = type.preferredMIMEType?.trimmingCharacters(in: .whitespacesAndNewlines),
          !mime.isEmpty else {
        return nil
    }
    return mime
}

private func echoMimeFromExtension(_ ext: String) -> String? {
    switch ext.lowercased() {
    case "jpg", "jpeg":
        return "image/jpeg"
    case "png":
        return "image/png"
    case "heic":
        return "image/heic"
    case "heif":
        return "image/heif"
    case "webp":
        return "image/webp"
    case "gif":
        return "image/gif"
    case "tiff", "tif":
        return "image/tiff"
    case "avif":
        return "image/avif"
    case "mov":
        return "video/quicktime"
    case "mp4", "m4v":
        return "video/mp4"
    case "mkv":
        return "video/x-matroska"
    case "webm":
        return "video/webm"
    case "3gp":
        return "video/3gpp"
    default:
        return nil
    }
}

private func echoExtensionForVideo(mime: String, fileName: String?) -> String {
    let extFromName = echoSanitizedExtension(from: fileName)
    if let ext = extFromName {
        return ext
    }
    let sub = (mime.split(separator: "/").last.map(String.init) ?? "")
        .split(separator: ";").first
        .map { String($0).trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    switch sub {
    case "":
        return "mp4"
    case "quicktime":
        return "mov"
    case "x-matroska":
        return "mkv"
    case "3gpp":
        return "3gp"
    case "webm":
        return "webm"
    case "mp4":
        return "mp4"
    default:
        let valid = sub.count >= 1 && sub.count <= 5 && sub.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57)
        }
        return valid ? sub : "mp4"
    }
}

private func echoExtensionForImage(mime: String) -> String {
    switch mime.lowercased() {
    case "image/jpeg":
        return "jpg"
    case "image/heic":
        return "heic"
    case "image/heif":
        return "heif"
    case "image/png":
        return "png"
    case "image/webp":
        return "webp"
    case "image/gif":
        return "gif"
    case "image/avif":
        return "avif"
    case "image/tiff":
        return "tiff"
    default:
        let ext = mime.split(separator: "/").last.map(String.init)?
            .trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        let valid = ext.count >= 1 && ext.count <= 5 && ext.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57)
        }
        return valid ? ext : "jpg"
    }
}

/// UTI ресурса: `contentType` на iOS 26+, иначе `uniformTypeIdentifier`.
private func echoResourceUTI(_ resource: PHAssetResource) -> String? {
    if #available(iOS 26.0, *) {
        return resource.contentType.identifier
    }
    return resource.uniformTypeIdentifier
}

private func echoPickResource(
    for asset: PHAsset,
    preferred: [PHAssetResourceType]
) -> PHAssetResource? {
    let resources = PHAssetResource.assetResources(for: asset)
    for type in preferred {
        if let found = resources.first(where: { $0.type == type }) {
            return found
        }
    }
    return resources.first
}

private func echoSHA1Hex(_ input: String) -> String {
    let digest = Insecure.SHA1.hash(data: Data(input.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
}

/// Каталог копий видео в AppCache: `Library/Caches/<bundle-id>/echo-media-pick`.
/// Совпадает с `BaseDirectory.AppCache` (Tauri добавляет bundle id к caches).
private func echoMediaPickDirectory() -> URL? {
    guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
        return nil
    }
    let appId = Bundle.main.bundleIdentifier ?? "com.theravanz.echo-tauri"
    return caches
        .appendingPathComponent(appId, isDirectory: true)
        .appendingPathComponent(echoPickSubdir, isDirectory: true)
}

// ───────────────────────────── list ─────────────────────────────

private func echoHandleList(limit: Int32, offset: Int32) -> UnsafeMutablePointer<CChar>? {
    let safeLimit = max(1, min(100, Int(limit)))
    let safeOffset = max(0, Int(offset))

    let permission = echoResolveListPermission()
    if permission == "denied" || permission == "restricted" || permission == "prompt" {
        return echoPageEnvelope(
            items: [],
            nextOffset: nil,
            hasMore: false,
            permission: permission
        )
    }

    let options = PHFetchOptions()
    options.predicate = NSPredicate(
        format: "mediaType == %d OR mediaType == %d",
        PHAssetMediaType.image.rawValue,
        PHAssetMediaType.video.rawValue
    )
    options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]

    let fetched = PHAsset.fetchAssets(with: options)
    let total = fetched.count
    let start = min(safeOffset, total)
    let end = min(start + safeLimit, total)

    var resolved: [EchoResolvedAsset] = []
    if start < end {
        let indexSet = IndexSet(integersIn: start..<end)
        let assets = fetched.objects(at: indexSet)
        resolved.reserveCapacity(assets.count)
        for asset in assets {
            if let item = echoResolveAsset(asset) {
                resolved.append(item)
            }
        }
    }

    let hasMore = end < total
    let nextOffset: Int? = hasMore ? end : nil
    let thumbnails = echoBuildThumbnails(for: resolved)
    let items = resolved.map { item -> [String: Any] in
        let thumbnail = thumbnails[item.dtoId] ?? echoPlaceholderThumbnail
        return echoAssetJson(item, thumbnail: thumbnail)
    }

    return echoPageEnvelope(
        items: items,
        nextOffset: nextOffset,
        hasMore: hasMore,
        permission: permission
    )
}

// ───────────────────────────── read ─────────────────────────────

private func echoReadImage(
    asset: PHAsset,
    resolved: EchoResolvedAsset,
    thumbnail: String
) -> UnsafeMutablePointer<CChar>? {
    let options = PHImageRequestOptions()
    options.version = .current
    options.deliveryMode = .highQualityFormat
    options.resizeMode = .none
    options.isNetworkAccessAllowed = true
    options.isSynchronous = false

    let semaphore = DispatchSemaphore(value: 0)
    let box = EchoImageDataBox()
    PHImageManager.default().requestImageDataAndOrientation(
        for: asset,
        options: options
    ) { data, dataUTI, _, _ in
        if box.complete(data: data, uti: dataUTI) {
            semaphore.signal()
        }
    }

    if semaphore.wait(timeout: .now() + echoImageReadTimeout) == .timedOut {
        return echoErrorEnvelope("bridge_timeout", "iOS: не удалось прочитать изображение вовремя")
    }
    guard let payload = box.payload, let data = payload.data, !data.isEmpty else {
        return echoErrorEnvelope("not_found", "Файл не найден в галерее")
    }
    if data.count > echoInlineLimit {
        return echoErrorEnvelope("too_large", "Изображение больше 24 МБ")
    }

    let resource = echoPickResource(
        for: asset,
        preferred: [.photo, .fullSizePhoto, .alternatePhoto]
    )
    let mime = echoMimeFromUTI(payload.uti)
        ?? echoMimeFromUTI(resource.map { echoResourceUTI($0) } ?? nil)
        ?? "image/jpeg"
    let fileName = echoNonEmpty(resource?.originalFilename)
        ?? "image.\(echoExtensionForImage(mime: mime))"

    let content: [String: Any] = [
        "asset": echoAssetJson(resolved, thumbnail: thumbnail),
        "mime": mime,
        "fileName": fileName,
        "size": data.count,
        "dataBase64": data.base64EncodedString(),
        "cachedPath": NSNull(),
    ]
    return echoOkEnvelope(content)
}

private func echoReadVideo(
    asset: PHAsset,
    resolved: EchoResolvedAsset,
    thumbnail: String
) -> UnsafeMutablePointer<CChar>? {
    guard let resource = echoPickResource(
        for: asset,
        preferred: [.video, .fullSizeVideo, .pairedVideo, .fullSizePairedVideo]
    ) else {
        return echoErrorEnvelope("not_found", "Файл не найден в галерее")
    }

    let nameExt = echoSanitizedExtension(from: resource.originalFilename)
    let mime = echoMimeFromUTI(echoResourceUTI(resource))
        ?? (nameExt.flatMap { echoMimeFromExtension($0) } ?? "video/mp4")
    let ext = echoExtensionForVideo(mime: mime, fileName: resource.originalFilename)
    let fileName = echoNonEmpty(resource.originalFilename) ?? "video.\(ext)"

    guard let directory = echoMediaPickDirectory() else {
        return echoErrorEnvelope("native_error", "iOS: не найден каталог кэша")
    }

    do {
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: nil
        )
        let hash = echoSHA1Hex(resolved.dtoId)
        let destination = directory.appendingPathComponent("\(hash).\(ext)")
        let temporary = directory.appendingPathComponent("\(hash).\(ext).tmp")
        if FileManager.default.fileExists(atPath: temporary.path) {
            try? FileManager.default.removeItem(at: temporary)
        }

        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        let semaphore = DispatchSemaphore(value: 0)
        let box = EchoErrorBox()
        PHAssetResourceManager.default().writeData(
            for: resource,
            toFile: temporary,
            options: options
        ) { error in
            if box.complete(error: error) {
                semaphore.signal()
            }
        }

        if semaphore.wait(timeout: .now() + echoVideoReadTimeout) == .timedOut {
            try? FileManager.default.removeItem(at: temporary)
            return echoErrorEnvelope("bridge_timeout", "iOS: не удалось скопировать видео вовремя")
        }
        if let error = box.error {
            try? FileManager.default.removeItem(at: temporary)
            return echoErrorEnvelope(
                "native_error",
                "iOS: не удалось записать видео: \(error.localizedDescription)"
            )
        }

        let attributes = try? FileManager.default.attributesOfItem(atPath: temporary.path)
        let size = (attributes?[.size] as? NSNumber)?.uint64Value ?? 0
        guard size > 0 else {
            try? FileManager.default.removeItem(at: temporary)
            return echoErrorEnvelope("not_found", "Файл не найден в галерее")
        }

        if FileManager.default.fileExists(atPath: destination.path) {
            try FileManager.default.removeItem(at: destination)
        }
        try FileManager.default.moveItem(at: temporary, to: destination)

        let content: [String: Any] = [
            "asset": echoAssetJson(resolved, thumbnail: thumbnail),
            "mime": mime,
            "fileName": fileName,
            "size": size,
            "dataBase64": NSNull(),
            "cachedPath": destination.path,
        ]
        return echoOkEnvelope(content)
    } catch {
        return echoErrorEnvelope(
            "native_error",
            "iOS: ошибка кэша видео: \(error.localizedDescription)"
        )
    }
}

private func echoHandleRead(_ id: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
    guard let id = id else {
        return echoErrorEnvelope("invalid_argument", "Некорректный идентификатор медиа")
    }
    let rawId = String(cString: id)
    guard rawId.hasPrefix("ios:") else {
        return echoErrorEnvelope("invalid_argument", "Некорректный идентификатор медиа")
    }
    let localId = String(rawId.dropFirst(4))
    guard !localId.isEmpty else {
        return echoErrorEnvelope("invalid_argument", "Некорректный идентификатор медиа")
    }

    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    switch status {
    case .authorized, .limited:
        break
    case .restricted:
        return echoErrorEnvelope("permission_restricted", "Доступ к галерее ограничен")
    case .denied, .notDetermined:
        return echoErrorEnvelope("permission_denied", "Нет доступа к галерее")
    @unknown default:
        return echoErrorEnvelope("permission_denied", "Нет доступа к галерее")
    }

    let fetched = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: nil)
    guard let asset = fetched.firstObject else {
        return echoErrorEnvelope("not_found", "Файл не найден в галерее")
    }
    guard let resolved = echoResolveAsset(asset) else {
        return echoErrorEnvelope("not_found", "Не удалось определить параметры файла")
    }

    let thumbnail = echoLoadThumbnailSync(asset)
    if asset.mediaType == .video {
        return echoReadVideo(asset: asset, resolved: resolved, thumbnail: thumbnail)
    }
    return echoReadImage(asset: asset, resolved: resolved, thumbnail: thumbnail)
}

// ───────────────────────────── request permission ─────────────────────────────

private func echoHandleRequestPermission() -> UnsafeMutablePointer<CChar>? {
    let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    let finalStatus: PHAuthorizationStatus
    switch current {
    case .notDetermined:
        finalStatus = echoRequestAuthorizationAndWait()
    case .limited:
        echoPresentLimitedPickerAndWait()
        finalStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    case .denied:
        echoOpenAppSettings()
        finalStatus = current
    default:
        finalStatus = current
    }
    return echoOkEnvelope(echoMapAuthStatus(finalStatus))
}

// ───────────────────────────── C-ABI ─────────────────────────────

@_cdecl("echo_media_list")
public func echo_media_list(_ limit: Int32, _ offset: Int32) -> UnsafeMutablePointer<CChar>? {
    return echoHandleList(limit: limit, offset: offset)
}

@_cdecl("echo_media_read")
public func echo_media_read(_ id: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
    return echoHandleRead(id)
}

@_cdecl("echo_media_request_permission")
public func echo_media_request_permission() -> UnsafeMutablePointer<CChar>? {
    return echoHandleRequestPermission()
}

@_cdecl("echo_media_present_limited_picker")
public func echo_media_present_limited_picker() -> Int32 {
    if Thread.isMainThread {
        return echoPresentLimitedPickerNoWait()
    }
    return DispatchQueue.main.sync {
        return echoPresentLimitedPickerNoWait()
    }
}

@_cdecl("echo_media_free_json")
public func echo_media_free_json(_ ptr: UnsafeMutablePointer<CChar>?) {
    guard let ptr = ptr else { return }
    free(UnsafeMutableRawPointer(ptr))
}

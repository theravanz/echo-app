//! Мост к галерее устройства для `AttachmentSheet` (Android MediaStore и
//! iOS PhotoKit; desktop — `unsupported`).
//!
//! Контракт (`PHOTO_EDITOR_SPEC.md` §1.2):
//!   • `list_recent_media(limit, offset)` → `MediaPage` (свежие фото/видео);
//!   • `read_media_asset(id)` → `MediaAssetContent` (оригинал: image base64,
//!     video — копия в AppCache);
//!   • `request_media_permission()` → `PermissionState` (повторный запрос).
//!
//! Безопасность: JS передаёт только непрозрачные `id`, полученные из
//! `list_recent_media`; пути/URI из JS в нативные команды не принимаются.
//! Kotlin-методы `MainActivity.echoMediaList/echoMediaRead/
//! echoMediaRequestPermission` возвращают JSON-конверт
//! `{"ok":true,"data":…}` / `{"ok":false,"error":{...}}`, который здесь
//! разбирается в типизированные структуры и маппится в `GalleryError`.
//! iOS-функции `echo_media_list/echo_media_read/echo_media_request_permission`
//! (`EchoMediaGallery.swift`) возвращают тот же JSON-конверт.
//!
//! Потоки: команда (tokio) → на Android `with_webview`/`jni_handle().exec`
//! снимает `JavaVM` + `GlobalRef` на Activity → `spawn_blocking` →
//! `attach_current_thread` → JNI-вызов; на iOS — `spawn_blocking` → C-ABI.
//! UI-поток не блокируется: запрос разрешения и медиа-запросы идут на
//! фоновом потоке.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

pub const DEFAULT_LIMIT: u32 = 30;
pub const MAX_LIMIT: u32 = 100;
/// `offset` ограничен `u32::MAX / 2` (защита от переполнения `offset + count`).
pub const MAX_OFFSET: u32 = u32::MAX / 2;

/// Тип медиа в DTO (camelCase/lowercase в JSON).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Image,
    Video,
}

/// Единый DTO для всех платформ (camelCase в JSON).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAsset {
    /// Android: `"android:image:<id>"` | `"android:video:<id>"`; iOS: `"ios:<localIdentifier>"`.
    pub id: String,
    pub media_type: MediaType,
    /// Ориентация нормализована (EXIF-поворот уже учтён): width/height — как увидит пользователь.
    pub width: u32,
    pub height: u32,
    /// Только для video; для image — None.
    pub duration_ms: Option<u64>,
    /// Готовая к `<img src>` миниатюра (`data:image/jpeg;base64,...`) либо placeholder.
    pub thumbnail_url: String,
    /// Unix-время создания, миллисекунды UTC.
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionState {
    Granted,
    Limited,
    Denied,
    Restricted,
    Prompt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPage {
    pub items: Vec<MediaAsset>,
    /// offset следующей страницы; None, если достигнут конец.
    pub next_offset: Option<u32>,
    pub has_more: bool,
    pub permission: PermissionState,
}

/// Ответ `read_media_asset`: DTO + содержимое оригинала.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAssetContent {
    pub asset: MediaAsset,
    pub mime: String,
    pub file_name: String,
    pub size: u64,
    /// Оригинальные байты base64 — для изображений (и видео ≤ INLINE_LIMIT).
    pub data_base64: Option<String>,
    /// Абсолютный путь к копии в AppCache (`echo-media-pick/<sha1>.<ext>`) — для видео.
    pub cached_path: Option<String>,
}

/// Ошибка нативного моста. `code` — один из `ERROR_CODES`, в `message` —
/// короткое описание шага/ошибки (никогда не сырой stacktrace).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryError {
    pub code: String,
    pub message: String,
}

impl GalleryError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }

    #[allow(dead_code)]
    pub fn unsupported() -> Self {
        Self::new(
            "unsupported",
            "Галерея устройства недоступна на этой платформе",
        )
    }
}

impl std::fmt::Display for GalleryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for GalleryError {}

pub const ERROR_CODES: &[&str] = &[
    "permission_denied",
    "permission_restricted",
    "not_found",
    "too_large",
    "invalid_argument",
    "unsupported",
    "bridge_timeout",
    "native_error",
];

fn default_error_message(code: &str) -> &'static str {
    match code {
        "permission_denied" => "Нет доступа к галерее",
        "permission_restricted" => "Доступ к галерее ограничен",
        "not_found" => "Файл не найден в галерее",
        "too_large" => "Файл слишком большой",
        "invalid_argument" => "Некорректный аргумент",
        "unsupported" => "Операция не поддерживается на этой платформе",
        "bridge_timeout" => "Нативный мост не ответил вовремя",
        _ => "Ошибка нативного моста",
    }
}

/// Неизвестные/пустые коды нормализуются в `native_error`.
pub fn normalize_error_code(raw: Option<String>) -> String {
    match raw {
        Some(code) if ERROR_CODES.contains(&code.as_str()) => code,
        _ => "native_error".to_string(),
    }
}

fn sanitize_error_message(code: &str, raw: Option<String>) -> String {
    let msg = raw.unwrap_or_default();
    let trimmed = msg.trim();
    if trimmed.is_empty() {
        default_error_message(code).to_string()
    } else {
        // В UI не отдаём бесконечные технические простыни.
        trimmed.chars().take(300).collect()
    }
}

/// Нормализация `limit`: default 30, clamp `1..=100`.
pub fn normalize_limit(limit: Option<u32>) -> u32 {
    limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

/// Нормализация `offset`: default 0, clamp `0..=u32::MAX / 2`.
pub fn normalize_offset(offset: Option<u32>) -> u32 {
    offset.unwrap_or(0).min(MAX_OFFSET)
}

#[derive(Debug, Deserialize)]
struct NativeErrorBody {
    code: Option<String>,
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct NativeEnvelope<T> {
    ok: bool,
    data: Option<T>,
    error: Option<NativeErrorBody>,
}

/// Разобрать JSON-конверт натива `{"ok":true,"data":...}` /
/// `{"ok":false,"error":{"code","message"}}` в типизированный результат.
pub fn parse_envelope<T: DeserializeOwned>(raw: &str) -> Result<T, GalleryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GalleryError::new(
            "native_error",
            "Пустой ответ нативного моста",
        ));
    }
    let envelope: NativeEnvelope<T> = serde_json::from_str(trimmed)
        .map_err(|_| GalleryError::new("native_error", "Некорректный ответ нативного моста"))?;

    if envelope.ok {
        envelope
            .data
            .ok_or_else(|| GalleryError::new("native_error", "Нативный мост вернул пустые данные"))
    } else if let Some(err) = envelope.error {
        let code = normalize_error_code(err.code);
        let message = sanitize_error_message(&code, err.message);
        Err(GalleryError::new(&code, message))
    } else {
        Err(GalleryError::new(
            "native_error",
            "Нативный мост вернул ошибку без описания",
        ))
    }
}

// ───────────────────────────── Команды ─────────────────────────────

/// Свежие медиа (image + video) по убыванию `created_at`.
#[tauri::command]
pub async fn list_recent_media(
    app: tauri::AppHandle,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<MediaPage, GalleryError> {
    let limit = normalize_limit(limit);
    let offset = normalize_offset(offset);

    #[cfg(target_os = "android")]
    {
        android::list_recent_media(&app, limit, offset).await
    }
    #[cfg(target_os = "ios")]
    {
        ios::list_recent_media(&app, limit, offset).await
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (&app, limit, offset);
        Err(GalleryError::unsupported())
    }
}

/// Оригинал медиа по непрозрачному `id` из `list_recent_media`.
#[tauri::command]
pub async fn read_media_asset(
    app: tauri::AppHandle,
    id: String,
) -> Result<MediaAssetContent, GalleryError> {
    #[cfg(target_os = "android")]
    {
        android::read_media_asset(&app, id).await
    }
    #[cfg(target_os = "ios")]
    {
        ios::read_media_asset(&app, id).await
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (&app, id);
        Err(GalleryError::unsupported())
    }
}

/// Повторный запрос доступа из шторки (Android: повторный системный запрос
/// либо экран настроек приложения при постоянном отказе).
#[tauri::command]
pub async fn request_media_permission(
    app: tauri::AppHandle,
) -> Result<PermissionState, GalleryError> {
    #[cfg(target_os = "android")]
    {
        android::request_media_permission(&app).await
    }
    #[cfg(target_os = "ios")]
    {
        ios::request_media_permission(&app).await
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = &app;
        Err(GalleryError::unsupported())
    }
}

// ───────────────────────────── Android ─────────────────────────────

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use jni::objects::{GlobalRef, JObject, JValue};
    use jni::JavaVM;
    use std::time::Duration;
    use tauri::{AppHandle, Manager};
    use tokio::sync::oneshot;

    /// Запас на ожидание системного диалога разрешений (60 с в Kotlin) +
    /// выполнение запроса/копирования видео.
    const CALL_TIMEOUT: Duration = Duration::from_secs(75);
    /// Получение JavaVM/Activity на UI-потоке должно занимать миллисекунды.
    const HANDLE_TIMEOUT: Duration = Duration::from_secs(15);

    pub async fn list_recent_media(
        app: &AppHandle,
        limit: u32,
        offset: u32,
    ) -> Result<MediaPage, GalleryError> {
        let raw = invoke_json(app, AndroidCall::List { limit, offset }).await?;
        parse_envelope::<MediaPage>(&raw)
    }

    pub async fn read_media_asset(
        app: &AppHandle,
        id: String,
    ) -> Result<MediaAssetContent, GalleryError> {
        let raw = invoke_json(app, AndroidCall::Read { id }).await?;
        parse_envelope::<MediaAssetContent>(&raw)
    }

    pub async fn request_media_permission(
        app: &AppHandle,
    ) -> Result<PermissionState, GalleryError> {
        let raw = invoke_json(app, AndroidCall::RequestPermission).await?;
        parse_envelope::<PermissionState>(&raw)
    }

    enum AndroidCall {
        List { limit: u32, offset: u32 },
        Read { id: String },
        RequestPermission,
    }

    impl AndroidCall {
        fn invoke(
            self,
            env: &mut jni::JNIEnv<'_>,
            activity: &JObject<'_>,
        ) -> Result<String, GalleryError> {
            let (result, method) = match self {
                AndroidCall::List { limit, offset } => {
                    let limit_i = limit.min(i32::MAX as u32) as i32;
                    let offset_i = offset.min(i32::MAX as u32) as i32;
                    let res = env
                        .call_method(
                            activity,
                            "echoMediaList",
                            "(II)Ljava/lang/String;",
                            &[JValue::Int(limit_i), JValue::Int(offset_i)],
                        )
                        .map_err(jni_error("MainActivity.echoMediaList"))?;
                    (res, "echoMediaList")
                }
                AndroidCall::Read { id } => {
                    let id_j = env.new_string(&id).map_err(jni_error("new_string(id)"))?;
                    let res = env
                        .call_method(
                            activity,
                            "echoMediaRead",
                            "(Ljava/lang/String;)Ljava/lang/String;",
                            &[(&id_j).into()],
                        )
                        .map_err(jni_error("MainActivity.echoMediaRead"))?;
                    (res, "echoMediaRead")
                }
                AndroidCall::RequestPermission => {
                    let res = env
                        .call_method(
                            activity,
                            "echoMediaRequestPermission",
                            "()Ljava/lang/String;",
                            &[],
                        )
                        .map_err(jni_error("MainActivity.echoMediaRequestPermission"))?;
                    (res, "echoMediaRequestPermission")
                }
            };

            if let Ok(true) = env.exception_check() {
                let _ = env.exception_describe();
                let _ = env.exception_clear();
                return Err(GalleryError::new(
                    "native_error",
                    format!("android: {method} threw a JVM exception"),
                ));
            }

            let obj = result
                .l()
                .map_err(jni_error(&format!("{method} return value")))?;
            if obj.is_null() {
                return Err(GalleryError::new(
                    "native_error",
                    format!("android: {method} returned null"),
                ));
            }
            let jstr: jni::objects::JString = obj.into();
            let java_str = env
                .get_string(&jstr)
                .map_err(jni_error(&format!("get_string({method})")))?;
            Ok(String::from(java_str))
        }
    }

    fn jni_error(step: impl Into<String>) -> impl Fn(jni::errors::Error) -> GalleryError {
        let step = step.into();
        move |e| {
            // Kotlin-методы исключений не бросают (ловят всё внутри и отдают
            // JSON-конверт), сюда попадают только сбои JNI-вызова.
            log::error!("[GALLERY] android jni failed at {step}: {e}");
            GalleryError::new("native_error", format!("android-jni[{step}]: {e}"))
        }
    }

    async fn invoke_json(app: &AppHandle, call: AndroidCall) -> Result<String, GalleryError> {
        let (tx, rx) = oneshot::channel::<Result<(JavaVM, GlobalRef), GalleryError>>();
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| GalleryError::new("native_error", "android: main window not found"))?;

        window
            .with_webview(move |webview| {
                // exec() выполняется на UI-потоке Android и отдаёт JNIEnv +
                // инстанс MainActivity (как в file_open.rs). Здесь только
                // снимаем JavaVM + глобальную ссылку, тяжёлый вызов — в
                // spawn_blocking ниже.
                webview.jni_handle().exec(move |env, activity, _wv| {
                    let res = (|| -> Result<(JavaVM, GlobalRef), GalleryError> {
                        let vm = env.get_java_vm().map_err(jni_error("get_java_vm"))?;
                        let global = env
                            .new_global_ref(activity)
                            .map_err(jni_error("new_global_ref(activity)"))?;
                        Ok((vm, global))
                    })();
                    let _ = tx.send(res);
                });
            })
            .map_err(|e| GalleryError::new("native_error", format!("android-with-webview: {e}")))?;

        let (vm, activity) = match tokio::time::timeout(HANDLE_TIMEOUT, rx).await {
            Ok(Ok(Ok(v))) => v,
            Ok(Ok(Err(e))) => return Err(e),
            Ok(Err(_)) => {
                return Err(GalleryError::new(
                    "native_error",
                    "android: bridge closed before activity ref",
                ))
            }
            Err(_) => {
                return Err(GalleryError::new(
                    "bridge_timeout",
                    "android: не удалось получить Activity вовремя",
                ))
            }
        };

        let join = tauri::async_runtime::spawn_blocking(move || -> Result<String, GalleryError> {
            let mut env = vm
                .attach_current_thread()
                .map_err(jni_error("attach_current_thread"))?;
            let result = call.invoke(&mut env, activity.as_obj());
            // Ссылку отпускаем, пока поток ещё привязан к JVM (иначе
            // GlobalRef::drop сделает лишний attach/detach).
            drop(activity);
            result
        });

        match tokio::time::timeout(CALL_TIMEOUT, join).await {
            Ok(Ok(res)) => res,
            Ok(Err(e)) => Err(GalleryError::new(
                "native_error",
                format!("android: blocking task failed: {e}"),
            )),
            Err(_) => Err(GalleryError::new(
                "bridge_timeout",
                "Нативный мост Android не ответил вовремя",
            )),
        }
    }
}

// ─────────────────────────────── iOS ───────────────────────────────

#[cfg(target_os = "ios")]
mod ios {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_int};
    use std::time::Duration;

    /// Практический запас поверх Swift-таймаута запроса авторизации (60 с)
    /// и бюджета миниатюр (4 с).
    const LIST_TIMEOUT: Duration = Duration::from_secs(75);
    /// Картинка — 30 с, видео — 60 с (iCloud) плюс миниатюра.
    const READ_TIMEOUT: Duration = Duration::from_secs(75);
    /// Системный запрос доступа (60 с) либо limited-picker (60 с).
    const PERMISSION_TIMEOUT: Duration = Duration::from_secs(75);

    extern "C" {
        /// Swift-мост: `gen/apple/Sources/app/EchoMediaGallery.swift`.
        /// Возвращают `strdup(json)`; память освобождает `echo_media_free_json`.
        fn echo_media_list(limit: c_int, offset: c_int) -> *mut c_char;
        fn echo_media_read(id: *const c_char) -> *mut c_char;
        fn echo_media_request_permission() -> *mut c_char;
        fn echo_media_free_json(ptr: *mut c_char);
        /// Опциональный helper для показа limited-picker с main thread.
        /// `echo_media_request_permission` уже показывает пикер внутри Swift
        /// (с ожиданием закрытия), так что из Rust он не вызывается.
        #[allow(dead_code)]
        fn echo_media_present_limited_picker() -> c_int;
    }

    pub async fn list_recent_media(
        _app: &tauri::AppHandle,
        limit: u32,
        offset: u32,
    ) -> Result<MediaPage, GalleryError> {
        let limit_i32 = limit.min(i32::MAX as u32) as i32;
        let offset_i32 = offset.min(i32::MAX as u32) as i32;
        let raw = invoke_c("list_recent_media", LIST_TIMEOUT, move || {
            let ptr = unsafe { echo_media_list(limit_i32, offset_i32) };
            take_c_string(ptr)
        })
        .await?;
        parse_envelope::<MediaPage>(&raw)
    }

    pub async fn read_media_asset(
        _app: &tauri::AppHandle,
        id: String,
    ) -> Result<MediaAssetContent, GalleryError> {
        let raw = invoke_c("read_media_asset", READ_TIMEOUT, move || {
            let c_id = CString::new(id).map_err(|_| {
                GalleryError::new(
                    "invalid_argument",
                    "ios: идентификатор содержит NUL-байт",
                )
            })?;
            let ptr = unsafe { echo_media_read(c_id.as_ptr()) };
            take_c_string(ptr)
        })
        .await?;
        parse_envelope::<MediaAssetContent>(&raw)
    }

    pub async fn request_media_permission(
        _app: &tauri::AppHandle,
    ) -> Result<PermissionState, GalleryError> {
        let raw = invoke_c(
            "request_media_permission",
            PERMISSION_TIMEOUT,
            || {
                let ptr = unsafe { echo_media_request_permission() };
                take_c_string(ptr)
            },
        )
        .await?;
        parse_envelope::<PermissionState>(&raw)
    }

    /// Запустить блокирующий C-вызов в `spawn_blocking` с общим таймаутом.
    async fn invoke_c(
        label: &'static str,
        timeout: Duration,
        call: impl FnOnce() -> Result<String, GalleryError> + Send + 'static,
    ) -> Result<String, GalleryError> {
        let join = tauri::async_runtime::spawn_blocking(call);
        match tokio::time::timeout(timeout, join).await {
            Ok(Ok(res)) => res,
            Ok(Err(e)) => Err(GalleryError::new(
                "native_error",
                format!("ios: blocking task failed: {e}"),
            )),
            Err(_) => Err(GalleryError::new(
                "bridge_timeout",
                format!("ios: {label} не ответил вовремя"),
            )),
        }
    }

    /// Скопировать JSON из C-строки и ВСЕГДА освободить указатель Swift-моста.
    fn take_c_string(ptr: *mut c_char) -> Result<String, GalleryError> {
        if ptr.is_null() {
            return Err(GalleryError::new(
                "native_error",
                "ios: нативный мост вернул nullptr",
            ));
        }
        let parsed = unsafe { CStr::from_ptr(ptr) }.to_str().map(str::to_owned);
        unsafe { echo_media_free_json(ptr) };
        parsed.map_err(|_| {
            GalleryError::new("native_error", "ios: ответ нативного моста не является UTF-8")
        })
    }
}

// ─────────────────────────────── Тесты ─────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dto_serializes_camel_case() {
        let page = MediaPage {
            items: vec![MediaAsset {
                id: "android:image:42".into(),
                media_type: MediaType::Image,
                width: 1600,
                height: 1200,
                duration_ms: None,
                thumbnail_url: "data:image/jpeg;base64,AAAA".into(),
                created_at: 1_700_000_000_000,
            }],
            next_offset: Some(30),
            has_more: true,
            permission: PermissionState::Limited,
        };
        let value = serde_json::to_value(&page).unwrap();
        assert_eq!(value["items"][0]["mediaType"], json!("image"));
        assert_eq!(
            value["items"][0]["thumbnailUrl"],
            json!("data:image/jpeg;base64,AAAA")
        );
        assert_eq!(value["items"][0]["createdAt"], json!(1_700_000_000_000_i64));
        assert!(value["items"][0]["durationMs"].is_null());
        assert_eq!(value["nextOffset"], json!(30));
        assert_eq!(value["hasMore"], json!(true));
        assert_eq!(value["permission"], json!("limited"));
    }

    #[test]
    fn dto_deserializes_native_page() {
        let raw = r#"{
            "items": [
                {"id":"android:video:7","mediaType":"video","width":1080,"height":1920,
                 "durationMs":42000,"thumbnailUrl":"data:image/jpeg;base64,AA==","createdAt":1700000000000}
            ],
            "nextOffset": null,
            "hasMore": false,
            "permission": "granted"
        }"#;
        let page: MediaPage = serde_json::from_str(raw).unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].media_type, MediaType::Video);
        assert_eq!(page.items[0].duration_ms, Some(42_000));
        assert_eq!(page.next_offset, None);
        assert!(!page.has_more);
        assert_eq!(page.permission, PermissionState::Granted);
    }

    #[test]
    fn permission_state_lowercase_roundtrip() {
        for (state, raw) in [
            (PermissionState::Granted, "\"granted\""),
            (PermissionState::Limited, "\"limited\""),
            (PermissionState::Denied, "\"denied\""),
            (PermissionState::Restricted, "\"restricted\""),
            (PermissionState::Prompt, "\"prompt\""),
        ] {
            assert_eq!(serde_json::to_string(&state).unwrap(), raw);
            assert_eq!(serde_json::from_str::<PermissionState>(raw).unwrap(), state);
        }
    }

    #[test]
    fn limit_and_offset_are_clamped() {
        assert_eq!(normalize_limit(None), DEFAULT_LIMIT);
        assert_eq!(normalize_limit(Some(0)), 1);
        assert_eq!(normalize_limit(Some(1)), 1);
        assert_eq!(normalize_limit(Some(30)), 30);
        assert_eq!(normalize_limit(Some(100)), 100);
        assert_eq!(normalize_limit(Some(101)), 100);
        assert_eq!(normalize_limit(Some(u32::MAX)), 100);

        assert_eq!(normalize_offset(None), 0);
        assert_eq!(normalize_offset(Some(0)), 0);
        assert_eq!(normalize_offset(Some(30)), 30);
        assert_eq!(normalize_offset(Some(u32::MAX)), MAX_OFFSET);
        assert_eq!(normalize_offset(Some(MAX_OFFSET)), MAX_OFFSET);
        assert_eq!(normalize_offset(Some(MAX_OFFSET + 1)), MAX_OFFSET);
    }

    #[test]
    fn parse_envelope_ok() {
        let raw = r#"{"ok":true,"data":{"id":"android:image:1","mediaType":"image",
            "width":10,"height":20,"durationMs":null,"thumbnailUrl":"data:x","createdAt":5}}"#;
        let asset: MediaAsset = parse_envelope(raw).unwrap();
        assert_eq!(asset.id, "android:image:1");
        assert_eq!(asset.width, 10);
        assert_eq!(asset.height, 20);
        assert_eq!(asset.duration_ms, None);
    }

    #[test]
    fn parse_envelope_permission_string() {
        let state: PermissionState = parse_envelope(r#"{"ok":true,"data":"limited"}"#).unwrap();
        assert_eq!(state, PermissionState::Limited);
    }

    #[test]
    fn parse_envelope_error_keeps_known_code() {
        let err = parse_envelope::<MediaPage>(
            r#"{"ok":false,"error":{"code":"too_large","message":"Изображение больше 24 МБ"}}"#,
        )
        .unwrap_err();
        assert_eq!(err.code, "too_large");
        assert_eq!(err.message, "Изображение больше 24 МБ");
    }

    #[test]
    fn parse_envelope_error_maps_unknown_code_to_native_error() {
        let err = parse_envelope::<MediaPage>(
            r#"{"ok":false,"error":{"code":"something_weird","message":"boom"}}"#,
        )
        .unwrap_err();
        assert_eq!(err.code, "native_error");
        assert_eq!(err.message, "boom");

        let err = parse_envelope::<MediaPage>(r#"{"ok":false,"error":{}}"#).unwrap_err();
        assert_eq!(err.code, "native_error");
        assert_eq!(err.message, default_error_message("native_error"));
    }

    #[test]
    fn parse_envelope_error_defaults_message_by_code() {
        let err = parse_envelope::<MediaPage>(
            r#"{"ok":false,"error":{"code":"permission_denied","message":"  "}}"#,
        )
        .unwrap_err();
        assert_eq!(err.code, "permission_denied");
        assert_eq!(err.message, "Нет доступа к галерее");
    }

    #[test]
    fn parse_envelope_rejects_garbage() {
        assert_eq!(
            parse_envelope::<MediaPage>("").unwrap_err().code,
            "native_error"
        );
        assert_eq!(
            parse_envelope::<MediaPage>("not json").unwrap_err().code,
            "native_error"
        );
        assert_eq!(
            parse_envelope::<MediaPage>("{\"ok\":true}")
                .unwrap_err()
                .code,
            "native_error"
        );
        assert_eq!(
            parse_envelope::<MediaPage>("{\"ok\":false}")
                .unwrap_err()
                .code,
            "native_error"
        );
        assert_eq!(
            parse_envelope::<MediaPage>("{\"ok\":true,\"data\":{\"broken\":1}}")
                .unwrap_err()
                .code,
            "native_error"
        );
    }

    #[test]
    fn error_serializes_code_and_message() {
        let value = serde_json::to_value(GalleryError::new("not_found", "нет файла")).unwrap();
        assert_eq!(value, json!({"code": "not_found", "message": "нет файла"}));
    }
}

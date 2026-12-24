#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod crypto;
mod device;
// Системное открытие файлов на мобильных (Android FileProvider + chooser,
// iOS QuickLook). На десктопе команды есть, но возвращают "unsupported".
mod file_open;
// OTA фронтенда: подмена asset-provider'а Tauri на подписанный бандл из
// Supabase Storage (tauri-plugin-hotswap). Инициализируется в run().
mod hotswap;
mod media;
// Нативный мост галереи (Android MediaStore; iOS-заглушка до этапа 4):
// list_recent_media / read_media_asset / request_media_permission.
mod media_gallery;
// Настоящий выход приложения (Android back при пустом back-стеке):
// finishAndRemoveTask через JNI — не kill процесса (см. app_exit.rs).
mod app_exit;
mod notification;
mod qr_auth;
mod stickers;
mod storage;
mod vault;

use file_open::{open_file_ios, open_file_system};
use notification::NotificationManager;
use storage::StorageManager;
use tauri::{AppHandle, Emitter, Listener, Manager};
use vault::Vault;

/// Команда, вызываемая из JS при клике на уведомление
#[tauri::command]
fn handle_notification_click(app: tauri::AppHandle, chat_id: String) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_focus();
    }
    let _ = app.emit("notification-clicked", chat_id);
}

/// Включает WebKitGTK media_stream для getUserMedia() (камера/микрофон).
/// wry 0.55 НЕ устанавливает enable-media-stream по умолчанию →
/// WebKitGTK блокирует getUserMedia с NotAllowedError.
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
fn enable_media_stream(app: &AppHandle<tauri::Wry>) {
    use webkit2gtk::{PermissionRequestExt, SettingsExt, WebViewExt};

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.with_webview(move |webview| {
            let wk = webview.inner();

            // Барьер 1: включить MediaStream API
            if let Some(settings) = wk.settings() {
                settings.set_enable_media_stream(true);
                log::info!("[Media] WebKitGTK media_stream enabled");
            }

            // Барьер 2: отвечать на permission request. Без хендлера
            // WebKitGTK авто-DENY на getUserMedia → NotAllowedError
            // (без диалога, молча). Граним всё: мессенджер запрашивает
            // только медиа, системных диалогов не нужно — работает
            // одинаково на GNOME, hyprland и любом WM.
            wk.connect_permission_request(|_, request| {
                request.allow();
                log::info!("[Media] permission request auto-granted");
                true // true = сигнал обработан, дальше не гоним
            });
        });
    } else {
        log::warn!("[Media] main webview window not found");
    }
}

/// No-op для не-Linux платформ (Windows/macOS используют WebView2/WKWebView,
/// где getUserMedia работает по умолчанию или через другие механизмы).
#[cfg(not(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
)))]
fn enable_media_stream(_app: &AppHandle<tauri::Wry>) {}

/// Инициализация менеджера уведомлений
fn init_notification_manager(app: &AppHandle<tauri::Wry>) {
    let supabase_url = std::env::var("NEXT_PUBLIC_SUPABASE_URL")
        .unwrap_or_else(|_| "https://aoxzpqwiwuzypydexfrn.supabase.co".to_string());
    let supabase_anon_key = std::env::var("NEXT_PUBLIC_SUPABASE_ANON_KEY")
        .unwrap_or_else(|_| "sb_publishable_AZAFBfQ2W5HPP9a78ty4hA_cokr8Y19".to_string());

    let manager = NotificationManager::new(app.clone(), supabase_url, supabase_anon_key);
    app.manage(manager);
    log::info!("[Notifications] Manager initialized");
}

/// Инициализация менеджера локального хранилища SQLite (rusqlite, одно соединение)
fn init_storage_manager(app: &AppHandle<tauri::Wry>) {
    // Логируем все возможные пути
    if let Ok(dir) = app.path().app_data_dir() {
        log::info!("[Storage] app_data_dir: {:?}", dir);
    } else {
        log::error!("[Storage] app_data_dir FAILED");
    }

    if let Ok(dir) = app.path().app_local_data_dir() {
        log::info!("[Storage] app_local_data_dir: {:?}", dir);
    } else {
        log::error!("[Storage] app_local_data_dir FAILED");
    }

    let manager = StorageManager::new(app);
    app.manage(manager);
    log::info!("[Storage] Manager initialized (rusqlite monopoly)");
}

/// Инициализация Vault (AES-256-GCM шифрование с привязкой к устройству)
fn init_vault(app: &AppHandle<tauri::Wry>) {
    let mut vault = Vault::new();
    match vault.initialize(app) {
        Ok(()) => {
            log::info!("[Vault] Initialized successfully (AES-256-GCM)");
        }
        Err(e) => {
            log::error!("[Vault] Failed to initialize: {}", e);
            // Не падаем — vault будет проверять ready флаг при каждой операции
        }
    }
    app.manage(vault);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // hotswap::build забирает Context, подменяет asset provider и возвращает
    // плагин + модифицированный Context. Поэтому Context создаём ДО Builder,
    // а в run() передаём уже обновлённый.
    let context = tauri::generate_context!();
    let (hotswap_plugin, context) = hotswap::build(context);

    let builder = tauri::Builder::default()
        .plugin(hotswap_plugin)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        // tauri-plugin-sql УДАЛЁН — монополия rusqlite
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_deep_link::init());

    // Single-instance плагин доступен только на десктопе (Windows/Linux/macOS).
    // На Android/iOS он не нужен и не компилируется.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        // Перехватываем второй экземпляр (warm start на десктопе).
        // Если в CLI-аргументах есть echomes:// — эмитим событие
        // для уже работающего фронтенда.
        if let Some(url) = args.iter().find(|a| a.starts_with("echomes://")) {
            let _ = app.emit("deep-link://new-url", vec![url.clone()]);
        }
        // Выводим окно на передний план
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_focus();
        }
    }));

    builder
        .invoke_handler(tauri::generate_handler![
            // Notification commands
            handle_notification_click,
            notification::get_notification_settings,
            notification::update_notification_settings,
            notification::set_fcm_token,
            notification::get_fcm_token,
            notification::show_local_notification,
            notification::start_background_polling,
            // Crypto commands (BIP-39 + X25519/x25519-dalek, E2EE ключ в KeyStore)
            crypto::generate_mnemonic,
            crypto::validate_mnemonic,
            crypto::crypto_derive_keys,
            crypto::crypto_set_key,
            crypto::crypto_get_public_key,
            crypto::crypto_status,
            crypto::crypto_encrypt,
            crypto::crypto_decrypt,
            // v:2 raw-bytes медиа (голосовые/файлы): raw IPC + JSON/base64 (Android)
            crypto::crypto_encrypt_bytes,
            crypto::crypto_decrypt_bytes,
            crypto::crypto_encrypt_bytes_json,
            crypto::crypto_decrypt_bytes_json,
            crypto::voice_v4_encrypt_chunk,
            crypto::voice_v4_decrypt_chunk,
            crypto::crypto_sign,
            crypto::crypto_verify,
            crypto::crypto_clear,
            crypto::crypto_persist_key,
            crypto::crypto_restore_key,
            crypto::crypto_qr_ephemeral_keypair,
            crypto::crypto_qr_decrypt,
            crypto::group_gen_seed,
            crypto::group_seal_metadata,
            crypto::group_seal_key_packet,
            crypto::group_open_key_packet,
            crypto::group_open_metadata,
            // Открытие файлов системным механизмом (мобильные):
            // Android → FileProvider + ACTION_VIEW chooser, iOS → QuickLook
            open_file_system,
            // Галерея устройства (AttachmentSheet): Android MediaStore, iOS stub
            media_gallery::list_recent_media,
            media_gallery::read_media_asset,
            media_gallery::request_media_permission,
            // Back-навигация: настоящий выход при пустом back-стеке (Android)
            app_exit::exit_app,
            open_file_ios,
            // Media encryption commands (Shield Media: AES-256-GCM)
            media::media_encrypt,
            media::media_decrypt,
            media::media_key_status,
            // Shield Media v2: random per-file DEK, header+AAD, one-time X25519 release
            media::media_encrypt_v2,
            media::media_decrypt_v2,
            media::media_key_request_create,
            media::media_key_request_cancel,
            // QR Auth commands (E2EE key exchange: crypto + broadcast via Supabase Realtime)
            qr_auth::qr_send_e2ee_key,
            // Storage commands (rusqlite, AES-256-GCM через vault)
            storage::save_session,
            storage::get_session,
            storage::get_latest_session,
            storage::delete_session,
            storage::get_all_sessions,
            storage::save_device,
            storage::get_devices,
            storage::delete_device,
            storage::save_account,
            storage::get_account,
            // Theme commands
            storage::save_theme,
            storage::get_theme,
            storage::get_all_themes,
            storage::delete_theme,
            storage::get_active_theme_id,
            storage::set_active_theme_id,
            // Chat wallpaper commands
            storage::save_chat_wallpaper,
            storage::get_chat_wallpaper,
            storage::delete_chat_wallpaper,
            // Auth progress commands (persist auth across app restarts)
            storage::save_auth_progress,
            storage::get_auth_progress,
            storage::delete_auth_progress,
            storage::list_auth_progress_prefix,
            storage::delete_auth_progress_prefix,
            // Vault commands (AES-256-GCM encryption)
            vault::vault_encrypt,
            vault::vault_decrypt,
            vault::vault_status,
            vault::vault_derive_key,
            vault::vault_logout,
            // Sticker commands
            stickers::decode_webp_info,
            stickers::decode_webp_to_rgba,
            stickers::decode_tgs_info,
            stickers::decode_tgs_frame,
            stickers::decode_webm_info,
            stickers::decode_webm_frame,
            stickers::decode_png_info,
            stickers::decode_png_to_rgba,
            stickers::is_android,
            stickers::is_mobile,
        ])
        .setup(|app| {
            // Логгер: на десктопе — только в debug-сборке (читается из
            // терминала), на мобильных — ВСЕГДА, включая release: таргет
            // Stdout на Android уходит в logcat (android_logger), на iOS — в
            // os_log (Console.app). Без этого release-сборка на устройстве
            // немая: не видно ни JNI-сбоев file_open, ни JS-логов моста
            // [OPEN-MOBILE] из lib/files.ts. Таргет LogDir пишет файловый
            // дубль в app_log_dir — можно запросить у юзера для отчёта.
            let is_mobile = cfg!(target_os = "android") || cfg!(target_os = "ios");
            if cfg!(debug_assertions) || is_mobile {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            // Порядок важен: сначала storage (создаёт таблицы), потом vault (шифрует)
            init_storage_manager(app.handle());
            init_vault(app.handle());
            // Phase 0: E2EE-приватный ключ живёт в Rust KeyStore (Zeroizing).
            // Управляем до команд, чтобы crypto::crypto_* всегда видели состояние.
            app.manage(crypto::KeyStore::new());
            init_notification_manager(app.handle());
            enable_media_stream(app.handle());

            app.listen("notification-clicked", |event| {
                println!("[Notifications] Clicked: {:?}", event.payload());
            });

            log::info!("[Setup] All managers initialized, ready for IPC");
            Ok(())
        })
        .run(context)
        .expect("error while running tauri application");
}

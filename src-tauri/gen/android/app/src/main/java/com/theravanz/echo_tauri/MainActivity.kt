package com.theravanz.echo_tauri

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import com.google.firebase.messaging.FirebaseMessaging
import com.theravanz.echo_tauri.media.EchoMediaStore
import org.json.JSONObject

class MainActivity : TauriActivity() {
    private var webView: WebView? = null
    private var pendingCallPayload: Map<String, String>? = null

    companion object {
        private const val TAG = "EchoNative"
        private const val PREFS_FCM = "echo_fcm"
        private const val KEY_FCM_TOKEN = "fcm_token"
    }

    private fun fcmPrefs(): SharedPreferences =
        getSharedPreferences(PREFS_FCM, Context.MODE_PRIVATE)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        createNotificationChannel()
        EchoMediaStore.init(applicationContext)

        // Восстанавливаем ранее сохранённый FCM-токен (переживает перезапуски,
        // когда onNewToken повторно не вызывается Firebase).
        val saved = fcmPrefs().getString(KEY_FCM_TOKEN, null)
        if (!saved.isNullOrEmpty()) {
            FcmTokenHolder.token = saved
        }
        // Явно запрашиваем актуальный токен из Firebase — покрывает первый
        // запуск и ротацию токена, не полагаясь только на onNewToken.
        refreshFcmTokenFromFirebase()
    }

    /**
     * Запрашивает текущий FCM-токен устройства из Firebase SDK и сохраняет его
     * в память + SharedPreferences, чтобы JS-мост (window.EchoNative.getFcmToken())
     * всегда мог его отдать, даже если onNewToken() уже не сработает повторно.
     */
    private fun refreshFcmTokenFromFirebase() {
        try {
            FirebaseMessaging.getInstance().getToken()
                .addOnSuccessListener { token ->
                    if (!token.isNullOrEmpty()) {
                        FcmTokenHolder.token = token
                        fcmPrefs().edit().putString(KEY_FCM_TOKEN, token).apply()
                        Log.d(TAG, "FCM token refreshed: ${token.take(16)}...")
                    }
                }
                .addOnFailureListener { e ->
                    Log.w(TAG, "FCM getToken failed", e)
                }
        } catch (e: Exception) {
            Log.w(TAG, "FCM getToken threw", e)
        }
    }

    /**
     * JS-мост для фронтенда: window.EchoNative.getFcmToken().
     * Возвращает FCM-токен, который заполняет EchoFirebaseService.onNewToken()
     * в FcmTokenHolder. Фронтенд передаёт его в Rust-бэкенд и Supabase
     * (device_tokens) через useFcm.registerFcmToken().
     */
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        this.webView = webView
        webView.addJavascriptInterface(EchoBridge(), "EchoNative")

        // Если входящий звонок пришёл до готовности WebView (cold start) —
        // отложенный payload срабатывает сразу после загрузки webview.
        pendingCallPayload?.let {
            pendingCallPayload = null
            dispatchIncomingCall(it)
        }
    }

    private inner class EchoBridge {
        @JavascriptInterface
        fun getFcmToken(): String? {
            // Быстрый путь — токен уже в памяти (onNewToken / onCreate).
            val mem = FcmTokenHolder.token
            if (!mem.isNullOrEmpty()) return mem

            // Fallback: токен, сохранённый в SharedPreferences при прошлом запуске.
            // Нужен, если onCreate успел восстановить токен, а фоновый запрос
            // Firebase ещё не вернул свежий.
            val saved = fcmPrefs().getString(KEY_FCM_TOKEN, null)
            if (!saved.isNullOrEmpty()) {
                FcmTokenHolder.token = saved
            }
            return saved
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleCallIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        AppForeground.isForeground = true
        // Cold start: intent может нести данные входящего звонка.
        handleCallIntent(intent)
    }

    override fun onStop() {
        super.onStop()
        AppForeground.isForeground = false
    }

    private fun handleCallIntent(intent: Intent?) {
        if (intent?.getBooleanExtra("echo_incoming", false) != true) return

        val payload = buildMap {
            put("room_id", intent.getStringExtra("echo_room_id") ?: "")
            put("caller_id", intent.getStringExtra("echo_caller_id") ?: "")
            put("caller_name", intent.getStringExtra("echo_caller_name") ?: "")
            put("caller_avatar", intent.getStringExtra("echo_caller_avatar") ?: "")
            put("caller_avatar_path", intent.getStringExtra("echo_caller_avatar_path") ?: "")
            put("caller_avatar_nonce", intent.getStringExtra("echo_caller_avatar_nonce") ?: "")
            put("caller_avatar_mime", intent.getStringExtra("echo_caller_avatar_mime") ?: "")
            put("caller_avatar_media", intent.getStringExtra("echo_caller_avatar_media") ?: "")
        }

        if (webView == null) {
            pendingCallPayload = payload
        } else {
            dispatchIncomingCall(payload)
        }
    }

    /**
     * Инъекция JS в WebView: window.dispatchEvent(new CustomEvent(
     * 'echo-native-incoming-call', { detail: {...} })). CallOverlay слушает
     * это событие и показывает экран входящего звонка.
     */
    private fun dispatchIncomingCall(payload: Map<String, String>) {
        val wv = webView ?: return
        val json = JSONObject(payload).toString()
        val script =
            "(() => { try { " +
            "window.dispatchEvent(new CustomEvent('echo-native-incoming-call', { detail: $json })); " +
            "} catch(e) {} })();"
        wv.post {
            wv.evaluateJavascript(script, null)
        }
        Log.d("EchoNative", "Dispatched echo-native-incoming-call")
    }

    /**
     * Системное открытие файла из приватного кэша (ACTION_VIEW + FileProvider).
     * Вызывается из Rust (file_open.rs) через JNI: весь intent-код живёт здесь,
     * потому что JNI-резолюция методов androidx-классов из Rust ненадёжна
     * (NoSuchMethodError из-за кастомного app-classloader wry).
     * Коды возврата (маппятся в Rust на контракт ошибок):
     *   0 — ок; 1 — файла нет; 2 — нет приложения для mime; 3 — прочий сбой
     *   (detail в Log.e("EchoNative") — реальная причина).
     */
    fun echoOpenFileExternally(path: String, mime: String): Int {
        val file = java.io.File(path)
        if (!file.exists()) return 1
        return try {
            val uri = androidx.core.content.FileProvider.getUriForFile(
                this,
                "$packageName.fileprovider",
                file
            )
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mime)
                addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or
                        Intent.FLAG_ACTIVITY_NEW_TASK
                )
            }
            if (intent.resolveActivity(packageManager) == null) return 2
            startActivity(Intent.createChooser(intent, null))
            0
        } catch (e: android.content.ActivityNotFoundException) {
            2
        } catch (e: Exception) {
            Log.e("EchoNative", "echoOpenFileExternally failed", e)
            3
        }
    }

    /**
     * JNI-точки входа моста галереи (`src-tauri/src/media_gallery.rs`).
     * Вызываются из Rust на фоновом потоке (`spawn_blocking`); возвращают
     * JSON-конверт `{"ok":true,"data":...}` / `{"ok":false,"error":{...}}`,
     * исключения не бросают (вся логика в EchoMediaStore).
     */
    fun echoMediaList(limit: Int, offset: Int): String =
        EchoMediaStore.list(this, limit, offset)

    fun echoMediaRead(id: String): String =
        EchoMediaStore.read(this, id)

    fun echoMediaRequestPermission(): String =
        EchoMediaStore.requestPermission(this)

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        EchoMediaStore.onPermissionResult(requestCode, grantResults)
    }

    /**
     * Системная back-навигация Android: кнопка/жест НЕ закрывает приложение
     * напрямую. Событие уходит в webview как CustomEvent 'echo-native-back',
     * где единый back-стек (lib/back-nav.ts) решает: закрыть верхний слой UI
     * (модалка → панель → открытый чат) или выполнить настоящий выход
     * (invoke('exit_app') → finishAndRemoveTask через JNI, НЕ kill процесса).
     *
     * super.onBackPressed() НЕ вызываем: иначе Activity финишится до того,
     * как JS успеет ответить. Если webview ещё не создан — дефолтное поведение.
     * predictive back (Android 13+) остаётся на onBackPressed-пути, т.к.
     * android:enableOnBackInvokedCallback в манифесте не включён.
     */
    override fun onBackPressed() {
        val wv = webView
        if (wv == null) {
            super.onBackPressed()
            return
        }
        val script =
            "(() => { try { " +
            "window.dispatchEvent(new CustomEvent('echo-native-back')); " +
            "} catch(e) { console.error('[BACK-NAV] native dispatch failed', e); } })();"
        wv.post {
            wv.evaluateJavascript(script, null)
        }
        Log.d(TAG, "System back dispatched to webview (echo-native-back)")
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java)

        val messages = NotificationChannel(
            "echo_messages",
            "Echo Messages",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Уведомления о новых сообщениях"
            enableVibration(true)
            setShowBadge(true)
        }
        manager.createNotificationChannel(messages)

        // Канал входящих звонков — high importance для fullScreenIntent
        val calls = NotificationChannel(
            "echo_calls",
            "Echo Calls",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Входящие звонки"
            enableVibration(true)
            setShowBadge(false)
        }
        manager.createNotificationChannel(calls)
    }
}

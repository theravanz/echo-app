/**
 * Фон первого кадра Tauri/WebView и стартовых оболочек (`/`, фоллбэки `/app` и `/auth`).
 *
 * Должен совпадать с:
 * - `app.windows[0].backgroundColor` в `src-tauri/tauri.conf.json`;
 * - дефолтным `--background` из `app/globals.css` (`oklch(0.08 0.02 280)` ≈ #010105).
 */
export const STARTUP_BG = "#010105";

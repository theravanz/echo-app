// Заглушка @tauri-apps/api/path для Node-тестов.
export async function appCacheDir() {
  return "";
}
export async function join(...parts) {
  return parts.join("/");
}

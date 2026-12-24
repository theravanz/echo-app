// Заглушка @tauri-apps/plugin-fs для Node-тестов.
export const BaseDirectory = { AppCache: "AppCache", Download: "Download" };
export async function writeFile() {}
export async function mkdir() {}
export async function exists() {
  return false;
}

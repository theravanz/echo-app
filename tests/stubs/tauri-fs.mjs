// Заглушка @tauri-apps/plugin-fs для Node-тестов.
export const BaseDirectory = { AppCache: "AppCache", Download: "Download" };

export const fsState = {
  /** (path: string, options?: { baseDir?: string }) => Uint8Array | Promise<Uint8Array> */
  readFileHandler: null,
  readCalls: [],
  removeCalls: [],
};

export function resetFsStub() {
  fsState.readFileHandler = null;
  fsState.readCalls.length = 0;
  fsState.removeCalls.length = 0;
}

export async function readFile(path, options) {
  fsState.readCalls.push({ path, options });
  if (!fsState.readFileHandler) {
    throw new Error(`fs stub: no handler for readFile(${path})`);
  }
  return fsState.readFileHandler(path, options);
}

export async function remove(path, options) {
  fsState.removeCalls.push({ path, options });
}

export async function writeFile() {}
export async function mkdir() {}
export async function exists() {
  return false;
}

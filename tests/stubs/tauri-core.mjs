// Заглушка @tauri-apps/api/core для Node-тестов.
export const tauriState = {
  calls: [],
  invokeHandler: null,
};

export async function invoke(cmd, args) {
  tauriState.calls.push({ cmd, args });
  if (!tauriState.invokeHandler) {
    throw new Error(`tauri stub: no handler for ${cmd}`);
  }
  return tauriState.invokeHandler(cmd, args);
}

export function resetTauriStub() {
  tauriState.calls.length = 0;
  tauriState.invokeHandler = null;
}

export function convertFileSrc(path) {
  return `asset://localhost/${encodeURIComponent(path)}`;
}

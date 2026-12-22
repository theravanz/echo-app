// Заглушка @/lib/files для Node-тестов очереди.
export const filesStub = {
  uploads: [],
  error: null,
};

export function resetFilesStub() {
  filesStub.uploads.length = 0;
  filesStub.error = null;
}

export function isOfflineNow() {
  return false;
}

export function isPermanentMediaError(e) {
  if (!e) return false;
  if (e.offline || e.paused) return false;
  const status = typeof e?.status === "number" ? e.status : undefined;
  return Boolean(status && status >= 400 && status < 500 && status !== 408 && status !== 429);
}

export async function uploadFileCipher(cipher, remotePath) {
  if (filesStub.error) throw filesStub.error;
  filesStub.uploads.push({ cipher, remotePath });
}

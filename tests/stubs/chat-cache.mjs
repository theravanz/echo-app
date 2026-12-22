// Заглушка SQLCipher-кэша для тестов use-secure-media.ts.
export const chatCacheStore = new Map();
export const chatCacheOps = {
  deleted: [],
  deletedKeys: [],
  clearedPrefixes: [],
  sets: [],
};
/** Ключи, запись/удаление которых должна упасть (тесты миграции/ошибок). */
export const chatCacheFailKeys = new Set();

export function resetChatCacheStub() {
  chatCacheStore.clear();
  chatCacheOps.deleted.length = 0;
  chatCacheOps.deletedKeys.length = 0;
  chatCacheOps.clearedPrefixes.length = 0;
  chatCacheOps.sets.length = 0;
  chatCacheFailKeys.clear();
}

export async function cacheDeleteMedia(key) {
  chatCacheOps.deleted.push(key);
  chatCacheStore.delete(key);
}

export async function cacheGetMediaBounded(key) {
  return chatCacheStore.get(key)?.value ?? null;
}

export async function cacheSetMedia(key, value) {
  if (chatCacheFailKeys.has(key)) return false;
  chatCacheOps.sets.push(key);
  chatCacheStore.set(key, {
    value,
    size: typeof value === "string" ? value.length : 0,
    updated_at: Date.now(),
  });
  return true;
}

export function clearCacheMemoryPrefix(prefix) {
  chatCacheOps.clearedPrefixes.push(prefix);
  for (const key of Array.from(chatCacheStore.keys())) {
    if (key.startsWith(prefix)) chatCacheStore.delete(key);
  }
}

export async function listCacheEntriesWithPrefix(prefix) {
  const out = [];
  for (const [key, rec] of chatCacheStore.entries()) {
    if (key.startsWith(prefix)) {
      out.push({ key, size: rec.size, updated_at: rec.updated_at });
    }
  }
  return out;
}

export async function cacheGetBounded(key) {
  return chatCacheStore.get(key)?.value ?? null;
}

export async function cacheSet(key, value) {
  return cacheSetBounded(key, value);
}

export async function cacheSetBounded(key, value) {
  if (chatCacheFailKeys.has(key)) return false;
  chatCacheOps.sets.push(key);
  chatCacheStore.set(key, {
    value,
    size: typeof value === "string" ? value.length : 0,
    updated_at: Date.now(),
  });
  return true;
}

export async function cacheDeleteBounded(key) {
  if (chatCacheFailKeys.has(key)) return false;
  chatCacheOps.deletedKeys.push(key);
  chatCacheStore.delete(key);
  return true;
}

export async function cacheDelete(key) {
  return cacheDeleteBounded(key);
}

// Заглушка @/lib/outbox-media для Node-тестов очереди.
export const outboxBlobStore = new Map();
export const outboxOps = {
  puts: [],
  reads: [],
  deletes: [],
};

export function resetOutboxStub() {
  outboxBlobStore.clear();
  outboxOps.puts.length = 0;
  outboxOps.reads.length = 0;
  outboxOps.deletes.length = 0;
}

export async function putOutboxBlob(tempId, bytes) {
  const rel = `outbox/${tempId}.enc`;
  outboxOps.puts.push({ tempId, rel, size: bytes?.length ?? 0 });
  outboxBlobStore.set(rel, bytes);
  return rel;
}

export async function readOutboxBlob(relPath) {
  outboxOps.reads.push(relPath);
  return outboxBlobStore.get(relPath) ?? null;
}

export async function deleteOutboxBlob(relPath) {
  outboxOps.deletes.push(relPath);
  outboxBlobStore.delete(relPath);
}

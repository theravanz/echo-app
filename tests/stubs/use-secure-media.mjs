// Заглушка @/hooks/echo/use-secure-media для тестов avatar-service.ts.
export const hookStubState = {
  invalidations: [],
  loadSecureCalls: [],
  loadSignedCalls: [],
  legacyBlobCalls: 0,
  loadSecureResult: null,
  loadSignedResult: null,
};

export async function invalidateAvatarMediaCache(scope, targetId, minVersion) {
  hookStubState.invalidations.push({ scope, targetId, minVersion });
}

export async function loadSecureMediaUrl(bucket, path, nonce, mime) {
  hookStubState.loadSecureCalls.push({ bucket, path, nonce, mime });
  return hookStubState.loadSecureResult;
}

export async function loadSignedStorageUrl(bucket, url) {
  hookStubState.loadSignedCalls.push({ bucket, url });
  return hookStubState.loadSignedResult;
}

export function resetHookStub() {
  hookStubState.invalidations.length = 0;
  hookStubState.loadSecureCalls.length = 0;
  hookStubState.loadSignedCalls.length = 0;
  hookStubState.legacyBlobCalls = 0;
  hookStubState.loadSecureResult = null;
  hookStubState.loadSignedResult = null;
}

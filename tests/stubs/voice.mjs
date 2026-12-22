// Заглушка @/lib/voice для Node-тестов очереди.
export const voiceStub = {
  uploads: [],
  error: null,
};

export function resetVoiceStub() {
  voiceStub.uploads.length = 0;
  voiceStub.error = null;
}

export async function uploadVoiceCipher(cipher, remotePath) {
  if (voiceStub.error) throw voiceStub.error;
  voiceStub.uploads.push({ cipher, remotePath });
}

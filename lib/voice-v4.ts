"use client";

import { invoke } from "@tauri-apps/api/core";
import { base64ToBytes, bytesToBase64 } from "@/lib/media";

const MAGIC = new Uint8Array([0x45, 0x43, 0x56, 0x34]); // ECV4
const CHUNK_BYTES = 256 * 1024;

function groupKeyBytes(encoded: string): Uint8Array {
  const raw = atob(encoded);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function safeBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

function toB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function join(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

async function encryptGroupChunk(plain: Uint8Array, key: CryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: safeBytes(iv) }, key, safeBytes(plain)));
  return { nonce: iv, cipher };
}

async function decryptGroupChunk(cipher: Uint8Array, nonce: Uint8Array, key: CryptoKey) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: safeBytes(nonce) }, key, safeBytes(cipher)));
}

/** v4 binary container: magic, chunk count, then length-prefixed nonce+cipher records. */
export async function encryptVoiceV4(
  blob: Blob,
  options: { recipientPublicKey?: string; groupKeyB64?: string },
): Promise<Uint8Array> {
  const chunks = Math.max(1, Math.ceil(blob.size / CHUNK_BYTES));
  const streamSalt = crypto.getRandomValues(new Uint8Array(16));
  const groupKey = options.groupKeyB64
    ? await crypto.subtle.importKey("raw", safeBytes(groupKeyBytes(options.groupKeyB64)), { name: "AES-GCM", length: 256 }, false, ["encrypt"])
    : null;
  if (!groupKey && !options.recipientPublicKey) throw new Error("voice-v4: encryption key is missing");

  const parts: Uint8Array[] = [MAGIC, u32(chunks), streamSalt];
  for (let index = 0; index < chunks; index++) {
    const bytes = safeBytes(new Uint8Array(await blob.slice(index * CHUNK_BYTES, Math.min(blob.size, (index + 1) * CHUNK_BYTES)).arrayBuffer()));
    // The ordinal is encrypted inside each record so records cannot be
    // reordered or replayed without failing authentication/validation.
    const framedPlain = join([u32(index), bytes]);
    let nonce: Uint8Array;
    let cipher: Uint8Array;
    if (groupKey) {
      const encrypted = await encryptGroupChunk(framedPlain, groupKey);
      nonce = encrypted.nonce;
      cipher = encrypted.cipher;
    } else {
      nonce = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await invoke<{ ciphertext: string }>("voice_v4_encrypt_chunk", {
        recipientPubkey: options.recipientPublicKey,
        streamSalt: toB64(streamSalt),
        nonce: toB64(nonce),
        plaintext: bytesToBase64(safeBytes(framedPlain)),
      });
      cipher = base64ToBytes(encrypted.ciphertext);
    }
    parts.push(new Uint8Array([nonce.length]), nonce, u32(cipher.length), cipher);
  }
  return join(parts);
}

export async function decryptVoiceV4(
  container: Uint8Array,
  options: { senderPublicKey?: string; groupKeyB64?: string },
): Promise<Uint8Array> {
  if (container.length < 24 || MAGIC.some((byte, i) => container[i] !== byte)) throw new Error("voice-v4: invalid container");
  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  const count = view.getUint32(4, false);
  if (count < 1 || count > 2048) throw new Error("voice-v4: invalid chunk count");
  const streamSalt = toB64(container.slice(8, 24));
  const groupKey = options.groupKeyB64
    ? await crypto.subtle.importKey("raw", safeBytes(groupKeyBytes(options.groupKeyB64)), { name: "AES-GCM", length: 256 }, false, ["decrypt"])
    : null;
  if (!groupKey && !options.senderPublicKey) throw new Error("voice-v4: decryption key is missing");

  const plainParts: Uint8Array[] = [];
  let at = 24;
  for (let index = 0; index < count; index++) {
    if (at >= container.length) throw new Error("voice-v4: truncated nonce");
    const nonceLength = container[at++];
    if (nonceLength !== 12 || at + nonceLength + 4 > container.length) {
      throw new Error("voice-v4: invalid nonce length");
    }
    const nonce = container.slice(at, at + nonceLength); at += nonceLength;
    const cipherLength = view.getUint32(at, false); at += 4;
    if (cipherLength < 16 || at + cipherLength > container.length) throw new Error("voice-v4: truncated ciphertext");
    const cipher = container.slice(at, at + cipherLength); at += cipherLength;
    const framedPlain = groupKey
      ? await decryptGroupChunk(cipher, nonce, groupKey)
      : base64ToBytes(await invoke<string>("voice_v4_decrypt_chunk", {
          senderPubkey: options.senderPublicKey,
          streamSalt,
          nonce: toB64(nonce),
          ciphertext: bytesToBase64(safeBytes(cipher)),
        }));
    if (framedPlain.length < 4 || new DataView(framedPlain.buffer, framedPlain.byteOffset, framedPlain.byteLength).getUint32(0, false) !== index) {
      throw new Error("voice-v4: chunk order/authentication mismatch");
    }
    plainParts.push(framedPlain.slice(4));
  }
  if (at !== container.length) throw new Error("voice-v4: trailing data");
  return join(plainParts);
}

export const VOICE_V4_CHUNK_BYTES = CHUNK_BYTES;

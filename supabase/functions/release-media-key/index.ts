import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import nacl from 'https://esm.sh/tweetnacl@1.0.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function b64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + CHUNK) as unknown as number[],
    );
  }
  return btoa(bin);
}

/** Карта приватных ключей обёртки: env MEDIA_WRAP_KEYS = {"<key_id>": "<base64 32B secret>"}. */
function readWrapKeys(): Record<string, string> {
  const raw = Deno.env.get('MEDIA_WRAP_KEYS');
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    console.error('[release-media-key] MEDIA_WRAP_KEYS is not valid JSON:', e);
    return {};
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return json(401, { error: 'Missing Authorization header' });
    }

    const userClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) {
      return json(401, { error: 'Invalid or expired session' });
    }

    let payload: Record<string, unknown>;
    try {
      payload = await req.json();
    } catch {
      return json(400, { error: 'Invalid JSON body' });
    }

    const scope = typeof payload.scope === 'string' ? payload.scope : '';
    const target_id = typeof payload.target_id === 'string' ? payload.target_id : '';
    const key_id = typeof payload.key_id === 'string' ? payload.key_id : '';
    const client_public_key =
      typeof payload.client_public_key === 'string' ? payload.client_public_key : '';

    if (scope !== 'profile' && scope !== 'group') {
      return json(400, { error: 'Invalid scope' });
    }
    if (!UUID_RE.test(target_id) || !UUID_RE.test(key_id)) {
      return json(400, { error: 'target_id and key_id must be valid UUIDs' });
    }
    const clientPub = b64ToBytes(client_public_key);
    if (!clientPub || clientPub.length !== nacl.box.publicKeyLength) {
      return json(400, { error: 'client_public_key must be a base64 32-byte X25519 key' });
    }

    const service = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data: rec, error } = await service.rpc('release_media_key', {
      p_actor_id: user.id,
      p_scope: scope,
      p_target_id: target_id,
      p_key_id: key_id,
    });

    if (error) {
      const msg = String(error.message ?? '');
      if (/not authenticated/i.test(msg)) return json(401, { error: msg });
      if (/not a group member|not allowed/i.test(msg)) {
        return json(403, { error: msg, code: 'denied' });
      }
      if (/not the current version|not active/i.test(msg)) {
        return json(409, { error: msg, code: 'stale' });
      }
      if (/not found/i.test(msg)) {
        return json(404, { error: msg, code: 'stale' });
      }
      console.error('[release-media-key] rpc failed:', error);
      return json(500, { error: 'Failed to release media key' });
    }

    const row = rec as Record<string, any> | null;
    if (!row?.wrapped_dek) {
      return json(409, { error: 'Media key has no wrapped DEK', code: 'stale' });
    }

    let wrapped: Record<string, any>;
    try {
      wrapped =
        typeof row.wrapped_dek === 'string'
          ? JSON.parse(row.wrapped_dek)
          : row.wrapped_dek;
    } catch {
      console.error('[release-media-key] invalid wrapped_dek JSON');
      return json(500, { error: 'Stored media key is malformed' });
    }
    if (wrapped?.v !== 1) {
      return json(500, { error: 'Unsupported wrapped DEK format' });
    }

    const wrapKeyId = String(row.wrap_key_id ?? wrapped.wrap_key_id ?? '');
    if (String(wrapped.wrap_key_id ?? '') !== wrapKeyId) {
      console.error('[release-media-key] wrapped_dek.wrap_key_id mismatch');
      return json(500, { error: 'Stored media key is malformed' });
    }
    const serviceSkB64 = readWrapKeys()[wrapKeyId];
    if (!serviceSkB64) {
      console.error('[release-media-key] wrap key not configured:', wrapKeyId);
      return json(500, { error: 'Media wrap key is not configured' });
    }
    const serviceSk = b64ToBytes(serviceSkB64);
    const ephPub = b64ToBytes(String(wrapped.eph_pub ?? ''));
    const boxNonce = b64ToBytes(String(wrapped.nonce ?? ''));
    const ct = b64ToBytes(String(wrapped.ciphertext ?? ''));
    if (
      !serviceSk || serviceSk.length !== nacl.box.secretKeyLength ||
      !ephPub || ephPub.length !== nacl.box.publicKeyLength ||
      !boxNonce || boxNonce.length !== nacl.box.nonceLength ||
      !ct
    ) {
      console.error('[release-media-key] malformed wrap key / wrapped DEK');
      return json(500, { error: 'Stored media key is malformed' });
    }

    // 1) Разворачиваем DEK сервисным приватным ключом.
    const dek = nacl.box.open(ct, boxNonce, ephPub, serviceSk);
    if (!dek || dek.length !== nacl.secretbox.keyLength) {
      console.error('[release-media-key] failed to unwrap DEK');
      return json(500, { error: 'Failed to unwrap media key' });
    }

    // 2) Запечатываем DEK под одноразовый публичный ключ клиента.
    const eph = nacl.box.keyPair();
    const sealNonce = nacl.randomBytes(nacl.box.nonceLength);
    const sealed = nacl.box(dek, sealNonce, clientPub, eph.secretKey);
    if (!sealed) {
      return json(500, { error: 'Failed to seal media key' });
    }

    // Метаданные, против которых Rust сверит заголовок файла до расшифровки.
    return json(200, {
      key_id: row.key_id,
      media_id: row.media_id,
      scope: row.scope,
      target_id: row.target_id,
      version: row.version,
      bucket: row.bucket,
      path: row.path,
      nonce: row.nonce,
      mime: row.mime,
      algorithm: row.algorithm,
      sealed_eph_pub: bytesToB64(eph.publicKey),
      sealed_nonce: bytesToB64(sealNonce),
      sealed_ciphertext: bytesToB64(sealed),
    });
  } catch (err) {
    console.error('[release-media-key] Unexpected error:', err);
    return json(500, { error: 'Internal error' });
  }
});

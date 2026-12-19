import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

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

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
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

    const key_id = typeof payload.key_id === 'string' ? payload.key_id : '';
    const media_id = typeof payload.media_id === 'string' ? payload.media_id : '';
    const wrap_key_id = typeof payload.wrap_key_id === 'string' ? payload.wrap_key_id : '';
    const nonce = typeof payload.nonce === 'string' ? payload.nonce : '';
    const mime = typeof payload.mime === 'string' ? payload.mime : '';
    const wrap_format = Number.isInteger(payload.wrap_format) ? Number(payload.wrap_format) : 1;

    if (!UUID_RE.test(key_id) || !UUID_RE.test(media_id) || !UUID_RE.test(wrap_key_id)) {
      return json(400, { error: 'key_id, media_id and wrap_key_id must be valid UUIDs' });
    }
    if (!nonce || !mime) {
      return json(400, { error: 'nonce and mime are required' });
    }

    const wrapped = parseJsonObject(payload.wrapped_dek);
    if (!wrapped) {
      return json(400, { error: 'wrapped_dek must be a JSON object or JSON string' });
    }
    if (wrapped.v !== 1) {
      return json(400, { error: 'Unsupported wrapped_dek format version' });
    }
    if (typeof wrapped.wrap_key_id !== 'string' || wrapped.wrap_key_id !== wrap_key_id) {
      return json(400, { error: 'wrapped_dek.wrap_key_id must match wrap_key_id' });
    }
    if (
      typeof wrapped.eph_pub !== 'string' ||
      typeof wrapped.nonce !== 'string' ||
      typeof wrapped.ciphertext !== 'string' ||
      !wrapped.eph_pub ||
      !wrapped.nonce ||
      !wrapped.ciphertext
    ) {
      return json(400, { error: 'wrapped_dek is missing eph_pub/nonce/ciphertext' });
    }

    const service = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data, error } = await service.rpc('register_media_key', {
      p_actor_id: user.id,
      p_key_id: key_id,
      p_media_id: media_id,
      p_wrapped_dek: JSON.stringify(wrapped),
      p_wrap_key_id: wrap_key_id,
      p_nonce: nonce,
      p_mime: mime,
      p_wrap_format: wrap_format,
    });

    if (error) {
      const msg = String(error.message ?? '');
      if (/not authenticated/i.test(msg)) return json(401, { error: msg });
      if (/not allowed|only draft owner/i.test(msg)) {
        return json(403, { error: msg, code: 'denied' });
      }
      if (/not found/i.test(msg)) {
        return json(404, { error: msg, code: 'stale' });
      }
      if (/not a draft|mismatch/i.test(msg)) {
        return json(409, { error: msg, code: 'stale' });
      }
      if (/wrap_key_id/i.test(msg)) {
        return json(409, { error: msg, code: 'stale' });
      }
      if (/required|must be|media_id/i.test(msg)) {
        return json(400, { error: msg });
      }
      console.error('[register-media-key] rpc failed:', error);
      return json(500, { error: 'Failed to register media key' });
    }

    return json(200, { ok: true, ...(data as Record<string, unknown>) });
  } catch (err) {
    console.error('[register-media-key] Unexpected error:', err);
    return json(500, { error: 'Internal error' });
  }
});

// =================================================================
// Edge Function: media-cleanup
// Фоновая зачистка отозванных объектов Shield Media v2.
//
// Почему не SQL: DELETE FROM storage.objects удаляет только запись в БД,
// а реальный файл в S3 остаётся. Поэтому объект удаляется через Storage API
// (service_role), а статус ключа переводится в revoked только после
// успешного удаления. Просроченные ключи выдаются RPC
// media_cleanup_claim_keys с lease (revoke_after = now() + 10 минут).
//
// Запуск: cron / ручной вызов с Authorization: Bearer <SERVICE_ROLE_KEY>
// либо с заголовком x-cleanup-secret = env MEDIA_CLEANUP_SECRET.
// =================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-cleanup-secret',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  try {
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    if (!serviceKey || !supabaseUrl) {
      return json(500, { error: 'Server is not configured' });
    }

    const authHeader = req.headers.get('Authorization') ?? '';
    const cleanupSecret = Deno.env.get('MEDIA_CLEANUP_SECRET') ?? '';
    const headerSecret = req.headers.get('x-cleanup-secret') ?? '';
    const isServiceRole = authHeader === `Bearer ${serviceKey}`;
    const isSecret =
      cleanupSecret.length > 0 && headerSecret === cleanupSecret;
    if (!isServiceRole && !isSecret) {
      return json(401, { error: 'Unauthorized' });
    }

    let limit = 100;
    try {
      const body = await req.json();
      const n = Number((body as { limit?: unknown } | null)?.limit);
      if (Number.isInteger(n) && n > 0) limit = Math.min(n, 500);
    } catch {
      /* тело необязательно */
    }

    const service = createClient(supabaseUrl, serviceKey);

    const { data: claimed, error: claimErr } = await service.rpc(
      'media_cleanup_claim_keys',
      { p_limit: limit },
    );
    if (claimErr) {
      console.error('[media-cleanup] claim failed:', claimErr);
      return json(500, { error: 'Failed to claim cleanup items' });
    }

    const items = Array.isArray(claimed)
      ? (claimed as Array<{ id?: string; bucket?: string; path?: string }>)
      : [];
    if (items.length === 0) {
      return json(200, { ok: true, claimed: 0, removed: 0, retry: 0 });
    }

    const doneIds: string[] = [];
    const failed: Array<{ id: string; path: string; error: string }> = [];

    for (const item of items) {
      const id = String(item?.id ?? '');
      const bucket = String(item?.bucket ?? 'avatars');
      const path = String(item?.path ?? '');
      if (!id || !path) continue;
      try {
        const { error } = await service.storage.from(bucket).remove([path]);
        if (!error || /not found/i.test(String(error.message ?? ''))) {
          doneIds.push(id);
        } else {
          failed.push({ id, path, error: String(error.message ?? error) });
        }
      } catch (e) {
        failed.push({ id, path, error: String((e as Error)?.message ?? e) });
      }
    }

    let removed = 0;
    if (doneIds.length > 0) {
      const { data: finished, error: finishErr } = await service.rpc(
        'media_cleanup_finish_keys',
        { p_ids: doneIds },
      );
      if (finishErr) {
        console.error('[media-cleanup] finish failed:', finishErr);
        // Объекты уже удалены; ключи останутся revoking и будут повторены
        // после истечения lease (storage.remove для отсутствующего файла
        // трактуется как успех, после чего статус станет revoked).
        return json(500, {
          error: 'Failed to mark cleaned keys',
          claimed: items.length,
          removed: doneIds.length,
          retry: failed.length,
        });
      }
      removed = Number(finished ?? 0);
    }

    return json(200, {
      ok: failed.length === 0,
      claimed: items.length,
      removed,
      retry: failed.length,
      ...(failed.length > 0 ? { failed } : {}),
    });
  } catch (err) {
    console.error('[media-cleanup] Unexpected error:', err);
    return json(500, { error: 'Internal error' });
  }
});

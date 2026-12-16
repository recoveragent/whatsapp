import { createHmac, timingSafeEqual } from 'node:crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';

export async function POST(request: Request) {
  const timestamp = request.headers.get('x-provision-timestamp') ?? '';
  const signature = request.headers.get('x-provision-signature') ?? '';
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !/^[a-f0-9]{64}$/.test(signature)) return new Response(null, { status: 401 });

  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 4096) {
      await reader.cancel();
      return new Response(null, { status: 413 });
    }
    chunks.push(value);
  }
  const body = Buffer.concat(chunks);
  const db = supabaseAdmin();
  let secret = process.env.WA_BRAND_TEAM_SECRET;
  if (!secret) {
    const { data, error } = await db.rpc('brand_team_receiver_key');
    if (error || typeof data !== 'string' || !data) return new Response(null, { status: 503 });
    secret = data;
  }
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return new Response(null, { status: 401 });
  let job;
  try {
    job = JSON.parse(body.toString('utf8'));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!job || job.app !== 'wa' || typeof job.email !== 'string' ||
      !Number.isSafeInteger(job.revision) || job.revision < 1 || typeof job.enabled !== 'boolean') {
    return new Response(null, { status: 400 });
  }
  const apply = () => db.rpc('apply_dashboard_team', {
    p_user_id: job.user_id, p_company_id: job.company_id, p_email: job.email,
    p_revision: job.revision, p_role: job.role, p_enabled: job.enabled,
  });
  let result = await apply();
  if (result.data === 'missing_user' && job.enabled) {
    // Creation can race another delivery. The second RPC checks the actual account.
    await db.auth.admin.createUser({ email: job.email, email_confirm: true });
    result = await apply();
  }
  if (result.error) return new Response(null, { status: 500 });
  return new Response(null, { status: result.data === 'applied' ? 204 : 409 });
}

// Supabase Edge Function: pix-webhook
// Recebe webhooks dos gateways, exige assinatura/token válido, e executa RPC atômica service_role.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405 });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!supabaseUrl || !serviceRoleKey) {
    return new Response(JSON.stringify({ error: 'Supabase não configurado' }), { status: 503 });
  }

  const provider = (new URL(req.url).searchParams.get('provider') ?? 'xpag').toLowerCase();
  const rawBody = await req.text();

  const secretEnvMap: Record<string, string | undefined> = {
    xpag: Deno.env.get('XPAG_WEBHOOK_SECRET') || Deno.env.get('GATEWAY_WEBHOOK_SECRET'),
    atomopay: Deno.env.get('ATOMOPAY_WEBHOOK_SECRET') || Deno.env.get('GATEWAY_WEBHOOK_SECRET'),
    vizzionpay: Deno.env.get('VIZIONPAY_WEBHOOK_SECRET') || Deno.env.get('GATEWAY_WEBHOOK_SECRET')
  };

  const expectedSecret = (secretEnvMap[provider] ?? '').trim();
  if (!expectedSecret) {
    return new Response(JSON.stringify({ error: 'Segredo do webhook não configurado' }), { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ error: 'JSON inválido' }), { status: 400 });
  }

  const sigHeader = (req.headers.get('x-webhook-signature') || '').replace(/^sha256=/i, '').trim().toLowerCase();
  const tokenHeader = (
    req.headers.get('x-webhook-token') ||
    req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
    String(body.token ?? '')
  ).trim();

  const expectedHmac = await hmacSha256Hex(expectedSecret, rawBody);
  const validSig = sigHeader ? timingSafeEqualStr(sigHeader, expectedHmac) : false;
  const validToken = tokenHeader ? timingSafeEqualStr(tokenHeader, expectedSecret) : false;

  if (!validSig && !validToken) {
    return new Response(JSON.stringify({ error: 'Assinatura ou token inválido' }), { status: 401 });
  }

  const txId = String(body.external_id ?? body.transaction_id ?? body.identifier ?? '');
  const eventId = String(body.event_id ?? body.id ?? `${provider}:${txId}:${body.status ?? body.event ?? ''}`);
  const status = String(body.status ?? body.payment_status ?? body.event ?? '').toLowerCase();
  const paidGrossCents = Math.round(Number(body.amount_cents ?? Number(body.amount ?? 0) * 100));
  const e2eId = String(body.e2e_id ?? body.endToEndId ?? '');

  if (!txId) {
    return new Response(JSON.stringify({ error: 'Identificador da transação ausente' }), { status: 400 });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);

  if (['paid', 'confirmed', 'completed', 'approved', 'settled', 'transaction_paid'].includes(status)) {
    const { data, error } = await supabase.rpc('confirm_pix_payment_atomic', {
      p_provider: provider,
      p_provider_event_id: eventId,
      p_transaction_id: txId,
      p_paid_gross_cents: paidGrossCents,
      p_pix_e2e_id: e2eId || null,
      p_raw_payload: body
    });
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
    return new Response(JSON.stringify(data), { status: 200 });
  }

  if (['refunded', 'transaction_refunded'].includes(status)) {
    const { data, error } = await supabase.rpc('reverse_pix_payment_atomic', {
      p_provider: provider,
      p_provider_event_id: eventId,
      p_transaction_id: txId,
      p_reversal_kind: 'refund',
      p_raw_payload: body
    });
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
    return new Response(JSON.stringify(data), { status: 200 });
  }

  if (['chargedback', 'chargeback', 'transaction_charged_back'].includes(status)) {
    const { data, error } = await supabase.rpc('reverse_pix_payment_atomic', {
      p_provider: provider,
      p_provider_event_id: eventId,
      p_transaction_id: txId,
      p_reversal_kind: 'chargeback',
      p_raw_payload: body
    });
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
    return new Response(JSON.stringify(data), { status: 200 });
  }

  if (['canceled', 'cancelled', 'expired', 'transaction_canceled'].includes(status)) {
    const { data, error } = await supabase.rpc('cancel_pix_payment_atomic', {
      p_provider: provider,
      p_provider_event_id: eventId,
      p_transaction_id: txId,
      p_raw_payload: body
    });
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
    return new Response(JSON.stringify(data), { status: 200 });
  }

  return new Response(JSON.stringify({ ok: true, ignored: true, status }), { status: 200 });
});

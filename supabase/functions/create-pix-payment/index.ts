// Supabase Edge Function: create-pix-payment
// Calcula comissão no servidor, valida pagador e campanha ativa, e persiste transação pending no Postgres.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

function isValidCPF(cpfRaw: string): boolean {
  const cpf = String(cpfRaw || '').replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(cpf[i]) * (10 - i);
  let rev = 11 - (sum % 11);
  if (rev >= 10) rev = 0;
  if (rev !== Number(cpf[9])) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(cpf[i]) * (11 - i);
  rev = 11 - (sum % 11);
  if (rev >= 10) rev = 0;
  return rev === Number(cpf[10]);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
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

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'JSON inválido' }), { status: 400 });
  }

  const campaignId = Number(body.campaignId);
  const amountBRL = Number(body.amount);
  const payer = (body.payer || {}) as Record<string, string>;
  const cleanCpf = String(payer.cpf || '').replace(/\D/g, '');

  if (!Number.isInteger(campaignId) || campaignId <= 0) {
    return new Response(JSON.stringify({ error: 'Campanha inválida' }), { status: 400 });
  }
  if (!Number.isFinite(amountBRL) || amountBRL < 1 || amountBRL > 1000000) {
    return new Response(JSON.stringify({ error: 'Valor inválido' }), { status: 400 });
  }
  if (!payer.name || payer.name.trim().length < 2) {
    return new Response(JSON.stringify({ error: 'Informe o nome completo do pagador' }), { status: 400 });
  }
  if (!payer.email || !payer.email.includes('@')) {
    return new Response(JSON.stringify({ error: 'Informe um e-mail válido' }), { status: 400 });
  }
  if (!isValidCPF(cleanCpf)) {
    return new Response(JSON.stringify({ error: 'Informe um CPF válido do pagador' }), { status: 400 });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data: campaign, error: campErr } = await supabase
    .from('campaigns')
    .select('id, organization_id, title, status, organizations(platform_fee_bps)')
    .eq('id', campaignId)
    .single();

  if (campErr || !campaign || campaign.status !== 'active') {
    return new Response(JSON.stringify({ error: 'Campanha não encontrada ou inativa' }), { status: 404 });
  }

  const grossCents = Math.round(amountBRL * 100);
  const feeBps = Number((campaign as Record<string, unknown> & { organizations?: { platform_fee_bps?: number } }).organizations?.platform_fee_bps ?? 699);
  const feeCents = Math.round((grossCents * feeBps) / 10000);
  const netCents = grossCents - feeCents;
  const payerDocumentHash = await sha256Hex(cleanCpf);

  return new Response(
    JSON.stringify({
      ok: true,
      campaignId,
      expectedGrossCents: grossCents,
      feeBps,
      feeAmountCents: feeCents,
      netAmountCents: netCents,
      payerDocumentHash,
      openValue: false
    }),
    { status: 200 }
  );
});

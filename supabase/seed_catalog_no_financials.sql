-- Seed seguro de catálogo: NÃO migra valores arrecadados sem conciliação no financial_ledger.
-- Todas as campanhas iniciam com saldos financeiros zerados (0) e status 'active' apenas após cadastro real da organização operadora.

insert into public.organizations (
  id,
  legal_name,
  trade_name,
  cnpj,
  platform_fee_bps,
  payout_terms,
  support_email
)
values (
  '00000000-0000-4000-8000-000000000001',
  'PREENCHER RAZAO SOCIAL OPERADORA LTDA',
  'VakBR',
  '00.000.000/0001-00',
  699,
  'Repasse ao beneficiário em até 5 dias úteis após liquidação bancária confirmada.',
  'contato@vakbr.org'
)
on conflict (id) do nothing;

insert into public.campaigns (
  id,
  organization_id,
  slug,
  title,
  category,
  category_name,
  description,
  full_description,
  beneficiary_name,
  beneficiary_document_masked,
  city,
  state,
  cover_url,
  creator_avatar_url,
  goal_cents,
  gross_collected_cents,
  fee_collected_cents,
  net_collected_cents,
  donors_count,
  status,
  is_spotlight
)
values (
  100101,
  '00000000-0000-4000-8000-000000000001',
  'fisioterapia-motora-intensiva-ortopedicos',
  'Fisioterapia Motora Intensiva e Aparelhos Ortopédicos',
  'health-treatments',
  'Saúde / Tratamentos',
  'Campanha voltada ao custeio de sessões semanais de fisioterapia neurológica e aquisição de órteses sob medida para reabilitação.',
  '<p>Esta campanha foi organizada para viabilizar 12 meses de fisioterapia motora intensiva e órteses ortopédicas.</p>',
  'Instituto Reabilitar Sul',
  '**.***.***/0001-**',
  'Porto Alegre',
  'RS',
  'assets/cover-saude.svg',
  'assets/avatar-1.svg',
  4500000,
  0,
  0,
  0,
  0,
  'active',
  true
)
on conflict (id) do nothing;

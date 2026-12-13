-- Migration 002: Marcação idempotente de envio Meta CAPI e vista pública segura
create or replace function public.mark_meta_capi_sent(p_transaction_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_updated integer;
begin
  update public.payment_transactions
  set meta_capi_sent_at = now()
  where id = p_transaction_id
    and status = 'paid'
    and meta_capi_sent_at is null;

  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke all on function public.mark_meta_capi_sent(uuid) from public, anon, authenticated;
grant execute on function public.mark_meta_capi_sent(uuid) to service_role;

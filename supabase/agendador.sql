-- Dispara o workflow "Sync HubSpot" do GitHub toda hora, pelo agendador do Supabase.
-- (o agendamento do próprio GitHub pula a maioria das execuções e fica só de reserva)
-- Antes: guarde no Vault, com o nome github_dispatch_token, uma chave do GitHub
-- "fine-grained" só deste repositório, com permissão Actions: Read and write.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function public.trigger_hubspot_sync()
returns bigint language plpgsql security definer set search_path = ''
as $$
declare k text; req bigint;
begin
  select decrypted_secret into k from vault.decrypted_secrets where name = 'github_dispatch_token';
  if k is null then raise exception 'Falta o segredo github_dispatch_token no Vault'; end if;
  select net.http_post(
    url := 'https://api.github.com/repos/arthurgaldino-cpu/dash-reservas-renovacao/actions/workflows/sync.yml/dispatches',
    body := jsonb_build_object('ref', 'main'),
    headers := jsonb_build_object('Authorization', 'Bearer ' || trim(k), 'Accept', 'application/vnd.github+json',
      'Content-Type', 'application/json', 'User-Agent', 'supabase-cron')
  ) into req;
  return req;
end $$;
revoke execute on function public.trigger_hubspot_sync() from public, anon, authenticated;

select cron.schedule('sync-hubspot-hora', '5 * * * *', 'select public.trigger_hubspot_sync()');

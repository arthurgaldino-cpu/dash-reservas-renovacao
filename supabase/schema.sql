-- =====================================================================
-- Dash Reservas & Renovação — schema do Supabase
-- Rode este arquivo inteiro no SQL Editor do Supabase (uma vez).
-- =====================================================================

-- Etapas dos funis (vem de /crm/v3/pipelines/deals)
create table if not exists public.pipeline_stages (
  pipeline_id     text not null,
  pipeline_label  text not null,
  stage_id        text not null,
  stage_label     text not null,
  display_order   int  not null default 0,
  probability     numeric,
  is_closed       boolean not null default false,
  is_won          boolean not null default false,
  primary key (pipeline_id, stage_id)
);

-- Responsáveis (owners) do HubSpot
create table if not exists public.owners (
  owner_id  text primary key,
  name      text,
  email     text
);

-- Estado atual de cada negócio (sobrescrito a cada sync)
create table if not exists public.deals (
  deal_id                 text primary key,
  pipeline_id             text not null,
  stage_id                text not null,
  deal_name               text,
  owner_id                text,
  predio                  text,
  amount                  numeric,
  mensalidade             numeric,
  created_at              timestamptz,
  closed_at               timestamptz,
  stage_entered_at        timestamptz,
  updated_at              timestamptz,
  -- reservas
  checkin_date            date,
  checkout_date           date,
  status_reserva          text,
  motivo_perda            text,
  -- renovação
  fim_contrato            date,
  renovacao_caminho       text,
  renovacao_prazo         text,
  renovacao_mensalidade   numeric,
  renovacao_desconto      numeric,
  -- funil de conversão (Funil de Vendas Yuca): 1ª vez que chegou em cada etapa
  has_application         boolean,
  application_at          timestamptz,
  credito_at              timestamptz,
  elegivel_at             timestamptz,
  reserva_at              timestamptz,
  stage_first             jsonb,  -- {stage_id: 1ª entrada}
  calor                   text,   -- Nível Calor OPPs
  raw                     jsonb,
  synced_at               timestamptz not null default now()
);
create index if not exists deals_pipeline_idx  on public.deals (pipeline_id, stage_id);
create index if not exists deals_closed_idx    on public.deals (closed_at);
-- (se você já tinha rodado uma versão antiga deste arquivo)
alter table public.deals add column if not exists has_application boolean;
alter table public.deals add column if not exists application_at timestamptz;
alter table public.deals add column if not exists credito_at timestamptz;
alter table public.deals add column if not exists elegivel_at timestamptz;
alter table public.deals add column if not exists reserva_at timestamptz;
alter table public.deals add column if not exists stage_first jsonb;
alter table public.deals add column if not exists calor text;
alter table public.deals add column if not exists pipedrive_id text;  -- [Pipedrive] ID do negócio

-- Histórico do Pipedrive (carga sob demanda, workflow "Importar Pipedrive").
-- Etapas já traduzidas para as do Funil de Vendas Yuca no HubSpot.
create table if not exists public.pipedrive_deals (
  deal_id          text primary key,   -- "pd-<id>"
  pipedrive_id     text not null,
  pipeline_id      text not null,      -- funil do HubSpot equivalente
  pd_pipeline      text,               -- funil de origem no Pipedrive
  stage_id         text not null,
  deal_name        text,
  owner_id         text,
  predio           text,
  amount           numeric,
  mensalidade      numeric,
  created_at       timestamptz,
  closed_at        timestamptz,
  stage_entered_at timestamptz,
  motivo_perda     text,
  has_application  boolean,
  application_at   timestamptz,
  credito_at       timestamptz,
  elegivel_at      timestamptz,
  reserva_at       timestamptz,
  stage_first      jsonb,
  calor            text,
  synced_at        timestamptz not null default now()
);
-- Renovações que corriam no Funil de Vendas do Pipedrive (etiqueta "Renovação"): ficam fora do funil de vendas
alter table public.pipedrive_deals add column if not exists renovacao boolean not null default false;
create index if not exists deals_fim_idx       on public.deals (fim_contrato);

-- Foto diária: quantos negócios em cada etapa (gera o histórico)
create table if not exists public.stage_snapshots (
  snapshot_date  date not null,
  pipeline_id    text not null,
  stage_id       text not null,
  deal_count     int  not null,
  amount_sum     numeric,
  primary key (snapshot_date, pipeline_id, stage_id)
);

-- Log de cada execução do sync
create table if not exists public.sync_runs (
  id           bigserial primary key,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text not null default 'running',
  deals_synced int,
  message      text
);

-- Quem pode ver o dashboard
create table if not exists public.allowed_emails (
  email text primary key
);

-- ---------------------------------------------------------------------
-- Segurança (RLS): só e-mails da lista allowed_emails conseguem ler.
-- O script de sync usa a service_role key, que ignora RLS.
-- ---------------------------------------------------------------------
create or replace function public.is_allowed()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.allowed_emails
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

do $$
declare t text;
begin
  foreach t in array array['pipeline_stages','owners','deals','stage_snapshots','sync_runs','allowed_emails','pipedrive_deals']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "read_allowed" on public.%I', t);
    execute format('create policy "read_allowed" on public.%I for select to authenticated using (public.is_allowed())', t);
  end loop;
end $$;

-- Acesso pela API (Data API): o site lê como "authenticated" (filtrado pelo RLS acima),
-- o sync escreve como "service_role". Ninguém anônimo lê nada.
grant usage on schema public to authenticated, service_role;
grant select on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function public.is_allowed() to authenticated;

-- >>> TROQUE pelo seu e-mail (e de quem mais puder ver) <<<
-- insert into public.allowed_emails (email) values ('seu.email@yuca.live');

-- ---------------------------------------------------------------------
-- Pacote compacto do histórico do Pipedrive para o site (1 linha, JSON).
-- 116 mil negócios não cabem em requisições normais; aqui vai só o que o
-- funil precisa: quando chegou em cada etapa (minutos desde 1970), owner,
-- calor e application. Reconstruído no fim de cada "Importar Pipedrive".
-- Cada item: [pipedrive_id, owner_id, calor, has_application, nome*, mensalidade*,
--             lead, tentativa, sucesso, negociacao, credito, elegivel, reserva, application]
-- (* mensalidade só para quem virou reserva; nome também para quem tem application,
--  porque o site conta uma application por pessoa por mês)
-- ---------------------------------------------------------------------
create table if not exists public.pipedrive_compact (
  id        int primary key,
  built_at  timestamptz not null default now(),
  rows      int,
  payload   json
);
alter table public.pipedrive_compact enable row level security;
drop policy if exists "read_allowed" on public.pipedrive_compact;
create policy "read_allowed" on public.pipedrive_compact for select to authenticated using (public.is_allowed());
grant select on public.pipedrive_compact to authenticated;
grant all on public.pipedrive_compact to service_role;

create or replace function public.rebuild_pipedrive_compact()
returns int language plpgsql security definer set search_path = public set statement_timeout = '5min'
as $$
declare n int;
begin
  with sf as (
    select pipedrive_id, owner_id, calor, has_application, deal_name, mensalidade, created_at, application_at,
      (stage_first->>'1481814585')::timestamptz a, (stage_first->>'1500481118')::timestamptz b,
      (stage_first->>'1481814587')::timestamptz c, (stage_first->>'1481814588')::timestamptz d,
      (stage_first->>'1481814589')::timestamptz e, (stage_first->>'1481814590')::timestamptz f,
      (stage_first->>'1481814591')::timestamptz g
    from public.pipedrive_deals
    where not renovacao
  ), r as (
    select *, least(a,b,c,d,e,f,g,created_at) r0, least(b,c,d,e,f,g) r1, least(c,d,e,f,g) r2,
      least(d,e,f,g) r3, least(e,f,g) r4, least(f,g) r5, g r6
    from sf
  ), m as (
    select *, case when has_application then coalesce(application_at, r4, r3) end ra from r
  )
  insert into public.pipedrive_compact (id, built_at, rows, payload)
  select 1, now(), count(*), json_agg(json_build_array(
      pipedrive_id::bigint, owner_id, calor, has_application,
      case when r6 is not null or has_application then deal_name end, case when r6 is not null then mensalidade end,
      floor(extract(epoch from r0) / 60)::bigint, floor(extract(epoch from r1) / 60)::bigint,
      floor(extract(epoch from r2) / 60)::bigint, floor(extract(epoch from r3) / 60)::bigint,
      floor(extract(epoch from r4) / 60)::bigint, floor(extract(epoch from r5) / 60)::bigint,
      floor(extract(epoch from r6) / 60)::bigint, floor(extract(epoch from ra) / 60)::bigint))
  from m
  on conflict (id) do update set built_at = excluded.built_at, rows = excluded.rows, payload = excluded.payload
  returning rows into n;
  return n;
end $$;
revoke execute on function public.rebuild_pipedrive_compact() from public, anon, authenticated;
grant execute on function public.rebuild_pipedrive_compact() to service_role;

-- ---------------------------------------------------------------------
-- Senha única do time (sem e-mail). O site manda o SHA-256 da senha no
-- cabeçalho x-dash-key; o banco guarda só um hash com sal (team_key, que
-- ninguém lê pela API). Para definir ou trocar a senha, no SQL Editor:
--   select public.set_team_password('a senha nova');
-- Quem entra por e-mail (allowed_emails) continua funcionando.
-- ---------------------------------------------------------------------
create table if not exists public.team_key (
  id   int primary key default 1 check (id = 1),
  salt text not null,
  hash text not null
);
alter table public.team_key enable row level security;
revoke all on public.team_key from anon, authenticated;

create or replace function public.team_key_ok()
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.team_key k
    where k.hash = encode(sha256(convert_to(k.salt || coalesce(current_setting('request.headers', true)::json ->> 'x-dash-key', ''), 'UTF8')), 'hex')
  );
$$;

create or replace function public.set_team_password(p text)
returns void language sql security definer set search_path = public
as $$
  insert into public.team_key (id, salt, hash)
  select 1, s, encode(sha256(convert_to(s || encode(sha256(convert_to(p, 'UTF8')), 'hex'), 'UTF8')), 'hex')
  from (select md5(random()::text || clock_timestamp()::text) s) x
  on conflict (id) do update set salt = excluded.salt, hash = excluded.hash;
$$;
revoke execute on function public.set_team_password(text) from public, anon, authenticated;
grant execute on function public.team_key_ok() to anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['pipeline_stages','owners','deals','stage_snapshots','sync_runs','pipedrive_compact']
  loop
    execute format('drop policy if exists "read_team" on public.%I', t);
    execute format('create policy "read_team" on public.%I for select to anon, authenticated using ((select public.team_key_ok()))', t);
    execute format('grant select on public.%I to anon', t);
  end loop;
end $$;
-- o pacote do Pipedrive é grande: dá mais tempo às leituras do site
alter role anon set statement_timeout = '15s';
notify pgrst, 'reload config';

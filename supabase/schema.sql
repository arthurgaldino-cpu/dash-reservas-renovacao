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

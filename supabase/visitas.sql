-- Visitas da Visitown (aba Visitas do site).
-- Rode uma vez no SQL Editor. Depois importe o visitas.csv em Table Editor > visitas > Insert > Import data from CSV.
-- Para atualizar com um export novo: rode "truncate public.visitas;" e importe o CSV novo.
-- Sem nome, telefone, e-mail nem comentários dos visitantes.
create table if not exists public.visitas (
  id             bigint primary key,
  agendada_para  timestamp not null,   -- horário de São Paulo, como vem no export
  solicitada_em  timestamp,
  status         text not null,        -- Realizada | Cancelada
  natureza       text,                 -- Presencial | Videochamada
  motivo         text,                 -- motivo do cancelamento
  consultor      text,
  demonstrador   text,
  imovel         text,
  predio         text,
  custo          numeric,
  duracao_min    int,
  intencao       text,
  portaria       text,
  senha          text,
  condicao       text,
  faxina         text,
  manutencao     text,
  importada_em   timestamptz not null default now()
);
create index if not exists visitas_agendada_idx on public.visitas (agendada_para);

-- Mesmas regras das outras tabelas: e-mail liberado ou senha do time
alter table public.visitas enable row level security;
drop policy if exists "read_allowed" on public.visitas;
create policy "read_allowed" on public.visitas for select to authenticated using (public.is_allowed());
drop policy if exists "read_team" on public.visitas;
create policy "read_team" on public.visitas for select to anon, authenticated using ((select public.team_key_ok()));
revoke all on public.visitas from anon, authenticated;
grant select on public.visitas to anon, authenticated;
grant all on public.visitas to service_role;
notify pgrst, 'reload schema';

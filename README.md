# Dash Reservas & Renovação

Dashboard pessoal que acompanha **reservas** (Funil de Vendas Yuca e (Vendas) Moradia Flexível) e **renovações** (funil Renovação) do HubSpot.

```
HubSpot ──(todo dia 06:00 BRT)──► GitHub Actions ──► Supabase (Postgres) ──► Site (Vercel) com login
```

| Pasta | O que é |
|---|---|
| `sync/sync.mjs` | Script que puxa os negócios do HubSpot e grava no Supabase (Node 20, sem dependências) |
| `.github/workflows/sync.yml` | Agenda o sync todo dia + botão para rodar na hora |
| `supabase/schema.sql` | Tabelas, histórico diário e regras de acesso (RLS) |
| `web/` | O site (HTML + JS puro, Chart.js) |

Custo: **R$ 0** nos planos gratuitos (Supabase Free, GitHub Actions, Vercel Hobby).

Para ver o site com dados de exemplo antes de configurar tudo: abra `web/index.html` por um servidor local (`python3 -m http.server -d web`) ou acesse `?demo` no site publicado.

---

## Passo a passo (≈ 30 min, uma vez só)

### 1. Token do HubSpot (Private App)
Precisa ser Super Admin do HubSpot (ou pedir a um).
1. HubSpot → ⚙️ Configurações → **Integrações → Aplicativos privados** (ou *Development → Legacy apps*) → **Criar app privado**.
2. Nome: `Dash Reservas & Renovação`.
3. Escopos (só leitura): `crm.objects.deals.read`, `crm.objects.owners.read`, `crm.schemas.deals.read`.
4. Crie e **copie o token** (`pat-na1-...`). Não cole em lugar nenhum além do GitHub Secrets.

### 2. Supabase (banco)
1. Crie uma conta em supabase.com → **New project** (região *South America (São Paulo)*).
2. **SQL Editor** → cole o conteúdo de `supabase/schema.sql` → **Run**.
3. Ainda no SQL Editor, libere seu e-mail:
   ```sql
   insert into public.allowed_emails (email) values ('seu.email@yuca.live');
   ```
4. **Project Settings → API**: anote a `Project URL`, a `anon public` key e a `service_role` key (esta é secreta).
5. **Authentication → Sign In / Providers → Email**: deixe ligado. Em **Authentication → URL Configuration**, coloque a URL do site (passo 4) em *Site URL* e em *Redirect URLs*.

### 3. GitHub (código + sync diário)
1. Crie um repositório **privado** (ex.: `dash-reservas-renovacao`) e suba esta pasta.
2. Repo → **Settings → Secrets and variables → Actions → New repository secret**:
   - `HUBSPOT_TOKEN` = token do passo 1
   - `SUPABASE_URL` = Project URL
   - `SUPABASE_SERVICE_KEY` = service_role key
3. Aba **Actions → Sync HubSpot → Run workflow** para rodar a primeira vez. Deve terminar verde com `OK: N negócios`.

### 4. Site (Vercel)
1. Edite `web/config.js` com a `SUPABASE_URL` e a `anon key` (pode commitar: ela é pública, quem protege é o login + RLS).
2. vercel.com → **Add New → Project** → importe o repositório → *Root Directory* = `web` → *Framework* = Other → **Deploy**.
3. Copie a URL gerada e coloque no Supabase (passo 2.5).
4. Abra o site, digite seu e-mail, clique no link que chegar. Pronto — funciona no celular também.

---

## Dia a dia
- O sync roda sozinho às 06:00. A hora da última atualização aparece no topo do dash.
- Quer atualizar agora? GitHub → Actions → Sync HubSpot → **Run workflow**.
- Liberar outra pessoa: `insert into public.allowed_emails (email) values ('...');`
- Se o sync falhar, o GitHub manda e-mail e o erro aparece no topo do dash.

## Como os números são calculados
- **Reserva ganha** = negócio numa etapa fechada com probabilidade 100% (ex.: "Ganho"), contada pela *data de fechamento*.
- **Taxa de conversão** = ganhas ÷ (ganhas + perdidas) fechadas no período.
- **Taxa de renovação** = (Renovado + Transferido + Estendido) ÷ todos os fechados no período no funil Renovação.
- **Vencem em 30/60 dias** = negócios abertos no funil Renovação com *Fim do contrato atual* (`renovacao_fim_contrato`) dentro da janela.
- **Histórico** = foto diária da quantidade por etapa (tabela `stage_snapshots`). Começa a acumular a partir do primeiro sync.

## Mudar funis ou campos
- Funis acompanhados: `DEFAULT_PIPELINES` em `sync/sync.mjs` e `PIPELINES` em `web/config.js`.
- Campos puxados: lista `PROPS` em `sync/sync.mjs` (todos ficam salvos também na coluna `raw`).

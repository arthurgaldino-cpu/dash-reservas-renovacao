# Dash Reservas & Renovação

Dashboard pessoal que acompanha o **funil de reservas** (Funil de Vendas Yuca: Application → Análise de crédito → Elegível → Reserva) e as **renovações** (funil Renovação) do HubSpot.

```
HubSpot ──(toda hora)──► GitHub Actions ──► Supabase (Postgres) ──► Site (GitHub Pages) com login
```

| Pasta | O que é |
|---|---|
| `sync/sync.mjs` | Script que puxa os negócios do HubSpot e grava no Supabase (Node 20, sem dependências) |
| `.github/workflows/sync.yml` | Agenda o sync toda hora + botão para rodar na hora |
| `.github/workflows/pages.yml` | Publica a pasta `web/` no GitHub Pages a cada push |
| `supabase/schema.sql` | Tabelas, histórico diário e regras de acesso (RLS) |
| `supabase/visitas.sql` | Tabela das visitas da Visitown (aba Visitas) |
| `visitown/preparar_csv.py` | Transforma o export da Visitown no `visitas.csv`, sem dados pessoais |
| `web/` | O site (HTML + JS puro, Chart.js) |

Custo: **R$ 0** nos planos gratuitos (Supabase Free, GitHub Actions, GitHub Pages).

Site: **https://arthurgaldino-cpu.github.io/dash-reservas-renovacao/**

Para ver o site com dados de exemplo antes de configurar tudo: abra `web/index.html` por um servidor local (`python3 -m http.server -d web`) ou acesse `?demo` no site publicado.
Enquanto o `web/config.js` não estiver preenchido, o site abre sozinho em modo demo.

---

## Passo a passo (≈ 30 min, uma vez só)

### 1. Token do HubSpot (Private App)
Precisa ser Super Admin do HubSpot (ou pedir a um).
1. HubSpot → ⚙️ Configurações → **Integrações → Aplicativos privados** (ou *Development → Legacy apps*) → **Criar app privado**.
2. Nome: `Dash Reservas & Renovação`.
3. Escopos (só leitura): `crm.objects.deals.read`, `crm.objects.owners.read`, `crm.schemas.deals.read`, `crm.objects.contacts.read` (só para achar applications de teste do time; sem ele o sync usa os e-mails dos responsáveis).
4. Crie e **copie o token** (`pat-na1-...`). Não cole em lugar nenhum além do GitHub Secrets.

### 2. Supabase (banco)
1. Crie uma conta em supabase.com → **New project** (região *South America (São Paulo)*).
2. **SQL Editor** → cole o conteúdo de `supabase/schema.sql` → **Run**.
3. Ainda no SQL Editor, libere seu e-mail:
   ```sql
   insert into public.allowed_emails (email) values ('seu.email@yuca.live');
   ```
4. **Project Settings → API**: anote a `Project URL`, a `anon public` key e a `service_role` key (esta é secreta).
5. **Authentication → Sign In / Providers → Email**: deixe ligado. Em **Authentication → URL Configuration**, coloque a URL do site (passo 4) (`https://arthurgaldino-cpu.github.io/dash-reservas-renovacao/`) em *Site URL* e em *Redirect URLs*.

### 3. GitHub (código + sync de hora em hora)
1. Crie um repositório **privado** (ex.: `dash-reservas-renovacao`) e suba esta pasta.
2. Repo → **Settings → Secrets and variables → Actions → New repository secret**:
   - `HUBSPOT_TOKEN` = token do passo 1
   - `SUPABASE_URL` = Project URL
   - `SUPABASE_SERVICE_KEY` = service_role key
3. Aba **Actions → Sync HubSpot → Run workflow** para rodar a primeira vez. Deve terminar verde com `OK: N negócios`.

### 4. Site (GitHub Pages)
1. Repo → **Settings → Pages → Source: GitHub Actions** (já feito).
2. Edite `web/config.js` com a `SUPABASE_URL` e a `anon key` e faça push (pode commitar: ela é pública, quem protege é o login + RLS). O workflow *Publicar site* republica sozinho.
3. Defina a **senha do time** no SQL Editor: `select public.set_team_password('a senha');` (use uma frase longa). Para trocar, rode de novo: quem estiver com a senha antiga volta para a tela de senha.
4. Abra **https://arthurgaldino-cpu.github.io/dash-reservas-renovacao/** e digite a senha. O navegador guarda o acesso até alguém clicar em *Sair*. Funciona no celular também.
   - O site guarda e envia só o hash da senha; o banco compara com o hash salvo em `team_key` (que a API não expõe). Os e-mails de `allowed_emails` continuam valendo para quem já entrou pelo link.

---

## Dia a dia
- O sync roda toda hora (aos 5 minutos): o agendador do Supabase (`supabase/agendador.sql`) manda o GitHub rodar o workflow. A chave do GitHub fica no Vault, com o nome `github_dispatch_token`, e tem validade: quando vencer, crie outra e troque lá. O agendamento do próprio GitHub fica de reserva, mas ele pula a maioria das execuções (na prática, roda a cada 4 a 8 horas). A hora da última atualização aparece no topo do dash. O histórico diário (`stage_snapshots`) guarda a última foto de cada dia.
- Quer atualizar agora? GitHub → Actions → Sync HubSpot → **Run workflow**.
- Liberar outra pessoa: `insert into public.allowed_emails (email) values ('...');`
- Se o sync falhar, o GitHub manda e-mail e o erro aparece no topo do dash.

## Fica no ar sozinho?
- **Supabase grátis** não expira, mas pausa o projeto depois de 7 dias sem uso do banco. O sync grava no banco todo dia (mesmo quando dá erro no HubSpot, ele registra a tentativa em `sync_runs`), então o projeto não fica parado. Se um dia pausar, o Supabase avisa por e-mail antes e dá para reativar no painel em *Resume project*, sem perder dados.
- **GitHub** desliga agendamentos de repositório público depois de 60 dias sem commits. O próprio workflow de sync reativa o agendamento a cada execução, então isso não acontece.

## Como os números são calculados
**Reservas (Funil de Vendas Yuca)**: o sync lê o histórico de etapas de cada negócio e guarda a 1ª vez que ele entrou em cada etapa (`stage_first`).
**Reserva** = negócio que está em *Ganho* hoje (no Pipedrive: ganho ou parado na etapa Reserva), na data em que entrou em Ganho pela 1ª vez. Quem passou por Ganho e voltou de etapa ou foi para Perdido não conta como reserva, e essa passagem também não conta como "chegou" em Análise de crédito/Elegível. Negócio apagado no HubSpot some do dash no sync seguinte.

"Chegou em uma etapa" = entrou nela **ou em qualquer etapa seguinte** (quem pulou etapa também conta). Perdido e Stand by ficam de fora.

Controles no topo da aba:
| Controle | Opções |
|---|---|
| **Visão** | *Produção*: conta cada etapa na data em que ela aconteceu (quantas análises de crédito tivemos nesta semana). *Safra*: agrupa os leads pela data da 1ª etapa e mostra até onde aquele grupo chegou até hoje (safras recentes ainda estão maturando). |
| **Recorte** | *Geral*: todos os leads. *Com application*: no HubSpot, negócio com `auto_id_da_application` preenchido, um por negócio, na data de `auto_fluxo_checkout` (ou na 1ª vez que o Id foi preenchido). Fora: erro de renovação (Lead Novo direto para Perdido) e teste do time (contato @yuca.live/@360suites com o nome da própria pessoa, salvo se a unidade está em Ganho). No Pipedrive: checkout ou Id/Link, uma por pessoa por mês (pelo nome). Na visão Geral, *Application* aparece no De/Para para ver Lead → Application. Na visão Com application, o funil começa na criação da application → Análise de crédito → Elegível → Reserva. *Sem application*: o resto. |
| **Agrupar por** | Dia, semana (começa na segunda) ou mês. |
| **De → Para** | Escolhe as duas etapas do gráfico de conversão. Na visão Geral inclui *Application* (Lead → Application). |

**Aba Applications**: applications por dia/semana/mês, Lead → Application (applications ÷ leads criados no período), Application → Reserva, conversão do mês (reservas ÷ applications do mês) e applications abertas hoje (Lead Novo a Elegível).


- **Conversão ao longo do tempo**: % De → Para em cada dia/semana/mês, com a média do período tracejada. Passe o mouse para ver "x de y".
- **Conversão por etapa**: tabela com o volume de cada etapa e a % de uma para a seguinte, por período (mais recente em cima).
- **Na Produção a % pode passar de 100%**: os leads que chegaram numa etapa nesta semana podem ter vindo da etapa anterior em semanas passadas. Para a conversão "de verdade" de um grupo, use a Safra.
- **Tempo entre etapas**: mediana de dias entre uma etapa e a seguinte.

**Histórico do Pipedrive**
Antes da migração (09/11/2026) o funil vivia no Pipedrive. O workflow **Importar Pipedrive** (GitHub → Actions → *Importar Pipedrive* → *Run workflow*) copia os negócios dos funis *Funil de Vendas* e *Fechamento* criados desde a data escolhida (padrão 2025-01-01) para a tabela `pipedrive_deals`. Precisa do secret `PIPEDRIVE_TOKEN` (Pipedrive → Preferências pessoais → API).
| Pipedrive | Dash |
|---|---|
| Novo lead, Form Incompleto | Lead |
| Tentativa de contato | Tentativa |
| Sucesso no contato | Sucesso no contato |
| Negociação, Quarto Bloqueado | Negociação |
| Documentação | Análise de crédito |
| Elegível | Elegível |
| Reserva / ganho | Reserva |
| Stand By | Em espera (fora da progressão) |

- Negócios com a etiqueta **Renovação** (id 770) ficam fora do funil de vendas: são renovações que corriam no mesmo funil e inflavam reservas e applications. Continuam gravados em `pipedrive_deals` (coluna `renovacao`), mas não entram no pacote do site.
- O histórico de etapas (changelog) é lido para quem passou do contato ou tem application; para o resto vale a etapa atual. Rode com `historico = todos` para ler de todos (mais lento).
- No site, **Fonte**: *Só HubSpot* (padrão), *HubSpot + histórico Pipedrive* ou *Só Pipedrive*. O histórico só é baixado quando você escolhe uma opção com Pipedrive.
- O site não lê `pipedrive_deals` direto (são >100 mil linhas): lê o pacote compacto `pipedrive_compact`, montado pela função `rebuild_pipedrive_compact()` no fim da importação. Se mexer em `pipedrive_deals` à mão, rode `select public.rebuild_pipedrive_compact();` no SQL Editor.
- Leads criados no Pipedrive a partir de 09/11/2026 (data da migração) ficam de fora: dali em diante vale só o HubSpot. A data fica em `PIPEDRIVE_CUTOFF` no `web/config.js` (opcional).
- Negócio que foi migrado para o HubSpot (campo *[Pipedrive] ID do negócio*) conta uma vez só, pelo HubSpot.

**Renovação**
- **Taxa de renovação** = (Renovado + Transferido + Estendido) ÷ todos os fechados no período.
- **Vencem em 30/60 dias** = negócios abertos com *Fim do contrato atual* dentro da janela.

## Mudar funis ou campos
- Funis acompanhados: `DEFAULT_PIPELINES` em `sync/sync.mjs` e `PIPELINES` em `web/config.js`.
- Campos puxados: lista `PROPS` em `sync/sync.mjs` (todos ficam salvos também na coluna `raw`).

---

## Aba Visitas (Visitown)

O histórico veio de um export da Visitown. Daí em diante, o workflow **Sync Visitown** (`sync/visitown.mjs`) atualiza os últimos 14 dias logo depois de cada Sync HubSpot. Ele precisa do secret `VISITOWN_API_KEY` (Settings → Secrets and variables → Actions); sem o secret, não faz nada.

- Para testar a chave: Actions → **Sync Visitown → Run workflow**, modo `conferir`. Compara com o banco e não grava.
- A API não informa o custo: visitas novas ficam sem custo até um novo export.

### Importar um export

1. Só na primeira vez: Supabase → **SQL Editor** → cole `supabase/visitas.sql` → **Run**.
2. Gere o CSV: `python3 visitown/preparar_csv.py ~/Downloads/visits_XXXX.xlsx visitas.csv`. Ele tira nome, telefone, e-mail e comentários dos visitantes e as visitas de teste.
3. Supabase → **Table Editor → visitas → Insert → Import data from CSV** → `visitas.csv`.

Para trocar tudo por um export novo (por exemplo, para trazer os custos): exporte da Visitown o período **inteiro** de novo, rode `truncate public.visitas;` no SQL Editor e repita os passos 2 e 3.

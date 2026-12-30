// Sync diário HubSpot -> Supabase.
// Roda no GitHub Actions (Node 20+, sem dependências).
//
// Variáveis de ambiente:
//   HUBSPOT_TOKEN           token do Private App (escopos: crm.objects.deals.read, crm.objects.owners.read
//                           e, para achar applications de teste, crm.objects.contacts.read)
//   SUPABASE_URL            https://xxxx.supabase.co
//   SUPABASE_SERVICE_KEY    service_role key (secreta! só no GitHub Secrets)
//   PIPELINE_IDS            opcional, ids separados por vírgula (padrão abaixo)

const HUBSPOT = 'https://api.hubapi.com';
const { HUBSPOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;

// Funis acompanhados (ids do portal HubSpot da Yuca)
export const DEFAULT_PIPELINES = {
  '959041329': 'reservas',  // Funil de Vendas Yuca
  '964548995': 'renovacao', // Renovação
};

// Funil de conversão do Funil de Vendas Yuca.
// Um negócio "chegou" numa etapa se entrou nela ou em alguma etapa depois dela.
const VENDAS_PIPELINE = '959041329';
const GANHO = '1481814591';
const MILESTONES = {
  credito_at:  ['1481814589', '1481814590', '1481814591'], // Análise de crédito, Elegível, Ganho
  elegivel_at: ['1481814590', '1481814591'],               // Elegível, Ganho
  reserva_at:  ['1481814591'],                             // Ganho
};
const PIPELINE_IDS = (process.env.PIPELINE_IDS || Object.keys(DEFAULT_PIPELINES).join(','))
  .split(',').map((s) => s.trim()).filter(Boolean);

const PROPS = [
  'dealname', 'pipeline', 'dealstage', 'hubspot_owner_id', 'predio', 'amount',
  'valor_de_mensalidade_acordada', 'createdate', 'closedate', 'hs_lastmodifieddate',
  'hs_v2_date_entered_current_stage',
  'data_de_entrada__checkin', 'data_de_saida__checkout', 'status_da_reserva',
  'motivo_de_perda__moradia_flexivel', 'lost_lost_principal',
  'renovacao_fim_contrato', 'renovacao_caminho', 'renovacao_prazo',
  'valor_da_mensalidade_acordada__renovacao', 'renovacao_desconto',
  'auto_id_da_application', 'link_da_application',
  'nivel_calor_opps', 'pipedrive_deal_id', 'auto_fluxo_checkout', 'auto_application_produto_selecionado',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function need(name) {
  if (!process.env[name]) throw new Error(`Falta a variável de ambiente ${name}`);
}

async function hubspot(path, init = {}, attempt = 1) {
  const res = await fetch(HUBSPOT + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${HUBSPOT_TOKEN}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if ((res.status === 429 || res.status >= 500) && attempt <= 5) {
    await sleep(1000 * 2 ** attempt);
    return hubspot(path, init, attempt + 1);
  }
  if (!res.ok) throw new Error(`HubSpot ${res.status} em ${path}: ${await res.text()}`);
  return res.json();
}

async function supabase(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Supabase ${res.status} em ${method} ${path}: ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function upsert(table, rows, conflict) {
  for (let i = 0; i < rows.length; i += 500) {
    await supabase(`${table}?on_conflict=${conflict}`, {
      method: 'POST',
      body: rows.slice(i, i + 500),
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
  }
}

const num = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));
const day = (v) => (v ? String(v).slice(0, 10) : null);
const safeTs = (v) => { if (!v) return null; const t = new Date(isNaN(Number(v)) ? v : Number(v)); return isNaN(t) ? null : t.toISOString(); };
const ts = (v) => (v ? new Date(isNaN(Number(v)) ? v : Number(v)).toISOString() : null);

// "Hoje" no fuso de São Paulo
const todaySP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

async function syncStages() {
  const { results } = await hubspot('/crm/v3/pipelines/deals');
  const rows = [];
  for (const p of results) {
    if (!PIPELINE_IDS.includes(p.id)) continue;
    for (const s of p.stages) {
      const prob = num(s.metadata?.probability);
      const closed = String(s.metadata?.isClosed) === 'true';
      rows.push({
        pipeline_id: p.id,
        pipeline_label: p.label.trim(),
        stage_id: s.id,
        stage_label: s.label.trim(),
        display_order: s.displayOrder,
        probability: prob,
        is_closed: closed,
        is_won: closed && prob === 1,
      });
    }
  }
  await upsert('pipeline_stages', rows, 'pipeline_id,stage_id');
  return rows;
}

async function syncOwners() {
  const rows = [];
  let after;
  do {
    const q = new URLSearchParams({ limit: '100', archived: 'false', ...(after ? { after } : {}) });
    const data = await hubspot(`/crm/v3/owners?${q}`);
    for (const o of data.results) {
      rows.push({
        owner_id: String(o.id),
        name: [o.firstName, o.lastName].filter(Boolean).join(' ') || o.email,
        email: o.email,
      });
    }
    after = data.paging?.next?.after;
  } while (after);
  await upsert('owners', rows, 'owner_id');
  return rows.length;
}

// Busca todos os negócios dos funis. Pagina por hs_object_id para
// fugir do limite de 10.000 resultados da Search API.
async function fetchDeals() {
  const all = [];
  let lastId = '0';
  for (;;) {
    const data = await hubspot('/crm/v3/objects/deals/search', {
      method: 'POST',
      body: JSON.stringify({
        filterGroups: [{
          filters: [
            { propertyName: 'pipeline', operator: 'IN', values: PIPELINE_IDS },
            { propertyName: 'hs_object_id', operator: 'GT', value: lastId },
          ],
        }],
        sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }],
        properties: PROPS,
        limit: 200,
      }),
    });
    all.push(...data.results);
    if (data.results.length < 200) break;
    lastId = data.results.at(-1).id;
    await sleep(250); // Search API: ~5 req/s
  }
  return all;
}

// Histórico de etapa e da application (para o funil de conversão).
// Guarda a 1ª vez que o negócio entrou em CADA etapa (stage_first) e a 1ª vez
// que ganhou Id da application. A batch read aceita 50 por chamada com histórico.
async function fetchMilestones(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const data = await hubspot('/crm/v3/objects/deals/batch/read', {
      method: 'POST',
      body: JSON.stringify({
        inputs: ids.slice(i, i + 50).map((id) => ({ id })),
        properties: ['dealstage'],
        propertiesWithHistory: ['dealstage', 'auto_id_da_application'],
      }),
    });
    for (const d of data.results) {
      const h = d.propertiesWithHistory || {};
      const first = (entries, test) => {
        const ts = (entries || []).filter((e) => test(e.value)).map((e) => new Date(e.timestamp).getTime());
        return ts.length ? Math.min(...ts) : null;
      };
      const stage_first = {};
      for (const e of h.dealstage || []) {
        const t = new Date(e.timestamp).getTime();
        if (!stage_first[e.value] || t < stage_first[e.value]) stage_first[e.value] = t;
      }
      for (const k of Object.keys(stage_first)) stage_first[k] = new Date(stage_first[k]).toISOString();
      const idAt = first(h.auto_id_da_application, (v) => !!v);
      const m = {
        stage_first,
        _id_at: idAt ? new Date(idAt).toISOString() : null,
      };
      for (const [col, stages] of Object.entries(MILESTONES)) {
        const ts = stages.map((st) => stage_first[st]).filter(Boolean).map((x) => new Date(x).getTime());
        m[col] = ts.length ? new Date(Math.min(...ts)).toISOString() : null;
      }
      out.set(d.id, m);
    }
    await sleep(150);
  }
  return out;
}

// rótulos das opções do campo "Nível Calor OPPs" (valor interno -> texto que aparece no HubSpot)
let CALOR_LABELS = {};
async function loadCalorLabels() {
  try {
    const prop = await hubspot('/crm/v3/properties/deals/nivel_calor_opps');
    CALOR_LABELS = Object.fromEntries((prop.options || []).map((o) => [o.value, o.label]));
  } catch (e) {
    console.warn('Não consegui ler as opções de nivel_calor_opps:', e.message);
  }
}

function toRow(d, syncedAt) {
  const p = d.properties;
  return {
    deal_id: d.id,
    pipeline_id: p.pipeline,
    stage_id: p.dealstage,
    deal_name: p.dealname,
    owner_id: p.hubspot_owner_id || null,
    predio: p.predio || null,
    amount: num(p.amount),
    mensalidade: num(p.valor_de_mensalidade_acordada),
    created_at: ts(p.createdate),
    closed_at: ts(p.closedate),
    stage_entered_at: ts(p.hs_v2_date_entered_current_stage),
    updated_at: ts(p.hs_lastmodifieddate),
    checkin_date: day(p.data_de_entrada__checkin),
    checkout_date: day(p.data_de_saida__checkout),
    status_reserva: p.status_da_reserva || null,
    motivo_perda: p.motivo_de_perda__moradia_flexivel || p.lost_lost_principal || null,
    fim_contrato: day(p.renovacao_fim_contrato),
    renovacao_caminho: p.renovacao_caminho || null,
    renovacao_prazo: p.renovacao_prazo || null,
    renovacao_mensalidade: num(p.valor_da_mensalidade_acordada__renovacao),
    renovacao_desconto: num(p.renovacao_desconto),
    // calculado em marcarApplications (precisa do histórico e dos contatos)
    has_application: false,
    _checkout: safeTs(p.auto_fluxo_checkout),
    pipedrive_id: p.pipedrive_deal_id ? String(p.pipedrive_deal_id) : null,
    calor: p.nivel_calor_opps ? CALOR_LABELS[p.nivel_calor_opps] || p.nivel_calor_opps : null,
    stage_first: null,
    application_at: null,
    credito_at: null,
    elegivel_at: null,
    reserva_at: null,
    raw: p,
    synced_at: syncedAt,
  };
}

// ---- Applications (regras do time para o Funil de Vendas Yuca)
// Application = negócio com auto_id_da_application preenchido; cada negócio conta uma vez.
// Data = auto_fluxo_checkout; se vazio, a 1ª vez que o Id foi preenchido.
// Não contam:
//  - erro de renovação: o negócio foi de Lead Novo direto para Perdido;
//  - teste do time: contato @yuca.live/@360suites e o negócio ainda com o nome da própria pessoa,
//    a não ser que a unidade daquela application esteja num negócio em Ganho.
const LEAD_NOVO = '1481814585';
const PERDIDO = '1481115753';
const TIME = /@yuca\.live$|@360suites\./i;
const palavras = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const unidade = (v) => palavras(v).join(' ');

// O nome do negócio é o da pessoa dona do e-mail? ("Camila" ou "Camila Menezes" = camila.menezes@)
export function nomeBateComEmail(nome, email) {
  const n = palavras(nome), e = palavras(String(email).split('@')[0]);
  if (!n.length || !e.length) return false;
  return n.every((x) => e.includes(x)) || e.every((x) => n.includes(x));
}

export function classificarApplication(d, emails, unidadesGanhas) {
  if (!d.raw.auto_id_da_application) return { at: null, fora: null };
  const etapas = Object.keys(d.stage_first || {});
  if (d.stage_id === PERDIDO && etapas.every((e) => e === LEAD_NOVO || e === PERDIDO)) return { at: null, fora: 'renovacao' };
  const doTime = emails.some((e) => TIME.test(e) && nomeBateComEmail(d.deal_name, e));
  if (doTime && d.stage_id !== GANHO && !unidadesGanhas.has(unidade(d.raw.auto_application_produto_selecionado))) return { at: null, fora: 'teste' };
  return { at: d._checkout || d._id_at || d.created_at, fora: null };
}

// E-mails dos contatos de cada negócio (só para achar os testes do time; não são gravados).
// Precisa do escopo crm.objects.contacts.read no token. Sem ele, usa os e-mails dos responsáveis.
async function fetchEmails(ids) {
  const contatos = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const r = await hubspot('/crm/v4/associations/deals/contacts/batch/read', {
      method: 'POST', body: JSON.stringify({ inputs: ids.slice(i, i + 100).map((id) => ({ id })) }),
    });
    for (const x of r.results || []) contatos.set(String(x.from.id), x.to.map((t) => String(t.toObjectId)));
    await sleep(150);
  }
  const todos = [...new Set([...contatos.values()].flat())];
  const email = new Map();
  for (let i = 0; i < todos.length; i += 100) {
    const r = await hubspot('/crm/v3/objects/contacts/batch/read', {
      method: 'POST', body: JSON.stringify({ inputs: todos.slice(i, i + 100).map((id) => ({ id })), properties: ['email'] }),
    });
    for (const c of r.results || []) if (c.properties.email) email.set(String(c.id), c.properties.email);
    await sleep(150);
  }
  return new Map([...contatos].map(([id, cs]) => [id, cs.map((c) => email.get(c)).filter(Boolean)]));
}

async function marcarApplications(vendas) {
  const comId = vendas.filter((d) => d.raw.auto_id_da_application);
  let emails, reserva = [], aviso = '';
  try {
    emails = await fetchEmails(comId.map((d) => d.deal_id));
  } catch (e) {
    console.warn('Não consegui ler os contatos, os testes serão achados pelos responsáveis:', e.message.slice(0, 200));
    emails = new Map();
    reserva = (await supabase('owners?select=email')).map((o) => o.email)
      .filter((e) => e && palavras(e.split('@')[0]).length > 1); // sem o contato, só nome e sobrenome iguais
    aviso = ' (sem acesso aos contatos)';
  }
  const ganhas = new Set(vendas.filter((d) => d.stage_id === GANHO).map((d) => unidade(d.raw.auto_application_produto_selecionado)).filter(Boolean));
  const fora = { teste: 0, renovacao: 0 };
  for (const d of vendas) {
    const c = classificarApplication(d, emails.get(d.deal_id) || (palavras(d.deal_name).length > 1 ? reserva : []), ganhas);
    if (c.fora) fora[c.fora] += 1;
    d.application_at = c.at;
    d.has_application = !!c.at;
  }
  return `applications fora da conta: ${fora.teste} de teste${aviso}, ${fora.renovacao} de erro de renovação`;
}

async function main() {
  ['HUBSPOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'].forEach(need);
  const [run] = await supabase('sync_runs', { method: 'POST', body: {}, prefer: 'return=representation' });
  const syncedAt = new Date().toISOString();
  try {
    await syncStages();
    const owners = await syncOwners();
    await loadCalorLabels();
    const deals = (await fetchDeals()).map((d) => toRow(d, syncedAt));
    if (deals.length === 0) throw new Error('HubSpot devolveu 0 negócios — abortando para não apagar o banco');
    const vendas = deals.filter((d) => d.pipeline_id === VENDAS_PIPELINE);
    const milestones = await fetchMilestones(vendas.map((d) => d.deal_id));
    for (const d of vendas) Object.assign(d, milestones.get(d.deal_id) || {});
    const resumoApps = await marcarApplications(vendas);
    for (const d of vendas) {
      // Reserva só conta se o negócio está em Ganho hoje. Quem passou por Ganho e voltou
      // de etapa (erro) ou foi para Perdido deixa de contar como reserva — e a passagem por
      // Ganho também não conta como "chegou" em Análise de crédito/Elegível.
      if (d.stage_id !== GANHO && d.stage_first?.[GANHO]) {
        delete d.stage_first[GANHO];
        const minOf = (ids) => ids.map((id) => d.stage_first[id]).filter(Boolean).sort()[0] || null;
        d.credito_at = minOf(MILESTONES.credito_at);
        d.elegivel_at = minOf(MILESTONES.elegivel_at);
        d.reserva_at = null;
      }
    }
    for (const d of deals) { delete d._checkout; delete d._id_at; }
    await upsert('deals', deals, 'deal_id');

    // Remove negócios apagados no HubSpot ou que saíram dos funis
    await supabase(`deals?synced_at=lt.${encodeURIComponent(syncedAt)}`, { method: 'DELETE', prefer: 'return=minimal' });

    // Foto do dia por etapa
    const snap = new Map();
    for (const d of deals) {
      const k = `${d.pipeline_id}|${d.stage_id}`;
      const cur = snap.get(k) || { deal_count: 0, amount_sum: 0 };
      cur.deal_count += 1;
      cur.amount_sum += d.mensalidade ?? d.amount ?? 0;
      snap.set(k, cur);
    }
    const date = todaySP();
    await upsert('stage_snapshots', [...snap].map(([k, v]) => {
      const [pipeline_id, stage_id] = k.split('|');
      return { snapshot_date: date, pipeline_id, stage_id, ...v };
    }), 'snapshot_date,pipeline_id,stage_id');

    await supabase(`sync_runs?id=eq.${run.id}`, {
      method: 'PATCH',
      body: { status: 'ok', finished_at: new Date().toISOString(), deals_synced: deals.length, message: `${owners} owners · ${resumoApps}` },
      prefer: 'return=minimal',
    });
    console.log(`OK: ${deals.length} negócios, ${owners} owners, foto de ${date}, ${resumoApps}`);
  } catch (err) {
    await supabase(`sync_runs?id=eq.${run.id}`, {
      method: 'PATCH',
      body: { status: 'error', finished_at: new Date().toISOString(), message: String(err.message).slice(0, 2000) },
      prefer: 'return=minimal',
    }).catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Carga histórica Pipedrive -> Supabase (tabela pipedrive_deals).
// Roda sob demanda no GitHub Actions (workflow "Importar Pipedrive"). Node 20+, sem dependências.
//
// Traduz as etapas do Pipedrive para as etapas do Funil de Vendas Yuca (HubSpot),
// assim o site calcula Safra/Produção do mesmo jeito para as duas fontes.
//
// Variáveis de ambiente:
//   PIPEDRIVE_TOKEN         token de API do Pipedrive (secreto! só no GitHub Secrets)
//   SUPABASE_URL            https://xxxx.supabase.co
//   SUPABASE_SERVICE_KEY    service_role key
//   PD_DESDE                opcional, data inicial (padrão 2025-01-01)
//   PD_HISTORICO            opcional: "funil" (padrão: histórico de etapas só de quem passou do contato) ou "todos"

const PD = 'https://api.pipedrive.com';
const { PIPEDRIVE_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
const DESDE = process.env.PD_DESDE || '2025-01-01';
const HISTORICO = process.env.PD_HISTORICO || 'funil';

// Funis do Pipedrive que viraram o Funil de Vendas Yuca
const PD_PIPELINES = { 1: 'Funil de Vendas', 11: 'Fechamento' };
const HS_PIPELINE = '959041329';

// Etapa do Pipedrive -> etapa do HubSpot
const H = {
  lead: '1481814585', tentativa: '1500481118', sucesso: '1481814587', negociacao: '1481814588',
  credito: '1481814589', elegivel: '1481814590', ganho: '1481814591', perdido: '1481115753', espera: '1489630382',
};
const STAGE_MAP = {
  3: H.lead,        // Novo lead
  11: H.lead,       // Form Incompleto
  49: H.tentativa,  // Tentativa de contato
  9: H.sucesso,     // Sucesso no contato
  5: H.negociacao,  // Negociação
  69: H.negociacao, // Fechamento: Negociação
  70: H.negociacao, // Fechamento: Quarto Bloqueado
  6: H.credito,     // Documentação
  8: H.elegivel,    // Elegível
  71: H.elegivel,   // Fechamento: Elegível > Elaborar Contrato
  10: H.ganho,      // Reserva
  72: H.ganho,      // Fechamento: Reserva
  4: H.espera,      // Stand By
};
const ORDER = [H.lead, H.tentativa, H.sucesso, H.negociacao, H.credito, H.elegivel, H.ganho];

// Campos personalizados (chaves do Pipedrive)
const F = {
  app_id: '624f32e4e339d1242a9829cdaa32ec225884a7b9',   // [Auto] Id da Application
  app_link: 'aeebf4cb7d9cdd460dd33c71067c5590a8a04f17', // Link da Application
  checkout: '543d88d677a53b152904d7ddb0eaf5f024cad375', // [Auto] Fluxo Checkout (data/hora do checkout)
  calor: '7b2850f16fdf7cefe8468b5853108c5cb58c739a',    // Nível Calor OPPs
};
// Etiqueta "Renovação": renovações corriam no mesmo Funil de Vendas e não são venda nova
const LABEL_RENOVACAO = 770;

const need = (k) => { if (!process.env[k]) throw new Error(`Falta a variável ${k}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (v) => (v ? new Date(String(v).includes('T') ? v : String(v).replace(' ', 'T') + 'Z').toISOString() : null);

async function pd(path, attempt = 1) {
  const res = await fetch(PD + path, { headers: { 'x-api-token': PIPEDRIVE_TOKEN, Accept: 'application/json' } });
  if ((res.status === 429 || res.status >= 500) && attempt <= 8) {
    const wait = Number(res.headers.get('retry-after')) * 1000 || Math.min(60000, 2000 * 2 ** attempt);
    await sleep(wait);
    return pd(path, attempt + 1);
  }
  if (!res.ok) throw new Error(`Pipedrive ${res.status} em ${path}: ${(await res.text()).slice(0, 300)}`);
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

// Responsáveis: usa o mesmo owner do HubSpot quando o e-mail bate
async function ownerMap() {
  const hs = await supabase('owners?select=owner_id,email');
  const byEmail = new Map(hs.filter((o) => o.email).map((o) => [o.email.toLowerCase(), o.owner_id]));
  const { data } = await pd('/api/v1/users');
  const map = new Map();
  const extra = [];
  for (const u of data || []) {
    const hsId = u.email && byEmail.get(u.email.toLowerCase());
    if (hsId) map.set(u.id, hsId);
    else { map.set(u.id, `pd-${u.id}`); extra.push({ owner_id: `pd-${u.id}`, name: u.name, email: u.email }); }
  }
  if (extra.length) await upsert('owners', extra, 'owner_id');
  return map;
}

// Rótulos das opções do campo de calor
async function calorLabels() {
  const out = new Map();
  let start = 0;
  for (;;) {
    const r = await pd(`/api/v1/dealFields?start=${start}&limit=500`);
    for (const f of r.data || []) if (f.key === F.calor) for (const o of f.options || []) out.set(String(o.id), o.label);
    if (!r.additional_data?.pagination?.more_items_in_collection) break;
    start = r.additional_data.pagination.next_start;
  }
  return out;
}

// Todos os negócios de um funil criados desde DESDE (inclui arquivados)
async function listDeals(pipelineId, archived) {
  const out = [];
  let cursor;
  const base = archived ? '/api/v2/deals/archived' : '/api/v2/deals';
  for (;;) {
    const q = new URLSearchParams({ pipeline_id: String(pipelineId), sort_by: 'add_time', sort_direction: 'desc', limit: '500', ...(cursor ? { cursor } : {}) });
    let r;
    try { r = await pd(`${base}?${q}`); } catch (e) {
      if (archived) { console.warn(`Não consegui ler arquivados (${e.message.slice(0, 120)}), seguindo sem eles`); return out; }
      throw e;
    }
    let old = false;
    for (const d of r.data || []) {
      if (d.add_time < DESDE) { old = true; break; }
      out.push(d);
    }
    cursor = r.additional_data?.next_cursor;
    if (old || !cursor) break;
  }
  return out;
}

// Histórico de mudanças do negócio (etapas, funil, status e application)
async function changelog(id) {
  const out = [];
  let cursor;
  do {
    const q = new URLSearchParams({ limit: '500', ...(cursor ? { cursor } : {}) });
    const r = await pd(`/api/v1/deals/${id}/changelog?${q}`);
    // Guarda só o que importa (etapa, status, application): o changelog inteiro estoura a memória
    for (const c of r.data || []) {
      if (c.field_key === 'stage_id' || c.field_key === 'status' || c.field_key === F.app_id || c.field_key === F.app_link) {
        out.push({ field_key: c.field_key, new_value: c.new_value, time: c.time || c.log_time });
      }
    }
    cursor = r.additional_data?.next_cursor;
  } while (cursor);
  return out;
}

async function pool(items, n, fn) {
  let i = 0, done = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const it = items[i++];
      await fn(it);
      if (++done % 200 === 0) console.log(`  histórico: ${done}/${items.length}`);
    }
  }));
}

const cf = (d, k) => {
  const v = d.custom_fields?.[k];
  if (v && typeof v === 'object') return v.label ?? v.value ?? v.id ?? null;
  return v ?? null;
};

function toRow(d, owners, calor, syncedAt) {
  const appVal = cf(d, F.app_id) || cf(d, F.app_link);
  // No Pipedrive, application = passou pelo fluxo de checkout (ou tem Id/Link da application)
  const ck = cf(d, F.checkout);
  const ckDate = ck ? new Date(ck) : null;
  const checkoutAt = ckDate && !isNaN(ckDate) ? ckDate.toISOString() : null;
  const calorRaw = cf(d, F.calor);
  const stage = d.status === 'won' ? H.ganho : d.status === 'lost' ? H.perdido : STAGE_MAP[d.stage_id] || H.lead;
  return {
    deal_id: `pd-${d.id}`,
    pipedrive_id: String(d.id),
    pipeline_id: HS_PIPELINE,
    pd_pipeline: PD_PIPELINES[d.pipeline_id] || String(d.pipeline_id),
    stage_id: stage,
    deal_name: d.title,
    owner_id: owners.get(d.owner_id) || (d.owner_id ? `pd-${d.owner_id}` : null),
    mensalidade: d.value || null,
    created_at: iso(d.add_time),
    closed_at: iso(d.won_time || d.lost_time || d.close_time),
    stage_entered_at: iso(d.stage_change_time || d.add_time),
    motivo_perda: d.lost_reason || null,
    has_application: !!(appVal || ck),
    application_at: checkoutAt,
    _appField: !!appVal,
    calor: calorRaw == null ? null : calor.get(String(calorRaw)) || String(calorRaw),
    renovacao: (d.label_ids || []).map(Number).includes(LABEL_RENOVACAO),
    stage_first: null,
    synced_at: syncedAt,
    _pd: d,
  };
}

// 1ª entrada em cada etapa (já traduzida para HubSpot)
function stageFirst(row, log) {
  const d = row._pd;
  const first = {};
  const mark = (stage, t) => { if (stage && t && (!first[stage] || t < first[stage])) first[stage] = t; };
  mark(H.lead, iso(d.add_time));
  if (log) {
    for (const c of log) {
      const t = iso(c.time || c.log_time);
      if (c.field_key === 'stage_id') mark(STAGE_MAP[Number(c.new_value)], t);
      if (c.field_key === 'status' && c.new_value === 'won') mark(H.ganho, t);
      if ((c.field_key === F.app_id || c.field_key === F.app_link) && c.new_value && (!row.application_at || t < row.application_at)) row.application_at = t;
    }
  } else {
    // sem histórico: usa a etapa atual com a data da última mudança de etapa
    mark(STAGE_MAP[d.stage_id], iso(d.stage_change_time || d.add_time));
  }
  if (d.status === 'won') mark(H.ganho, iso(d.won_time));
  // Reserva só conta se continua ganho (ou parado na etapa Reserva) hoje
  if (row.stage_id !== H.ganho) delete first[H.ganho];
  return first;
}

async function main() {
  ['PIPEDRIVE_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'].forEach(need);
  const syncedAt = new Date().toISOString();
  const [owners, calor] = await Promise.all([ownerMap(), calorLabels()]);

  const byId = new Map();
  for (const pid of Object.keys(PD_PIPELINES)) {
    for (const archived of [false, true]) {
      const list = await listDeals(pid, archived);
      console.log(`Funil ${PD_PIPELINES[pid]}${archived ? ' (arquivados)' : ''}: ${list.length} negócios desde ${DESDE}`);
      for (const d of list) byId.set(d.id, d);
    }
  }
  const rows = [...byId.values()].map((d) => toRow(d, owners, calor, syncedAt));
  if (!rows.length) throw new Error('Pipedrive devolveu 0 negócios — confira o token e os funis');

  // Histórico de etapas: de quem passou do contato (ou tem application), ou de todos
  const deep = new Set([H.negociacao, H.credito, H.elegivel, H.ganho]);
  const precisa = rows.filter((r) => HISTORICO === 'todos' || r._pd.pipeline_id !== 1 || r._appField ||
    r._pd.status === 'won' || deep.has(STAGE_MAP[r._pd.stage_id]));
  console.log(`Lendo histórico de etapas de ${precisa.length} negócios…`);
  const logs = new Map();
  await pool(precisa, 4, async (r) => logs.set(r.deal_id, await changelog(r._pd.id)));

  for (const r of rows) {
    const sf = stageFirst(r, logs.get(r.deal_id));
    r.stage_first = sf;
    const reach = (i) => ORDER.slice(i).map((s) => sf[s]).filter(Boolean).sort()[0] || null;
    r.credito_at = reach(4);
    r.elegivel_at = reach(5);
    r.reserva_at = reach(6);
    r.has_application = r.has_application || !!r.application_at;
    delete r._pd;
    delete r._appField;
  }

  await upsert('pipedrive_deals', rows, 'deal_id');
  const n = await supabase('rpc/rebuild_pipedrive_compact', { method: 'POST', body: {} });
  console.log(`Pacote compacto para o site: ${n} negócios`);
  console.log(`Renovações (fora do funil de vendas): ${rows.filter((r) => r.renovacao).length}`);
  console.log(`OK: ${rows.length} negócios do Pipedrive gravados (${precisa.length} com histórico de etapas)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

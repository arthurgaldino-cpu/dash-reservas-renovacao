import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CFG = window.DASH_CONFIG;
const DEMO = new URLSearchParams(location.search).has('demo') || CFG.SUPABASE_URL.includes('SEU-PROJETO');
const $ = (id) => document.getElementById(id);
const DAY = 86400000;

let db;
// Senha única do time: o site guarda e envia só o SHA-256 dela (cabeçalho x-dash-key);
// o banco libera a leitura quando bate com o hash salvo em team_key.
const KEY_STORE = 'dash-team-key';
const sha256hex = async (txt) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(txt)))]
  .map((b) => b.toString(16).padStart(2, '0')).join('');
function connect(key) {
  db = createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, key ? { global: { headers: { 'x-dash-key': key } } } : undefined);
}
let data; // { stages, owners, deals, snapshots, lastRun }
let tab = 'reservas';
const charts = {};

// ---------------------------------------------------------------- helpers
const css = (name) => getComputedStyle(document.querySelector('.viz-root')).getPropertyValue(name).trim();
const fmtInt = (n) => (n ?? 0).toLocaleString('pt-BR');
const fmtBRL = (n) => (n == null ? '—' : n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 }));
const fmtPct = (n) => (n == null || !isFinite(n) ? '—' : `${(n * 100).toLocaleString('pt-BR', { maximumFractionDigits: n !== 0 && Math.abs(n) < 0.1 ? 1 : 0 })}%`);
const fmtDate = (d) => (d ? new Date(d.length === 10 ? d + 'T12:00:00' : d).toLocaleDateString('pt-BR') : '—');
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dealLink = (d) => (d._src === 'pipedrive'
  ? `https://${CFG.PIPEDRIVE_DOMAIN || 'yucamarketing'}.pipedrive.com/deal/${d.pipedrive_id}`
  : `https://app.hubspot.com/contacts/${CFG.HUBSPOT_PORTAL_ID}/record/0-3/${d.deal_id}`);

function showError(msg) {
  const el = $('error');
  el.textContent = msg;
  el.hidden = false;
  setTimeout(() => (el.hidden = true), 8000);
}

const parseDay = (v) => { if (!v) return null; const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d); };
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function periodRange() {
  const v = $('f-period').value;
  const end = new Date();
  let start;
  if (v === 'custom') {
    const from = parseDay($('f-from').value), to = parseDay($('f-to').value);
    if (from && to) {
      const [a, b] = from <= to ? [from, to] : [to, from];
      const e = new Date(b); e.setDate(e.getDate() + 1); // inclui o dia final inteiro
      const len = e - a;
      return { start: a, end: e, prevStart: new Date(a - len), prevEnd: a };
    }
  }
  if (v === 'lastm') {
    const s = new Date(end.getFullYear(), end.getMonth() - 1, 1), e = new Date(end.getFullYear(), end.getMonth(), 1);
    return { start: s, end: e, prevStart: new Date(end.getFullYear(), end.getMonth() - 2, 1), prevEnd: s };
  }
  if (v === 'since2025') start = new Date(2025, 0, 1);
  else if (v === 'mtd') start = new Date(end.getFullYear(), end.getMonth(), 1);
  else if (v === 'ytd') start = new Date(end.getFullYear(), 0, 1);
  else start = new Date(startOfDay(end).getTime() - (Number(v) - 1) * DAY);
  const len = end - start;
  return { start, end, prevStart: new Date(start - len), prevEnd: start };
}
const inRange = (iso, a, b) => { if (!iso) return false; const t = new Date(iso); return t >= a && t < b; };

// ---------------------------------------------------------------- data
async function fetchAll(table, columns, build = (q) => q) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data: rows, error } = await build(db.from(table).select(columns)).range(from, from + 999);
    if (error) throw error;
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

async function loadData() {
  if (DEMO) return demoData();
  const since = new Date(Date.now() - 180 * DAY).toISOString().slice(0, 10);
  const cols = 'deal_id,pipeline_id,stage_id,deal_name,owner_id,predio,amount,mensalidade,created_at,closed_at,stage_entered_at,checkin_date,checkout_date,status_reserva,motivo_perda,fim_contrato,renovacao_caminho,renovacao_prazo,renovacao_mensalidade,renovacao_desconto,has_application,application_at,credito_at,elegivel_at,reserva_at,stage_first,calor,pipedrive_id';
  const [stages, owners, deals, snapshots, runs] = await Promise.all([
    fetchAll('pipeline_stages', '*'),
    fetchAll('owners', '*'),
    fetchAll('deals', cols),
    fetchAll('stage_snapshots', '*', (q) => q.gte('snapshot_date', since)),
    db.from('sync_runs').select('*').order('started_at', { ascending: false }).limit(1).then((r) => r.data || []),
  ]);
  if (!stages.length) { const e = new Error('sem acesso'); e.noAccess = true; throw e; }
  return { stages, owners, deals, snapshots, lastRun: runs[0] };
}

// Histórico do Pipedrive: só é baixado quando a Fonte inclui Pipedrive
const VENDAS_PIPELINE_ID = (CFG.PIPELINES.reservas || [])[0] || '959041329';
let pdState = 'idle'; // idle | loading | ok
// (colunas completas ficam em pipedrive_deals; o site usa o pacote compacto)
const PD_COLS = 'deal_id,pipedrive_id,pipeline_id,pd_pipeline,stage_id,deal_name,owner_id,predio,amount,mensalidade,created_at,closed_at,stage_entered_at,motivo_perda,has_application,application_at,credito_at,elegivel_at,reserva_at,stage_first,calor';
async function loadPipedrive() {
  if (pdState !== 'idle') return;
  pdState = 'loading';
  $('pd-status').hidden = false;
  $('pd-status').textContent = 'Carregando histórico do Pipedrive…';
  try {
    let rows;
    if (DEMO) rows = demoPipedrive();
    else {
      // 1 requisição: pacote compacto montado no banco (rebuild_pipedrive_compact)
      const { data: pack, error } = await db.from('pipedrive_compact').select('rows,payload').eq('id', 1).maybeSingle();
      if (error) throw error;
      rows = (pack?.payload || []).map(fromCompact);
    }
    // Negócio que já existe no HubSpot (migrado) vale o do HubSpot
    const migrated = new Set(data.deals.map((d) => d.pipedrive_id).filter(Boolean));
    // Depois da migração para o HubSpot (09/11/2026) vale só o HubSpot: leads criados no Pipedrive
    // a partir dessa data ficam de fora para não contar em dobro
    const [cy, cm, cd] = (CFG.PIPEDRIVE_CUTOFF || '2026-11-09').split('-').map(Number);
    const cutoff = new Date(cy, cm - 1, cd).getTime();
    const created = (r) => (r._r ? r._r.s0 : new Date(r.created_at).getTime());
    const beforeCut = rows.filter((r) => created(r) < cutoff);
    const fresh = beforeCut.filter((r) => !migrated.has(String(r.pipedrive_id)));
    const noHubspot = new Map(data.deals.filter((d) => d.pipedrive_id && !d.application_at).map((d) => [d.pipedrive_id, d]));
    for (const r of rows) {
      const d = noHubspot.get(String(r.pipedrive_id));
      const app = r._r ? r._r.app : ms(r.application_at);
      if (d && r.has_application && app != null && app < cutoff) d._appAntiga = app;
    }
    fresh.forEach((r) => (r._src = 'pipedrive'));
    data.deals.push(...fresh);
    indexData();
    pdState = 'ok';
    $('pd-status').textContent = rows.length
      ? `Pipedrive: ${fmtInt(fresh.length)} negócios criados até ${new Date(cutoff - 1).toLocaleDateString('pt-BR')} (${fmtInt(beforeCut.length - fresh.length)} já estavam no HubSpot e contam só uma vez). A partir de ${new Date(cutoff).toLocaleDateString('pt-BR')} vale só o HubSpot.`
      : 'O histórico do Pipedrive ainda não foi importado (GitHub → Actions → Importar Pipedrive).';
    fillFilters(true);
  } catch (e) {
    pdState = 'idle';
    $('pd-status').textContent = 'Não consegui carregar o Pipedrive: ' + (e.message || e);
  }
}

// [pipedrive_id, owner, calor, has_app, nome (só com application ou reserva), mensalidade, lead…reserva (7), application] — minutos desde 1970
function fromCompact(x) {
  const t = (v) => (v == null ? null : v * 60000);
  const r = { app: t(x[13]) };
  for (let i = 0; i < 7; i++) r['s' + i] = t(x[6 + i]);
  const isoOf = (v) => (v == null ? null : new Date(v).toISOString());
  return {
    deal_id: `pd-${x[0]}`, pipedrive_id: String(x[0]), pipeline_id: VENDAS_PIPELINE_ID,
    stage_id: r.s6 ? '1481814591' : '1481115753', deal_name: x[4] || `Pipedrive ${x[0]}`,
    owner_id: x[1], calor: x[2], has_application: !!x[3], mensalidade: x[5],
    created_at: isoOf(r.s0), application_at: isoOf(r.app), credito_at: isoOf(r.s4), elegivel_at: isoOf(r.s5), reserva_at: isoOf(r.s6),
    _r: r,
  };
}

function indexData() {
  data.stageMap = new Map(data.stages.map((s) => [`${s.pipeline_id}|${s.stage_id}`, s]));
  data.ownerMap = new Map(data.owners.map((o) => [o.owner_id, o.name]));
  for (const d of data.deals) {
    d._src = d._src || 'hubspot';
    const s = data.stageMap.get(`${d.pipeline_id}|${d.stage_id}`) || {};
    d._stage = s.stage_label || d.stage_id;
    d._order = s.display_order ?? 99;
    d._won = !!s.is_won;
    d._closed = !!s.is_closed;
    d._lost = d._closed && !d._won;
    if (pipelinesOf('reservas').includes(d.pipeline_id) && !(d._r && d._src === 'pipedrive')) d._r = reachOf(d);
  }
  dedupeApplications();
}

// Quem é a pessoa do negócio, pelo nome: sem acento, sem maiúsculas e sem o que vem depois de " - "
// ("Maria Souza -- HIS" = "maria souza"). Nome de uma palavra só ("Ana") não identifica ninguém.
function personKey(name) {
  const n = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .split(/\s+-+/)[0].replace(/[^a-z0-9 ]/g, ' ').trim().replace(/\s+/g, ' ');
  return n.includes(' ') && !/^pipedrive \d+$/.test(n) ? n : null;
}

// Só no Pipedrive (no HubSpot o sync já aplica as regras do time, um por negócio).
// Uma application por pessoa por mês: a mesma pessoa pode abrir vários negócios (um por tentativa).
// Fica o negócio que foi mais longe, com a data da 1ª application dela no mês. Reservas nunca são
// descartadas. Nomes com "teste" não contam. Os repetidos continuam na visão Geral, como leads.
function dedupeApplications() {
  const groups = new Map();
  for (const d of data.deals) {
    if (!d._r || !d.has_application || d._src !== 'pipedrive') continue;
    if (d._app0 === undefined) d._app0 = d._r.app;
    d._r.app = d._app0;
    d._appRepetida = /\bteste\b/i.test(d.deal_name || '') && d._r.s6 == null;
    if (d._appRepetida || d._app0 == null) continue;
    const p = personKey(d.deal_name);
    if (!p) continue;
    const k = `${p}|${bucketKey(d._app0, 'mes')}`;
    if (groups.has(k)) groups.get(k).push(d); else groups.set(k, [d]);
  }
  const depth = (d) => (d._r.s6 != null ? 3 : d._r.s5 != null ? 2 : d._r.s4 != null ? 1 : 0);
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => depth(b) - depth(a) || a._app0 - b._app0);
    const first = Math.min(...g.map((d) => d._app0));
    g.forEach((d, i) => { d._appRepetida = i > 0 && d._r.s6 == null; });
    g[0]._r.app = first;
  }
  for (const d of data.deals) if (d._appRepetida) d._r.app = null;
}

// Negócio migrado conta pelo HubSpot, mas a application antiga (antes da migração) só existe no
// Pipedrive: ela vale quando a Fonte inclui o Pipedrive.
function comApplication(d) {
  if (d._appAntiga) d._r.app = $('f-fonte').value === 'all' ? d._appAntiga : null;
  return d._r?.app != null;
}

// ---------------------------------------------------------------- filters
function pipelinesOf(kind) { return CFG.PIPELINES[kind]; }
function pipelineLabel(id) { return data.stages.find((s) => s.pipeline_id === id)?.pipeline_label || id; }

function fillFilters(keep = false) {
  const prev = keep ? ['f-predio', 'f-owner', 'f-calor'].map((id) => [id, $(id).value]) : [];
  const predios = [...new Set(data.deals.map((d) => d.predio).filter(Boolean))].sort();
  $('f-predio').innerHTML = `<option value="">Todos</option>` + predios.map((p) => `<option>${esc(p)}</option>`).join('');

  const ownerIds = [...new Set(data.deals.map((d) => d.owner_id).filter(Boolean))];
  const owners = ownerIds.map((id) => [id, data.ownerMap.get(id) || id]).sort((a, b) => a[1].localeCompare(b[1]));
  $('f-owner').innerHTML = `<option value="">Todos</option>` + owners.map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('');

  const calores = [...new Set(data.deals.map((d) => d.calor).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  $('f-calor').innerHTML = `<option value="">Todos</option><option value="!1">Tirar calor 1</option><option value="!">Sem calor preenchido</option>` +
    calores.map((c) => `<option value="=${esc(c)}">Só ${esc(c)}</option>`).join('');
  for (const [id, v] of prev) if ([...$(id).options].some((o) => o.value === v)) $(id).value = v;
}

// "Calor 1" = opção que começa com 1 (ex.: "1. Não está respondendo")
const isCalor1 = (d) => /^\s*1\b/.test(d.calor || '');
function calorOk(d, f) {
  if (!f) return true;
  if (f === '!1') return !isCalor1(d);
  if (f === '!') return !d.calor;
  return d.calor === f.slice(1);
}

function filtered(kind) {
  const pipes = pipelinesOf(kind);
  const predio = $('f-predio').value;
  const owner = $('f-owner').value;
  const calor = $('f-calor').value;
  const fonte = $('f-fonte').value;
  return data.deals.filter((d) =>
    (kind !== 'reservas' || fonte === 'all' || (fonte === 'pd' ? d._src === 'pipedrive' : d._src === 'hubspot')) &&
    pipes.includes(d.pipeline_id) && (!predio || d.predio === predio) && (!owner || d.owner_id === owner) && calorOk(d, calor));
}

// ---------------------------------------------------------------- charts
function baseOptions(extra = {}) {
  const text = css('--text-secondary');
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false, labels: { color: text, boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 2 } },
      tooltip: { backgroundColor: css('--surface-1'), titleColor: css('--text-primary'), bodyColor: css('--text-primary'), borderColor: css('--axis'), borderWidth: 1, padding: 10 },
    },
    scales: {
      x: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: text } },
      y: { beginAtZero: true, grid: { color: css('--grid') }, border: { display: false }, ticks: { color: text, precision: 0 } },
    },
    ...extra,
  };
}

function draw(id, config) {
  charts[id]?.destroy();
  charts[id] = new Chart($(id), config);
}

const bar = (color) => ({ backgroundColor: color, borderRadius: 4, borderSkipped: 'start', maxBarThickness: 28, borderColor: css('--surface-1'), borderWidth: 0 });

function hbar(id, labels, values, label) {
  draw(id, {
    type: 'bar',
    data: { labels, datasets: [{ label, data: values, ...bar(css('--series-1')) }] },
    options: baseOptions({
      indexAxis: 'y',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      scales: {
        x: { beginAtZero: true, grid: { color: css('--grid') }, border: { display: false }, ticks: { color: css('--text-secondary'), precision: 0 } },
        y: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: css('--text-primary'), autoSkip: false } },
      },
    }),
  });
}

function openByStage(deals) {
  const m = new Map();
  for (const d of deals.filter((x) => !x._closed)) {
    const k = d._stage;
    const cur = m.get(k) || { n: 0, order: d._order };
    cur.n += 1;
    m.set(k, cur);
  }
  return [...m].sort((a, b) => a[1].order - b[1].order);
}

// ---------------------------------------------------------------- KPIs & tables
function kpi(label, value, delta) {
  let d = '';
  if (delta) {
    const cls = delta.diff > 0 ? 'up' : delta.diff < 0 ? 'down' : '';
    const arrow = delta.diff > 0 ? '▲' : delta.diff < 0 ? '▼' : '■';
    d = `<div class="delta ${cls}">${arrow} ${esc(delta.text)}</div>`;
  }
  return `<div class="kpi"><div class="label">${esc(label)}</div><div class="value">${value}</div>${d}</div>`;
}

function table(id, cols, rows, empty = 'Nada por aqui.') {
  const el = $(id);
  if (!rows.length) { el.innerHTML = `<tr><td class="empty">${esc(empty)}</td></tr>`; return; }
  el.innerHTML = `<thead><tr>${cols.map((c) => `<th>${esc(c.h)}</th>`).join('')}</tr></thead>` +
    `<tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.v(r)}</td>`).join('')}</tr>`).join('')}</tbody>`;
}

// ---------------------------------------------------------------- Reservas
// Etapas do Funil de Vendas Yuca, na ordem (Perdido e Stand by ficam de fora)
const VENDAS_STAGES = (DEMO ? ['a', 'b', 'c', 'd', 'e', 'f', 'g'] : null) || CFG.VENDAS_STAGES || ['1481814585', '1500481118', '1481814587', '1481814588', '1481814589', '1481814590', '1481814591'];
const SHORT_LABEL = { '1481814585': 'Lead', '1481814589': 'Análise de crédito', '1481814591': 'Reserva', a: 'Lead', e: 'Análise de crédito', g: 'Reserva' };
const ui = { visao: 'producao', recorte: 'geral', grao: 'semana', de: 0, para: null };

const median = (arr) => {
  if (!arr.length) return null;
  const v = [...arr].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const ms = (iso) => (iso ? new Date(iso).getTime() : null);

// 1ª vez que o lead "chegou" em cada etapa (entrou nela ou numa etapa seguinte)
function reachOf(d) {
  const sf = d.stage_first || {};
  const firsts = VENDAS_STAGES.map((id) => ms(sf[id]));
  // dados antigos sem stage_first: usa os marcos que existem
  if (!d.stage_first) { firsts[4] = ms(d.credito_at); firsts[5] = ms(d.elegivel_at); firsts[6] = ms(d.reserva_at); }
  const r = { app: ms(d.application_at) };
  let min = null;
  for (let i = VENDAS_STAGES.length - 1; i >= 0; i--) {
    if (firsts[i] != null) min = min == null ? firsts[i] : Math.min(min, firsts[i]);
    r['s' + i] = min;
  }
  const created = ms(d.created_at);
  if (created != null) r.s0 = r.s0 == null ? created : Math.min(r.s0, created);
  return r;
}

function stageLabel(id) {
  if (SHORT_LABEL[id]) return SHORT_LABEL[id];
  const s = data.stages.find((x) => x.stage_id === id);
  return s ? s.stage_label.replace(/\s*\(.*\)\s*$/, '') : id;
}

function chainFor(recorte) {
  const stages = VENDAS_STAGES.map((id, i) => ({ key: 's' + i, label: stageLabel(id) }));
  // Com application: o funil começa na criação da application e segue de Análise de crédito em diante
  if (recorte === 'com') return [{ key: 'app', label: 'Application' }, ...stages.slice(4)];
  return stages;
}

// ---- períodos (dia / semana / mês)
function bucketKey(t, grao) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  if (grao === 'semana') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (grao === 'mes') d.setDate(1);
  return d.getTime();
}
function bucketList(start, end, grao) {
  const out = [];
  const d = new Date(bucketKey(start.getTime(), grao));
  while (d < end) {
    out.push(d.getTime());
    if (grao === 'dia') d.setDate(d.getDate() + 1);
    else if (grao === 'semana') d.setDate(d.getDate() + 7);
    else d.setMonth(d.getMonth() + 1);
  }
  return out;
}
function bucketLabel(t, grao, long = false) {
  const d = new Date(t);
  if (grao === 'mes') return d.toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' }).replace('. de ', '/').replace(' de ', '/');
  const dm = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  if (grao === 'semana') return long ? `Semana de ${dm}` : dm;
  return long ? d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }) : dm;
}

// Contagem por período × etapa. Produção: data em que cada etapa aconteceu.
// Safra: data da 1ª etapa, contando até onde aqueles mesmos leads chegaram.
function computeMatrix(deals, chain, visao, grao, start, end) {
  const buckets = bucketList(start, end, grao);
  const idx = new Map(buckets.map((b, i) => [b, i]));
  const counts = buckets.map(() => chain.map(() => 0));
  const s = start.getTime(), e = end.getTime();
  for (const d of deals) {
    const r = d._r;
    if (!r) continue;
    if (visao === 'producao') {
      chain.forEach((st, i) => {
        const t = r[st.key];
        if (t != null && t >= s && t < e) counts[idx.get(bucketKey(t, grao))][i]++;
      });
    } else {
      const t0 = r[chain[0].key];
      if (t0 == null || t0 < s || t0 >= e) continue;
      const row = counts[idx.get(bucketKey(t0, grao))];
      chain.forEach((st, i) => { if (r[st.key] != null) row[i]++; });
    }
  }
  const totals = chain.map((_, i) => counts.reduce((a, row) => a + row[i], 0));
  return { buckets, counts, totals };
}

function segmentDeals() {
  const deals = filtered('reservas');
  deals.forEach(comApplication);
  if (ui.recorte === 'com') return deals.filter(comApplication);
  if (ui.recorte === 'sem') return deals.filter((d) => !comApplication(d) && !d._appRepetida);
  return deals;
}

// Opções do De/Para. Na visão Geral entra também a Application, que não é uma etapa do funil
// (acontece em qualquer ponto): por isso fica só aqui, e não nos cartões e na tabela por etapa.
function stepsFor(recorte, chain) {
  return recorte === 'geral' ? [chain[0], { key: 'app', label: 'Application' }, ...chain.slice(1)] : chain;
}

const ratio = (a, b) => (b ? a / b : null);

function fillStepSelects(chain) {
  const opts = chain.map((st, i) => `<option value="${i}">${esc(st.label)}</option>`).join('');
  if (ui.de >= chain.length - 1) ui.de = 0;
  if (ui.para == null || ui.para >= chain.length || ui.para <= ui.de) ui.para = chain.length - 1;
  $('f-de').innerHTML = opts;
  $('f-para').innerHTML = opts;
  $('f-de').value = ui.de;
  $('f-para').value = ui.para;
  [...$('f-para').options].forEach((o) => (o.disabled = Number(o.value) <= ui.de));
  [...$('f-de').options].forEach((o) => (o.disabled = Number(o.value) >= chain.length - 1));
}

function renderReservas() {
  const deals = segmentDeals();
  const chain = chainFor(ui.recorte);
  const steps = stepsFor(ui.recorte, chain);
  fillStepSelects(steps);
  const { start, end, prevStart, prevEnd } = periodRange();
  const M = computeMatrix(deals, chain, ui.visao, ui.grao, start, end);
  const P = computeMatrix(deals, chain, ui.visao, ui.grao, prevStart, prevEnd);
  // De → Para. Na safra só entram os leads que chegaram no "De": a Application não é uma etapa,
  // então dá para estar em Análise de crédito sem ter uma.
  const base = ui.visao === 'safra' ? deals.filter((d) => d._r?.[steps[ui.de].key] != null) : deals;
  const S = computeMatrix(base, steps, ui.visao, ui.grao, start, end);
  const safra = ui.visao === 'safra';
  const grao = { dia: 'dia', semana: 'semana', mes: 'mês' }[ui.grao];
  const recorteTxt = { geral: 'todos os leads', com: 'leads com application', sem: 'leads sem application' }[ui.recorte];

  // ---- cartões
  $('kpi-note').innerHTML = safra
    ? `<b>Safra</b> · ${recorteTxt} que entraram em <b>${esc(chain[0].label)}</b> no período, e até onde chegaram até hoje`
    : `<b>Produção</b> · ${recorteTxt} que chegaram em cada etapa dentro do período`;
  $('kpis-reservas').innerHTML = chain.map((st, i) => {
    const n = M.totals[i];
    const diff = n - P.totals[i];
    const conv = i > 0 ? `<div class="conv">${fmtPct(ratio(n, M.totals[i - 1]))} vindos de ${esc(chain[i - 1].label)}</div>` : `<div class="conv">${safra ? 'base da safra' : '&nbsp;'}</div>`;
    return `<div class="kpi"><div class="label">${esc(st.label)}</div><div class="value">${fmtInt(n)}</div>${conv}` +
      `<div class="delta ${diff > 0 ? 'up' : diff < 0 ? 'down' : ''}">${diff > 0 ? '▲' : diff < 0 ? '▼' : '■'} ${diff >= 0 ? '+' : ''}${fmtInt(diff)} vs período anterior</div></div>`;
  }).join('');

  // ---- conversão ao longo do tempo (De → Para)
  const de = ui.de, para = ui.para;
  const nomeDe = steps[ui.de].label, nomePara = steps[ui.para].label;
  const labels = M.buckets.map((b) => bucketLabel(b, ui.grao));
  const conv = S.counts.map((row) => ratio(row[para], row[de]));
  const totalConv = ratio(S.totals[para], S.totals[de]);
  $('conv-sub').textContent = `${nomeDe} → ${nomePara}, por ${grao} · ${safra ? 'safra' : 'produção'} · total do período: ${fmtPct(totalConv)}` +
    (safra ? ' · safras recentes ainda maturando' : '');
  draw('c-conv', {
    type: 'line',
    data: { labels, datasets: [
      { label: 'Conversão', data: conv.map((v) => (v == null ? null : v * 100)), borderColor: css('--series-1'), backgroundColor: css('--series-1'), borderWidth: 2, pointRadius: labels.length > 40 ? 0 : 4, pointHoverRadius: 6, tension: 0.25, spanGaps: true },
      { label: 'Média do período', data: labels.map(() => (totalConv == null ? null : totalConv * 100)), borderColor: css('--axis'), borderWidth: 1.5, borderDash: [4, 4], pointRadius: 0, pointHoverRadius: 0 },
    ] },
    options: baseOptions({
      plugins: { ...baseOptions().plugins, legend: { ...baseOptions().plugins.legend, display: true, position: 'top', align: 'end' },
        tooltip: { ...baseOptions().plugins.tooltip, callbacks: {
          title: (it) => bucketLabel(M.buckets[it[0].dataIndex], ui.grao, true),
          label: (it) => {
            if (it.datasetIndex === 1) return `Média do período: ${fmtPct(totalConv)}`;
            const row = S.counts[it.dataIndex];
            return `${fmtPct(conv[it.dataIndex])} · ${fmtInt(row[para])} de ${fmtInt(row[de])}`;
          } } } },
      scales: { ...baseOptions().scales, y: { ...baseOptions().scales.y, ticks: { color: css('--text-secondary'), callback: (v) => `${v}%` } } },
    }),
  });

  // ---- volume (De e Para)
  $('vol-sub').textContent = safra
    ? `Tamanho da safra (${nomeDe}) e quantos dela chegaram em ${nomePara}, por ${grao}`
    : `Leads que chegaram em ${nomeDe} e em ${nomePara}, por ${grao}`;
  draw('c-vol', {
    type: 'bar',
    data: { labels, datasets: [
      { label: nomeDe, data: S.counts.map((r) => r[de]), ...bar(css('--series-1')), maxBarThickness: 16 },
      { label: nomePara, data: S.counts.map((r) => r[para]), ...bar(css('--series-2')), maxBarThickness: 16 },
    ] },
    options: baseOptions({
      plugins: { ...baseOptions().plugins, legend: { ...baseOptions().plugins.legend, display: true, position: 'top', align: 'start' },
        tooltip: { ...baseOptions().plugins.tooltip, callbacks: { title: (it) => bucketLabel(M.buckets[it[0].dataIndex], ui.grao, true) } } },
    }),
  });

  // ---- matriz de conversão por etapa
  $('matrix-sub').textContent = `${safra ? 'Safra' : 'Produção'} por ${grao}. Números = leads; % = conversão da etapa anterior para a seguinte. Mais recente em cima.`;
  const head = ['<th>' + (ui.grao === 'mes' ? 'Mês' : ui.grao === 'semana' ? 'Semana' : 'Dia') + '</th>'];
  chain.forEach((st, i) => {
    if (i > 0) head.push('<th class="pct">→</th>');
    head.push(`<th>${esc(st.label)}</th>`);
  });
  head.push(`<th class="pct">${esc(chain[0].label)} → ${esc(chain.at(-1).label)}</th>`);
  const accent = css('--accent');
  const cell = (num, den) => {
    const v = ratio(num, den);
    if (v == null) return '<td class="pct na">—</td>';
    const a = Math.min(1, Math.max(0, v)) * 0.55;
    return `<td class="pct" style="background: color-mix(in srgb, ${accent} ${Math.round(a * 100)}%, transparent)">${fmtPct(v)}</td>`;
  };
  const rowHtml = (label, row, cls = '') => {
    const tds = [`<td>${label}</td>`];
    row.forEach((n, i) => { if (i > 0) tds.push(cell(n, row[i - 1])); tds.push(`<td>${fmtInt(n)}</td>`); });
    tds.push(cell(row.at(-1), row[0]));
    return `<tr class="${cls}">${tds.join('')}</tr>`;
  };
  const bodyRows = M.buckets.map((b, i) => [b, M.counts[i]]).reverse();
  $('t-matrix').innerHTML = `<thead><tr>${head.join('')}</tr></thead><tbody>` +
    rowHtml('Total do período', M.totals, 'total') +
    bodyRows.map(([b, row]) => rowHtml(bucketLabel(b, ui.grao, true), row)).join('') + '</tbody>';

  // ---- funil do período
  $('funnel-title').textContent = safra ? 'Funil da safra' : 'Volume por etapa';
  $('funnel-sub').textContent = safra ? `Leads que entraram em ${chain[0].label} no período e até onde chegaram` : 'Leads que chegaram em cada etapa no período';
  const T = M.totals;
  draw('c-res-funnel', {
    type: 'bar',
    data: { labels: chain.map((c) => c.label), datasets: [{ label: 'Leads', data: T, ...bar(css('--series-1')) }] },
    options: baseOptions({
      indexAxis: 'y',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: {
        label: (it) => `${fmtInt(it.raw)} leads${it.dataIndex ? ` · ${fmtPct(ratio(T[it.dataIndex], T[it.dataIndex - 1]))} da etapa anterior · ${fmtPct(ratio(T[it.dataIndex], T[0]))} do início` : ''}` } } },
      scales: {
        x: { beginAtZero: true, grid: { color: css('--grid') }, border: { display: false }, ticks: { color: css('--text-secondary'), precision: 0 } },
        y: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: css('--text-primary'), autoSkip: false,
          callback: (v, i) => [chain[i].label, `${fmtInt(T[i])}${i ? ' · ' + fmtPct(ratio(T[i], T[i - 1])) : ''}`] } },
      },
    }),
  });

  // ---- tempo entre etapas consecutivas
  const s0 = start.getTime(), e0 = end.getTime();
  const gaps = chain.slice(1).map((st, i) => {
    const from = chain[i].key;
    const days = deals.filter((d) => d._r && d._r[st.key] != null && d._r[st.key] >= s0 && d._r[st.key] < e0 && d._r[from] != null)
      .map((d) => (d._r[st.key] - d._r[from]) / DAY).filter((x) => x >= 0);
    return { label: `${chain[i].label} → ${st.label}`, v: median(days), n: days.length };
  });
  draw('c-res-tempo', {
    type: 'bar',
    data: { labels: gaps.map((g) => g.label), datasets: [{ label: 'Dias (mediana)', data: gaps.map((g) => (g.v == null ? null : Math.round(g.v * 10) / 10)), ...bar(css('--series-1')) }] },
    options: baseOptions({
      indexAxis: 'y',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (it) => `${Number(it.raw).toLocaleString('pt-BR')} dias (mediana de ${gaps[it.dataIndex].n} leads)` } } },
      scales: {
        x: { beginAtZero: true, grid: { color: css('--grid') }, border: { display: false }, ticks: { color: css('--text-secondary') }, title: { display: true, text: 'dias', color: css('--text-secondary') } },
        y: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: css('--text-primary'), autoSkip: false } },
      },
    }),
  });

  // ---- quem está perto de virar reserva
  const today = new Date();
  const hot = deals.filter((d) => d._src === 'hubspot' && !d._closed && !d.reserva_at && (d.credito_at || d.elegivel_at))
    .map((d) => ({ ...d, _since: d.stage_entered_at || d.elegivel_at || d.credito_at }))
    .sort((a, b) => (b.elegivel_at ? 1 : 0) - (a.elegivel_at ? 1 : 0) || new Date(a._since) - new Date(b._since));
  table('t-res-pipe', [
    { h: 'Lead', v: (d) => `<a href="${dealLink(d)}" target="_blank" rel="noopener">${esc(d.deal_name)}</a>` },
    { h: 'Etapa atual', v: (d) => esc(d._stage) },
    { h: 'Dias na etapa', num: true, v: (d) => { const n = Math.floor((today - new Date(d._since)) / DAY); return `<span class="pill ${n >= 7 ? 'urgent' : ''}">${n}</span>`; } },
    { h: 'Application', v: (d) => (comApplication(d) ? 'Sim' : 'Não') },
    { h: 'Prédio', v: (d) => esc(d.predio || '—') },
    { h: 'Responsável', v: (d) => esc(data.ownerMap.get(d.owner_id) || '—') },
  ], hot.slice(0, 30), 'Ninguém em análise de crédito ou elegível agora.');
  $('t-res-pipe-count').textContent = hot.length > 30 ? `Mostrando 30 de ${hot.length} · elegíveis primeiro, mais antigos no topo` : `${hot.length} leads · elegíveis primeiro, mais antigos no topo`;

  const reservasNoPeriodo = deals.filter((d) => inRange(d.reserva_at, start, end));
  const byPredio = new Map();
  for (const d of reservasNoPeriodo) byPredio.set(d.predio || 'Sem prédio', (byPredio.get(d.predio || 'Sem prédio') || 0) + 1);
  const top = [...byPredio].sort((a, b) => b[1] - a[1]).slice(0, 10);
  hbar('c-res-predio', top.map((t) => t[0]), top.map((t) => t[1]), 'Reservas');

  const latest = deals.filter((d) => d.reserva_at).sort((a, b) => new Date(b.reserva_at) - new Date(a.reserva_at)).slice(0, 10);
  table('t-res', [
    { h: 'Lead', v: (d) => `<a href="${dealLink(d)}" target="_blank" rel="noopener">${esc(d.deal_name)}</a>` },
    { h: 'Reserva em', v: (d) => fmtDate(d.reserva_at) },
    { h: 'Prédio', v: (d) => esc(d.predio || '—') },
    { h: 'Mensalidade', num: true, v: (d) => fmtBRL(d.mensalidade ?? d.amount) },
  ], latest, 'Nenhuma reserva ainda.');
}

function bindReservasControls() {
  for (const [id, key] of [['f-visao', 'visao'], ['f-recorte', 'recorte'], ['f-grao', 'grao']]) {
    $(id).addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      ui[key] = btn.dataset.v;
      if (key === 'recorte') { ui.de = 0; ui.para = null; }
      $(id).querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
      render();
    });
  }
  $('f-de').addEventListener('change', (e) => { ui.de = Number(e.target.value); if (ui.para <= ui.de) ui.para = ui.de + 1; render(); });
  $('f-para').addEventListener('change', (e) => { ui.para = Number(e.target.value); render(); });
}

// ---------------------------------------------------------------- Applications
let appGrao = 'dia';
const ABERTAS = VENDAS_STAGES.slice(0, 6); // de Lead Novo a Elegível

function renderApplications() {
  const deals = filtered('reservas');
  deals.forEach(comApplication);
  const chain = [{ key: 's0', label: 'Leads' }, { key: 'app', label: 'Applications' }, { key: 's6', label: 'Reservas' }];
  const { start, end, prevStart, prevEnd } = periodRange();
  const conta = (a, b) => computeMatrix(deals, chain, 'producao', 'mes', a, b).totals;
  const [leads, apps, reservas] = conta(start, end);
  const [leadsAnt, appsAnt, reservasAnt] = conta(prevStart, prevEnd);
  const hoje = new Date();
  const [, appsMes, reservasMes] = conta(new Date(hoje.getFullYear(), hoje.getMonth(), 1), new Date(startOfDay(hoje).getTime() + DAY));
  const abertas = deals.filter((d) => d._src === 'hubspot' && d.has_application && ABERTAS.includes(d.stage_id));

  const delta = (n, ant) => (ant ? { diff: n - ant, text: `${fmtInt(ant)} no período anterior` } : null);
  const deltaPct = (n, ant) => (n == null || ant == null ? null : { diff: n - ant, text: `${fmtPct(ant)} no período anterior` });
  $('kpis-apps').innerHTML = [
    kpi('Applications no período', fmtInt(apps), delta(apps, appsAnt)),
    kpi('Lead → Application', fmtPct(ratio(apps, leads)), deltaPct(ratio(apps, leads), ratio(appsAnt, leadsAnt))),
    kpi('Application → Reserva', fmtPct(ratio(reservas, apps)), deltaPct(ratio(reservas, apps), ratio(reservasAnt, appsAnt))),
    kpi('Applications neste mês', fmtInt(appsMes)),
    kpi('Conversão deste mês', fmtPct(ratio(reservasMes, appsMes))),
    kpi('Applications abertas hoje', fmtInt(abertas.length)),
  ].join('');
  const fora = (data.lastRun?.message || '').split(' · ').find((x) => x.startsWith('applications fora da conta'));
  $('apps-note').textContent = `Leads: ${fmtInt(leads)} · Reservas: ${fmtInt(reservas)} no período.` + (fora ? ` HubSpot, ${fora}.` : '');

  const M = computeMatrix(deals, chain, 'producao', appGrao, start, end);
  const labels = M.buckets.map((b) => bucketLabel(b, appGrao));
  const titulo = { title: (it) => (it.length ? bucketLabel(M.buckets[it[0].dataIndex], appGrao, true) : '') };
  const o = baseOptions();
  draw('c-apps', {
    type: 'bar',
    data: { labels, datasets: [{ label: 'Applications', data: M.counts.map((r) => r[1]), ...bar(css('--series-1')) }] },
    options: baseOptions({ plugins: { ...o.plugins, tooltip: { ...o.plugins.tooltip, callbacks: titulo } } }),
  });
  draw('c-apps-conv', {
    type: 'line',
    data: { labels, datasets: [{ label: 'Lead → Application', data: M.counts.map((r) => ratio(r[1], r[0])), borderColor: css('--series-1'), backgroundColor: css('--series-1'), borderWidth: 2, pointRadius: labels.length > 40 ? 0 : 3, pointHoverRadius: 6, spanGaps: true }] },
    options: baseOptions({
      plugins: { ...o.plugins, tooltip: { ...o.plugins.tooltip, callbacks: { ...titulo, label: (it) => { const r = M.counts[it.dataIndex]; return `${fmtPct(it.raw)} · ${fmtInt(r[1])} applications de ${fmtInt(r[0])} leads`; } } } },
      scales: { ...o.scales, y: { ...o.scales.y, ticks: { color: css('--text-secondary'), callback: (v) => fmtPct(v) } } },
    }),
  });

  const nomeGrao = { dia: 'Dia', semana: 'Semana', mes: 'Mês' }[appGrao];
  table('t-apps', [
    { h: nomeGrao, v: (r) => esc(r.nome) },
    { h: 'Leads', num: true, v: (r) => fmtInt(r.c[0]) },
    { h: 'Applications', num: true, v: (r) => fmtInt(r.c[1]) },
    { h: 'Lead → Application', num: true, v: (r) => fmtPct(ratio(r.c[1], r.c[0])) },
    { h: 'Reservas', num: true, v: (r) => fmtInt(r.c[2]) },
    { h: 'Application → Reserva', num: true, v: (r) => fmtPct(ratio(r.c[2], r.c[1])) },
  ], [{ nome: 'Total do período', c: M.totals }, ...M.buckets.map((b, i) => ({ nome: bucketLabel(b, appGrao, true), c: M.counts[i] })).reverse()]);

  hbar('c-apps-abertas', ABERTAS.map(stageLabel), ABERTAS.map((id) => abertas.filter((d) => d.stage_id === id).length), 'Applications');

  const s = start.getTime(), e = end.getTime();
  const noPeriodo = deals.filter((d) => d._r?.app != null && d._r.app >= s && d._r.app < e);
  const porResp = new Map();
  for (const d of noPeriodo) { const k = data.ownerMap.get(d.owner_id) || 'Sem responsável'; porResp.set(k, (porResp.get(k) || 0) + 1); }
  const resp = [...porResp].sort((a, b) => b[1] - a[1]).slice(0, 10);
  hbar('c-apps-resp', resp.map((r) => r[0]), resp.map((r) => r[1]), 'Applications');

  table('t-apps-ultimas', [
    { h: 'Data', v: (d) => new Date(d._r.app).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) },
    { h: 'Lead', v: (d) => `<a href="${dealLink(d)}" target="_blank" rel="noopener">${esc(d.deal_name)}</a>` },
    { h: 'Etapa atual', v: (d) => esc(d._stage) },
    { h: 'Responsável', v: (d) => esc(data.ownerMap.get(d.owner_id) || '—') },
  ], [...noPeriodo].sort((a, b) => b._r.app - a._r.app).slice(0, 20), 'Nenhuma application no período.');
}

function bindApplicationsControls() {
  $('a-grao').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    appGrao = btn.dataset.v;
    $('a-grao').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
    render();
  });
}

// ---------------------------------------------------------------- Renovação
const CAMINHO = { renovacao: 'Renovação', extensao: 'Extensão curta', transfer: 'Transfer', nao_renova: 'Não renova / saída' };

function renderRenovacao() {
  const deals = filtered('renovacao');
  const { start, end, prevStart, prevEnd } = periodRange();
  const today = startOfDay(new Date());
  const open = deals.filter((d) => !d._closed);
  const dueIn = (n) => open.filter((d) => d.fim_contrato && new Date(d.fim_contrato + 'T12:00:00') >= today && new Date(d.fim_contrato + 'T12:00:00') < new Date(today.getTime() + n * DAY));
  const closedIn = (a, b) => deals.filter((d) => d._closed && inRange(d.closed_at, a, b));
  const rate = (arr) => arr.filter((d) => d._won).length / arr.length;
  const now = closedIn(start, end);
  const prev = closedIn(prevStart, prevEnd);
  const rNow = rate(now);
  const rPrev = rate(prev);
  const overdue = open.filter((d) => d.fim_contrato && new Date(d.fim_contrato + 'T12:00:00') < today);

  $('kpis-renovacao').innerHTML = [
    kpi('Taxa de renovação (período)', fmtPct(rNow), isFinite(rPrev) && isFinite(rNow)
      ? { diff: rNow - rPrev, text: `${fmtPct(rPrev)} no período anterior` }
      : { diff: 0, text: `${now.filter((d) => d._won).length} de ${now.length} fechados` }),
    kpi('Vencem em 30 dias', fmtInt(dueIn(30).length)),
    kpi('Vencem em 60 dias', fmtInt(dueIn(60).length)),
    kpi('Em aberto', fmtInt(open.length), overdue.length ? { diff: -1, text: `${overdue.length} com contrato já vencido` } : null),
  ].join('');

  // Resultado por mês de fim de contrato (-3..+3)
  const months = [];
  const base = new Date(today.getFullYear(), today.getMonth(), 1);
  for (let i = -3; i <= 3; i++) months.push(new Date(base.getFullYear(), base.getMonth() + i, 1));
  const key = (d) => d.fim_contrato?.slice(0, 7);
  const mk = (m) => `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`;
  const wonStages = [...new Set(deals.filter((d) => d._won).map((d) => d._stage))];
  const groups = [
    ...wonStages.map((s, i) => ({ label: s, test: (d) => d._won && d._stage === s, color: css(`--series-${[1, 3, 5, 4][i] || 4}`) })),
    { label: 'Não renova', test: (d) => d._lost, color: css('--series-2') },
    { label: 'Em aberto', test: (d) => !d._closed, color: css('--muted-fill') },
  ];
  draw('c-ren-month', {
    type: 'bar',
    data: {
      labels: months.map((m) => m.toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' })),
      datasets: groups.map((g) => ({
        label: g.label,
        data: months.map((m) => deals.filter((d) => key(d) === mk(m) && g.test(d)).length),
        ...bar(g.color), borderWidth: { top: 2 }, borderSkipped: 'start',
      })),
    },
    options: baseOptions({
      plugins: { ...baseOptions().plugins, legend: { ...baseOptions().plugins.legend, display: true, position: 'top', align: 'start' } },
      scales: { ...baseOptions().scales, x: { ...baseOptions().scales.x, stacked: true }, y: { ...baseOptions().scales.y, stacked: true } },
    }),
  });

  const stages = openByStage(deals);
  hbar('c-ren-funnel', stages.map((s) => s[0]), stages.map((s) => s[1].n), 'Negócios');

  const cam = new Map();
  for (const d of now) {
    const k = CAMINHO[d.renovacao_caminho] || 'Não informado';
    cam.set(k, (cam.get(k) || 0) + 1);
  }
  const camRows = [...cam].sort((a, b) => b[1] - a[1]);
  hbar('c-ren-caminho', camRows.map((c) => c[0]), camRows.map((c) => c[1]), 'Negócios');

  const due = dueIn(60).concat(overdue).sort((a, b) => a.fim_contrato.localeCompare(b.fim_contrato));
  table('t-ren', [
    { h: 'Negócio', v: (d) => `<a href="${dealLink(d)}" target="_blank" rel="noopener">${esc(d.deal_name)}</a>` },
    { h: 'Fim do contrato', v: (d) => fmtDate(d.fim_contrato) },
    { h: 'Dias', num: true, v: (d) => { const n = Math.round((new Date(d.fim_contrato + 'T12:00:00') - today) / DAY); return `<span class="pill ${n <= 15 ? 'urgent' : ''}">${n < 0 ? `vencido há ${-n}` : n}</span>`; } },
    { h: 'Etapa', v: (d) => esc(d._stage) },
    { h: 'Prédio', v: (d) => esc(d.predio || '—') },
    { h: 'Responsável', v: (d) => esc(data.ownerMap.get(d.owner_id) || '—') },
  ], due, 'Nenhum contrato vencendo nos próximos 60 dias.');
}

// ---------------------------------------------------------------- Visitas (Visitown)
// Tabela visitas: export da Visitown sem dados pessoais (visitown/preparar_csv.py). Só é baixada ao abrir a aba.
let visitas = null;
let visState = 'idle'; // idle | loading | ok
let visGrao = 'semana';
const VIS_COLS = 'id,agendada_para,status,natureza,motivo,consultor,demonstrador,imovel,predio,custo,intencao,portaria,senha,condicao,faxina,manutencao,importada_em';
const VIS_FILTROS = [['v-consultor', 'consultor'], ['v-demonstrador', 'demonstrador'], ['v-predio', 'predio'], ['v-natureza', 'natureza']];
const NO_SHOW = 'No show (Visitante)';
const MOTIVO_VISITANTE = new Set(['Visitante teve imprevisto', NO_SHOW, 'Visitante não está mais interessado', 'Visitante sem disponibilidade', 'Visitante fechou negócio em outro imóvel']);
const MOTIVO_DEMONSTRADOR = new Set(['Nenhum demonstrador disponível', 'Expirou prazo para chegar no imóvel', 'Expirou prazo para aceitar a visita', 'Demonstrador teve imprevisto', 'Demonstrador voltou para solicitadas']);
const origemMotivo = (m) => (MOTIVO_VISITANTE.has(m) ? 'Visitante' : MOTIVO_DEMONSTRADOR.has(m) ? 'Demonstrador' : 'Imóvel e acesso');

async function loadVisitas() {
  visState = 'loading';
  $('vis-status').textContent = 'Carregando visitas…';
  $('vis-status').hidden = false;
  try {
    const rows = DEMO ? demoVisitas() : await fetchAll('visitas', VIS_COLS, (q) => q.order('id'));
    if (!rows.length) {
      visState = 'idle';
      $('vis-status').textContent = 'Nenhuma visita importada ainda. Importe o visitas.csv na tabela "visitas" do Supabase.';
      return;
    }
    for (const v of rows) {
      v._t = new Date(v.agendada_para).getTime();
      v._ok = v.status === 'Realizada';
      v._semCusto = v.custo == null; // a API da Visitown não informa custo; só o export
      v.custo = Number(v.custo) || 0;
    }
    visitas = rows;
    for (const [id, campo] of VIS_FILTROS) {
      const vals = [...new Set(rows.map((v) => v[campo]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
      $(id).innerHTML = '<option value="">Todos</option>' + vals.map((x) => `<option>${esc(x)}</option>`).join('');
    }
    visState = 'ok';
    $('vis-status').hidden = true;
    $('vis-body').hidden = false;
  } catch (e) {
    visState = 'idle';
    $('vis-status').textContent = ['42P01', 'PGRST205'].includes(e.code)
      ? 'A tabela de visitas ainda não existe. Rode o supabase/visitas.sql no SQL Editor do Supabase.'
      : 'Não consegui carregar as visitas: ' + (e.message || e);
    return;
  }
  if (tab === 'visitas') render();
}

function bindVisitasControls() {
  VIS_FILTROS.forEach(([id]) => $(id).addEventListener('change', render));
  $('v-grao').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    visGrao = btn.dataset.v;
    $('v-grao').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
    render();
  });
}

function resumoVisitas(rows) {
  const ok = rows.filter((v) => v._ok).length;
  return {
    n: rows.length, ok, nao: rows.length - ok, taxa: rows.length ? ok / rows.length : null,
    noShow: rows.filter((v) => !v._ok && v.motivo === NO_SHOW).length,
    custo: rows.reduce((s, v) => s + v.custo, 0),
    semCusto: rows.filter((v) => v._semCusto).length,
  };
}

function renderVisitas() {
  if (visState === 'idle') { loadVisitas(); return; }
  if (visState !== 'ok') return;

  const p = periodRange();
  // visitas de hoje que ainda não chegaram no horário também entram (as já canceladas aparecem no export)
  const hoje = startOfDay(new Date()).getTime();
  const end = p.end.getTime() > hoje && p.end.getTime() < hoje + DAY ? new Date(hoje + DAY) : p.end;
  const filtros = VIS_FILTROS.map(([id, campo]) => [campo, $(id).value]).filter(([, x]) => x);
  const base = visitas.filter((v) => filtros.every(([campo, x]) => v[campo] === x));
  const entre = (a, b) => base.filter((v) => v._t >= a.getTime() && v._t < b.getTime());
  const rows = entre(p.start, end);
  const primeira = visitas.reduce((m, v) => Math.min(m, v._t), Infinity);
  const ultima = visitas.reduce((m, v) => Math.max(m, v._t), 0);
  const now = resumoVisitas(rows);
  // só compara quando o período anterior inteiro está coberto pelos dados
  const prev = p.prevStart.getTime() >= startOfDay(primeira).getTime() ? resumoVisitas(entre(p.prevStart, p.prevEnd)) : null;

  const sync = visitas.reduce((m, v) => Math.max(m, v.importada_em ? new Date(v.importada_em).getTime() : 0), 0);
  $('vis-note').textContent = (sync ? `Atualizado em ${new Date(sync).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}. ` : '') + `Visitown, visitas agendadas de ${new Date(primeira).toLocaleDateString('pt-BR')} a ${new Date(ultima).toLocaleDateString('pt-BR')}, sem visitas de teste. ` +
    (now.semCusto ? 'Custo com * é parcial: a API não informa o custo das visitas novas. ' : '') +
    (prev ? 'Setas comparam com o período anterior de mesma duração.' : 'Sem comparação: o período anterior não está todo nos dados.');

  // sobe = false: aumento é ruim; null: neutro
  const card = (label, value, k, sobe, fmt = fmtInt, sub = '') => {
    let d = '';
    if (prev && prev.n && prev[k] != null && now[k] != null) {
      const diff = now[k] - prev[k];
      const cls = !diff || sobe === null ? '' : (diff > 0) === sobe ? 'up' : 'down';
      const txt = k === 'taxa' ? `${(Math.abs(diff) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} p.p. (antes ${fmt(prev[k])})` : `antes ${fmt(prev[k])}`;
      d = `<div class="delta ${cls}">${diff > 0 ? '▲' : diff < 0 ? '▼' : '■'} ${esc(txt)}</div>`;
    }
    return `<div class="kpi"><div class="label">${esc(label)}</div><div class="value">${value}</div>${sub ? `<div class="conv">${esc(sub)}</div>` : ''}${d}</div>`;
  };
  const share = (x) => (now.n ? `${fmtPct(x / now.n)} das agendadas` : '');
  $('kpis-visitas').innerHTML = [
    card('Agendadas', fmtInt(now.n), 'n', null),
    card('Realizadas', fmtInt(now.ok), 'ok', true),
    card('Não realizadas', fmtInt(now.nao), 'nao', false),
    card('Taxa de realização', fmtPct(now.taxa), 'taxa', true, fmtPct),
    card('Visitante não apareceu', fmtInt(now.noShow), 'noShow', false, fmtInt, share(now.noShow)),
    // com visitas sem custo o total é parcial: não dá para comparar nem dividir
    now.semCusto
      ? kpi('Custo das visitas', now.semCusto === now.n ? '—' : fmtBRL(now.custo)).replace(/<\/div>$/, `<div class="conv">${now.semCusto === now.n ? 'Só vem no export da Visitown' : `Parcial: ${fmtInt(now.semCusto)} visitas sem custo`}</div></div>`)
      : card('Custo das visitas', fmtBRL(now.custo), 'custo', null, fmtBRL, now.ok ? `${fmtBRL(now.custo / now.ok)} por visita realizada` : ''),
  ].join('');

  // ---- ao longo do tempo (começa na primeira visita dos dados)
  const ini = new Date(Math.max(p.start.getTime(), startOfDay(primeira).getTime()));
  const buckets = bucketList(ini, end, visGrao);
  const idx = new Map(buckets.map((b, i) => [b, i]));
  const ok = buckets.map(() => 0), nao = buckets.map(() => 0);
  for (const v of rows) (v._ok ? ok : nao)[idx.get(bucketKey(v._t, visGrao))]++;
  const labels = buckets.map((b) => bucketLabel(b, visGrao));
  const o = baseOptions();
  const titulo = { title: (items) => (items.length ? bucketLabel(buckets[items[0].dataIndex], visGrao, true) : '') };
  draw('c-vis-volume', {
    type: 'bar',
    data: { labels, datasets: [
      { label: 'Realizadas', data: ok, ...bar(css('--series-1')) },
      { label: 'Não realizadas', data: nao, ...bar(css('--series-2')), borderWidth: { top: 2 } },
    ] },
    options: baseOptions({
      plugins: { legend: { ...o.plugins.legend, display: true, position: 'top', align: 'start' }, tooltip: { ...o.plugins.tooltip, callbacks: titulo } },
      scales: { x: { ...o.scales.x, stacked: true }, y: { ...o.scales.y, stacked: true } },
    }),
  });
  draw('c-vis-taxa', {
    type: 'line',
    data: { labels, datasets: [{ label: 'Taxa de realização', data: buckets.map((_, i) => (ok[i] + nao[i] ? ok[i] / (ok[i] + nao[i]) : null)), borderColor: css('--series-1'), backgroundColor: css('--series-1'), borderWidth: 2, pointRadius: 3, spanGaps: true }] },
    options: baseOptions({
      plugins: { legend: { display: false }, tooltip: { ...o.plugins.tooltip, callbacks: { ...titulo, label: (c) => `${fmtPct(c.raw)} (${ok[c.dataIndex]} de ${ok[c.dataIndex] + nao[c.dataIndex]})` } } },
      scales: { x: o.scales.x, y: { ...o.scales.y, max: 1, ticks: { color: css('--text-secondary'), callback: (x) => fmtPct(x) } } },
    }),
  });

  // ---- motivos
  const conta = (arr, f) => { const m = new Map(); for (const v of arr) { const k = f(v); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const canceladas = rows.filter((v) => !v._ok);
  const origem = conta(canceladas, (v) => origemMotivo(v.motivo));
  $('vis-motivos-sub').textContent = canceladas.length
    ? ['Visitante', 'Imóvel e acesso', 'Demonstrador'].map((k) => `${k}: ${fmtInt(origem.get(k) || 0)} (${fmtPct((origem.get(k) || 0) / canceladas.length)})`).join(' · ')
    : 'Nenhuma visita não realizada no período';
  const motivos = [...conta(canceladas, (v) => v.motivo || 'Sem motivo informado')].sort((a, b) => b[1] - a[1]);
  const top = motivos.slice(0, 12);
  const resto = motivos.slice(12).reduce((s, m) => s + m[1], 0);
  if (resto) top.push(['Outros motivos', resto]);
  hbar('c-vis-motivos', top.map((m) => m[0]), top.map((m) => m[1]), 'Visitas');

  // ---- formulário do demonstrador (só realizadas)
  const feitas = rows.filter((v) => v._ok);
  const comInt = feitas.filter((v) => v.intencao);
  const ints = conta(comInt, (v) => v.intencao);
  const ORD = ['Muito Alta', 'Alta', 'Baixa', 'Nenhuma', 'Não Sei'];
  const quentes = (ints.get('Muito Alta') || 0) + (ints.get('Alta') || 0);
  $('vis-intencao-sub').textContent = comInt.length
    ? `Avaliação do demonstrador em ${fmtInt(comInt.length)} de ${fmtInt(feitas.length)} realizadas · ${fmtPct(quentes / comInt.length)} alta ou muito alta`
    : 'Sem respostas no período';
  hbar('c-vis-intencao', ORD, ORD.map((k) => ints.get(k) || 0), 'Visitas');

  const PROBLEMAS = [
    ['Senha não funcionou ou precisou de outra', 'senha', (x) => x !== 'Sim, sem problemas'],
    ['Portaria não liberou ou dificultou', 'portaria', (x) => x !== 'Sim, sem problemas'],
    ['Precisa de faxina', 'faxina', (x) => x !== 'Não'],
    ['Precisa de manutenção', 'manutencao', (x) => x !== 'Não'],
    ['Imóvel em condição regular, ruim ou péssima', 'condicao', (x) => ['Regular', 'Ruim', 'Péssimo'].includes(x)],
  ].map(([nome, campo, teste]) => {
    const resp = feitas.filter((v) => v[campo]);
    return { nome, n: resp.filter((v) => teste(v[campo])).length, resp: resp.length };
  });
  $('vis-problemas-sub').textContent = 'Percentual sobre as visitas realizadas em que o demonstrador respondeu a pergunta';
  table('t-vis-problemas', [
    { h: 'Problema', v: (r) => esc(r.nome) },
    { h: 'Visitas', num: true, v: (r) => fmtInt(r.n) },
    { h: 'Respostas', num: true, v: (r) => fmtInt(r.resp) },
    { h: '%', num: true, v: (r) => fmtPct(r.resp ? r.n / r.resp : null) },
  ], PROBLEMAS);

  // ---- tabelas
  const porCampo = (id, campo, h) => {
    const g = new Map();
    for (const v of rows) { const k = v[campo] || 'Não informado'; if (g.has(k)) g.get(k).push(v); else g.set(k, [v]); }
    const linhas = [...g].map(([nome, vs]) => ({ nome, ...resumoVisitas(vs) })).sort((a, b) => b.n - a.n || a.nome.localeCompare(b.nome, 'pt-BR'));
    table(id, [
      { h, v: (r) => esc(r.nome) },
      { h: 'Agendadas', num: true, v: (r) => fmtInt(r.n) },
      { h: 'Realizadas', num: true, v: (r) => fmtInt(r.ok) },
      { h: 'Não realizadas', num: true, v: (r) => fmtInt(r.nao) },
      { h: 'Taxa', num: true, v: (r) => fmtPct(r.taxa) },
      { h: 'Não apareceu', num: true, v: (r) => fmtInt(r.noShow) },
      { h: 'Custo', num: true, v: (r) => (r.semCusto === r.n ? '—' : fmtBRL(r.custo) + (r.semCusto ? '*' : '')) },
    ], linhas, 'Nenhuma visita no período.');
  };
  porCampo('t-vis-consultor', 'consultor', 'Consultor');
  porCampo('t-vis-demonstrador', 'demonstrador', 'Demonstrador');
  porCampo('t-vis-predio', 'predio', 'Empreendimento');

  table('t-vis-ultimas', [
    { h: 'Agendada para', v: (v) => new Date(v._t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) },
    { h: 'Imóvel', v: (v) => esc(v.imovel && v.imovel.startsWith('http') ? 'Link do anúncio' : v.imovel || '—') },
    { h: 'Motivo', v: (v) => esc(v.motivo || '—') },
    { h: 'Consultor', v: (v) => esc(v.consultor || '—') },
    { h: 'Demonstrador', v: (v) => esc(v.demonstrador || '—') },
  ], [...canceladas].sort((a, b) => b._t - a._t).slice(0, 20), 'Nenhuma visita não realizada no período.');
}

// ---------------------------------------------------------------- app
function render() {
  $('tab-reservas').hidden = tab !== 'reservas';
  $('tab-applications').hidden = tab !== 'applications';
  $('tab-renovacao').hidden = tab !== 'renovacao';
  $('tab-visitas').hidden = tab !== 'visitas';
  $('app').dataset.tab = tab;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  try {
    ({ reservas: renderReservas, applications: renderApplications, renovacao: renderRenovacao, visitas: renderVisitas })[tab]();
  } catch (e) {
    console.error(e);
    showError('Erro ao montar o dashboard: ' + e.message);
  }
}

// E-mail que entrou mas não está em allowed_emails: o banco devolve 0 linhas (RLS).
// Mostra um aviso fixo no lugar do dashboard, em vez de gráficos vazios.
async function showNoAccess() {
  const { data: { user } } = db ? await db.auth.getUser() : { data: {} };
  $('app').hidden = true;
  if (!user) {
    // senha do time inválida (ou trocada): volta para a tela de senha
    localStorage.removeItem(KEY_STORE);
    $('login').hidden = false;
    $('login-msg').textContent = 'A senha do time mudou. Digite a nova senha.';
    return;
  }
  const box = $('no-access');
  box.querySelector('[data-email]').textContent = user.email;
  box.hidden = false;
}

async function startApp() {
  $('login').hidden = true;
  $('app').hidden = false;
  try {
    data = await loadData();
  } catch (e) {
    if (e.noAccess) return showNoAccess();
    showError(e.message);
    return;
  }
  indexData();
  fillFilters();
  const r = data.lastRun;
  $('last-sync').textContent = DEMO
    ? 'Dados de exemplo (modo demo) — configure o Supabase em config.js'
    : r ? `Última atualização: ${new Date(r.finished_at || r.started_at).toLocaleString('pt-BR')} · ${r.status === 'ok' ? `${fmtInt(r.deals_synced)} negócios` : 'ERRO: ' + (r.message || '')}` : 'Sync ainda não rodou';
  render();
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; render(); }));
['f-predio', 'f-owner', 'f-calor', 'f-from', 'f-to'].forEach((id) => $(id).addEventListener('change', render));
$('f-fonte').addEventListener('change', async () => {
  if ($('f-fonte').value !== 'hs') { $('pd-status').hidden = false; await loadPipedrive(); }
  else $('pd-status').hidden = true;
  render();
});
$('f-period').addEventListener('change', () => {
  const custom = $('f-period').value === 'custom';
  if (custom && !$('f-from').value) {
    // começa com os últimos 30 dias, para já ter algo na tela
    const t = new Date();
    $('f-to').value = ymd(t);
    $('f-from').value = ymd(new Date(t.getTime() - 29 * DAY));
  }
  document.querySelectorAll('.custom-range').forEach((el) => (el.hidden = !custom));
  render();
});
bindReservasControls();
bindApplicationsControls();
bindVisitasControls();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => data && render());

$('no-access-logout').addEventListener('click', async () => { localStorage.removeItem(KEY_STORE); if (db) await db.auth.signOut(); location.reload(); });
$('logout').addEventListener('click', async () => { localStorage.removeItem(KEY_STORE); if (db) await db.auth.signOut(); location.reload(); });

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-msg').textContent = 'Conferindo…';
  const key = await sha256hex($('login-pass').value);
  connect(key);
  const { data: ok, error } = await db.rpc('team_key_ok');
  if (error || !ok) {
    $('login-msg').textContent = error ? `Erro: ${error.message}` : 'Senha incorreta.';
    return;
  }
  localStorage.setItem(KEY_STORE, key);
  $('login-pass').value = '';
  $('login-msg').textContent = '';
  startApp();
});

if (DEMO) {
  startApp();
} else {
  // Senha do time guardada neste navegador (só o hash) ou sessão antiga por e-mail
  connect(localStorage.getItem(KEY_STORE));
  const { data: { session } } = await db.auth.getSession();
  if (session || localStorage.getItem(KEY_STORE)) startApp(); else $('login').hidden = false;
}

// ---------------------------------------------------------------- demo
function demoPipedrive() {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const V = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const pass = [0.8, 0.65, 0.7, 0.4, 0.55, 0.55];
  const iso = (t) => new Date(t).toISOString();
  const start = new Date(2025, 0, 1).getTime(), stop = new Date(2026, 10, 9).getTime();
  const out = [];
  for (let i = 0; i < 6000; i++) {
    const created = start + rnd() * (stop - start);
    const d = { deal_id: `pd-${i}`, pipedrive_id: String(300000 + i), pipeline_id: '959041329', deal_name: `Lead PD ${i}`, owner_id: 'o1', mensalidade: 3000, created_at: iso(created), stage_first: { a: iso(created) } };
    let t = created, k = 0;
    while (k < 6 && rnd() < pass[k]) { t += rnd() * [1, 2, 3, 4, 6, 8][k] * DAY; k++; d.stage_first[V[k]] = iso(t); }
    d.has_application = k >= 4 && rnd() < 0.8;
    if (d.has_application) d.application_at = d.stage_first.e || d.stage_first.d;
    d.credito_at = d.stage_first.e || d.stage_first.f || d.stage_first.g || null;
    d.elegivel_at = d.stage_first.f || d.stage_first.g || null;
    d.reserva_at = d.stage_first.g || null;
    d.stage_id = k === 6 ? 'g' : 'h';
    d.closed_at = iso(t);
    d.stage_entered_at = iso(t);
    out.push(d);
  }
  return out;
}

function demoVisitas() {
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const out = [];
  for (let i = 0; i < 1500; i++) {
    const ok = rnd() < 0.62;
    const d = new Date(Date.now() - rnd() * 500 * DAY);
    const p = pick(['Prédio A', 'Prédio B', 'Prédio C', 'Prédio D']);
    out.push({
      id: i, agendada_para: `${ymd(d)}T${pick(['09', '11', '14', '16'])}:00:00`, status: ok ? 'Realizada' : 'Cancelada', natureza: rnd() < 0.94 ? 'Presencial' : 'Videochamada',
      motivo: ok ? null : pick([...MOTIVO_VISITANTE, ...MOTIVO_DEMONSTRADOR, 'Acesso não autorizado ao imóvel', 'Imóvel indisponível']),
      consultor: pick(['Ana', 'Bruno', 'Carla']), demonstrador: pick(['Demo 1', 'Demo 2', 'Demo 3', 'Demo 4']), imovel: `${p} ${100 + i % 40}`, predio: p, custo: ok ? 25 : 0,
      intencao: ok ? pick(['Muito Alta', 'Alta', 'Alta', 'Baixa', 'Não Sei']) : null, condicao: ok ? pick(['Excelente', 'Bom', 'Bom', 'Regular']) : null,
      senha: ok ? pick(['Sim, sem problemas', 'Sim, sem problemas', 'Não']) : null, portaria: ok ? 'Sim, sem problemas' : null, faxina: ok ? pick(['Não', 'Sim, faxina leve']) : null, manutencao: ok ? 'Não' : null,
    });
  }
  return out;
}

function demoData() {
  let seed = 42;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const P = { v: '959041329', r: '964548995' };
  const S = (pipeline_id, pipeline_label, list) => list.map(([stage_id, stage_label, is_closed, is_won], i) => ({ pipeline_id, pipeline_label, stage_id, stage_label, display_order: i, is_closed, is_won }));
  const stages = [
    ...S(P.v, 'Funil de Vendas Yuca', [['a', 'Lead Novo'], ['b', 'Tentativa'], ['c', 'Sucesso no contato'], ['d', 'Negociação/Fechamento'], ['e', 'Análise de crédito'], ['f', 'Elegível'], ['g', 'Ganho', true, true], ['h', 'Perdido', true, false]]),
    ...S(P.r, 'Renovação', [['a', 'A vencer (D-60)'], ['b', 'Tentativa'], ['c', 'Sucesso no contato'], ['d', 'Negociação'], ['e', 'Em assinatura'], ['g', 'Renovado', true, true], ['t', 'Transferido', true, true], ['x', 'Estendido', true, true], ['h', 'Não renova', true, false]]),
  ];
  const owners = [['1', 'Ana'], ['2', 'Bruno'], ['3', 'Carla'], ['4', 'Diego']].map(([owner_id, name]) => ({ owner_id, name }));
  const predios = ['360 Paraíso', '360 Luz', '360 Brooklin', '360 Sé', '360 Moema', '360 Pamplona', '360 República', 'Collection Paulista'];
  const deals = [];
  const now = Date.now();
  const iso = (t) => new Date(t).toISOString();
  const V = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const pass = [0.85, 0.7, 0.75, 0.45, 0.6, 0.6];
  for (let i = 0; i < 1400; i++) {
    const created = now - rnd() * 360 * DAY;
    const d = { deal_id: String(1000 + i), pipeline_id: P.v, deal_name: `Lead ${1000 + i}`, owner_id: pick(owners).owner_id, predio: pick(predios), mensalidade: 2500 + Math.round(rnd() * 3500), created_at: iso(created), stage_first: { a: iso(created) } };
    let t = created, k = 0;
    while (k < 6 && rnd() < pass[k]) {
      t += rnd() * [1, 2, 3, 4, 6, 8][k] * DAY;
      if (t > now) break;
      k++;
      if (rnd() < 0.12 && k < 5) k++; // pula etapa às vezes
      d.stage_first[V[k]] = iso(t);
      if (k === 3 && rnd() < 0.7) d.application_at = iso(t - rnd() * DAY);
    }
    if (k >= 4 && !d.application_at && rnd() < 0.85) d.application_at = iso(t - rnd() * 2 * DAY);
    d.has_application = !!d.application_at;
    d.credito_at = d.stage_first.e || d.stage_first.f || d.stage_first.g || null;
    d.elegivel_at = d.stage_first.f || d.stage_first.g || null;
    d.reserva_at = d.stage_first.g || null;
    const dead = k < 6 && rnd() < 0.7;
    d.stage_id = k === 6 ? 'g' : dead ? 'h' : V[k];
    if (d.stage_id === 'g') d.closed_at = d.reserva_at;
    if (dead) d.closed_at = iso(Math.min(now, t + rnd() * 10 * DAY));
    d.stage_entered_at = d.stage_first[V[k]];
    const rc = rnd();
    d.calor = rc < 0.08 ? '1. Não está respondendo' : rc < 0.13 ? '2. Negociação apartamentos' : null;
    deals.push(d);
  }
  for (let i = 0; i < 220; i++) {
    const fim = now + (rnd() * 200 - 100) * DAY;
    const past = fim < now + 10 * DAY;
    const stage = past ? (rnd() < 0.8 ? pick(['g', 'g', 'g', 't', 'x', 'h']) : pick(['d', 'e'])) : pick(['a', 'a', 'b', 'c', 'd']);
    const closed = ['g', 't', 'x', 'h'].includes(stage) ? Math.min(now, fim - rnd() * 20 * DAY) : null;
    deals.push({ deal_id: String(5000 + i), pipeline_id: P.r, stage_id: stage, deal_name: `Morador ${5000 + i}`, owner_id: pick(owners).owner_id, predio: pick(predios), fim_contrato: new Date(fim).toISOString().slice(0, 10), closed_at: closed && new Date(closed).toISOString(), renovacao_caminho: closed ? { g: 'renovacao', t: 'transfer', x: 'extensao', h: 'nao_renova' }[stage] : null });
  }
  const snapshots = [];
  for (let i = 60; i >= 0; i--) {
    const d = new Date(now - i * DAY).toISOString().slice(0, 10);
    snapshots.push({ snapshot_date: d, pipeline_id: P.v, stage_id: 'c', deal_count: 180 + Math.round(40 * Math.sin(i / 8) + rnd() * 15) });
  }
  return { stages, owners, deals, snapshots, lastRun: null };
}

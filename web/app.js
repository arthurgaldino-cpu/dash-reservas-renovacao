import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CFG = window.DASH_CONFIG;
const DEMO = new URLSearchParams(location.search).has('demo') || CFG.SUPABASE_URL.includes('SEU-PROJETO');
const $ = (id) => document.getElementById(id);
const DAY = 86400000;

let db;
let data; // { stages, owners, deals, snapshots, lastRun }
let tab = 'reservas';
const charts = {};

// ---------------------------------------------------------------- helpers
const css = (name) => getComputedStyle(document.querySelector('.viz-root')).getPropertyValue(name).trim();
const fmtInt = (n) => (n ?? 0).toLocaleString('pt-BR');
const fmtBRL = (n) => (n == null ? '—' : n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 }));
const fmtPct = (n) => (n == null || !isFinite(n) ? '—' : `${(n * 100).toLocaleString('pt-BR', { maximumFractionDigits: 0 })}%`);
const fmtDate = (d) => (d ? new Date(d.length === 10 ? d + 'T12:00:00' : d).toLocaleDateString('pt-BR') : '—');
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dealLink = (d) => `https://app.hubspot.com/contacts/${CFG.HUBSPOT_PORTAL_ID}/record/0-3/${d.deal_id}`;

function showError(msg) {
  const el = $('error');
  el.textContent = msg;
  el.hidden = false;
  setTimeout(() => (el.hidden = true), 8000);
}

function periodRange() {
  const v = $('f-period').value;
  const end = new Date();
  let start;
  if (v === 'mtd') start = new Date(end.getFullYear(), end.getMonth(), 1);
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
  const cols = 'deal_id,pipeline_id,stage_id,deal_name,owner_id,predio,amount,mensalidade,created_at,closed_at,stage_entered_at,checkin_date,checkout_date,status_reserva,motivo_perda,fim_contrato,renovacao_caminho,renovacao_prazo,renovacao_mensalidade,renovacao_desconto,has_application,application_at,credito_at,elegivel_at,reserva_at';
  const [stages, owners, deals, snapshots, runs] = await Promise.all([
    fetchAll('pipeline_stages', '*'),
    fetchAll('owners', '*'),
    fetchAll('deals', cols),
    fetchAll('stage_snapshots', '*', (q) => q.gte('snapshot_date', since)),
    db.from('sync_runs').select('*').order('started_at', { ascending: false }).limit(1).then((r) => r.data || []),
  ]);
  if (!stages.length) throw new Error('Nenhum dado. Seu e-mail está na tabela allowed_emails? O sync já rodou?');
  return { stages, owners, deals, snapshots, lastRun: runs[0] };
}

function indexData() {
  data.stageMap = new Map(data.stages.map((s) => [`${s.pipeline_id}|${s.stage_id}`, s]));
  data.ownerMap = new Map(data.owners.map((o) => [o.owner_id, o.name]));
  for (const d of data.deals) {
    const s = data.stageMap.get(`${d.pipeline_id}|${d.stage_id}`) || {};
    d._stage = s.stage_label || d.stage_id;
    d._order = s.display_order ?? 99;
    d._won = !!s.is_won;
    d._closed = !!s.is_closed;
    d._lost = d._closed && !d._won;
  }
}

// ---------------------------------------------------------------- filters
function pipelinesOf(kind) { return CFG.PIPELINES[kind]; }
function pipelineLabel(id) { return data.stages.find((s) => s.pipeline_id === id)?.pipeline_label || id; }

function fillFilters() {
  const predios = [...new Set(data.deals.map((d) => d.predio).filter(Boolean))].sort();
  $('f-predio').innerHTML = `<option value="">Todos</option>` + predios.map((p) => `<option>${esc(p)}</option>`).join('');

  const ownerIds = [...new Set(data.deals.map((d) => d.owner_id).filter(Boolean))];
  const owners = ownerIds.map((id) => [id, data.ownerMap.get(id) || id]).sort((a, b) => a[1].localeCompare(b[1]));
  $('f-owner').innerHTML = `<option value="">Todos</option>` + owners.map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('');
}

function filtered(kind) {
  const pipes = pipelinesOf(kind);
  const predio = $('f-predio').value;
  const owner = $('f-owner').value;
  return data.deals.filter((d) =>
    pipes.includes(d.pipeline_id) && (!predio || d.predio === predio) && (!owner || d.owner_id === owner));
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
const STEPS = [
  { key: 'application_at', label: 'Application' },
  { key: 'credito_at', label: 'Análise de crédito' },
  { key: 'elegivel_at', label: 'Elegível' },
  { key: 'reserva_at', label: 'Reserva' },
];
const median = (arr) => {
  if (!arr.length) return null;
  const v = [...arr].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

function renderReservas() {
  const deals = filtered('reservas');
  const { start, end, prevStart, prevEnd } = periodRange();
  const reached = (key, a, b) => deals.filter((d) => inRange(d[key], a, b));
  const now = STEPS.map((s) => reached(s.key, start, end));
  const prev = STEPS.map((s) => reached(s.key, prevStart, prevEnd));

  $('kpis-reservas').innerHTML = STEPS.map((s, i) => {
    const n = now[i].length;
    const diff = n - prev[i].length;
    const conv = i > 0 && now[i - 1].length ? `<div class="conv">${fmtPct(n / now[i - 1].length)} da etapa anterior</div>` : '<div class="conv">&nbsp;</div>';
    return `<div class="kpi"><div class="label">${esc(s.label)}</div><div class="value">${fmtInt(n)}</div>${conv}` +
      `<div class="delta ${diff > 0 ? 'up' : diff < 0 ? 'down' : ''}">${diff > 0 ? '▲' : diff < 0 ? '▼' : '■'} ${diff >= 0 ? '+' : ''}${diff} vs período anterior (${prev[i].length})</div></div>`;
  }).join('');

  // Coorte: applications criadas no período e até onde chegaram
  const cohort = now[0];
  const cohortCounts = STEPS.map((s) => cohort.filter((d) => d[s.key]).length);
  draw('c-res-funnel', {
    type: 'bar',
    data: { labels: STEPS.map((s) => s.label), datasets: [{ label: 'Leads', data: cohortCounts, ...bar(css('--series-1')) }] },
    options: baseOptions({
      indexAxis: 'y',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: {
        label: (it) => {
          const i = it.dataIndex;
          const ofPrev = i ? ` · ${fmtPct(cohortCounts[i] / cohortCounts[i - 1])} da etapa anterior` : '';
          return `${fmtInt(it.raw)} leads (${fmtPct(it.raw / cohortCounts[0])} das applications)${ofPrev}`;
        } } } },
      scales: {
        x: { beginAtZero: true, grid: { color: css('--grid') }, border: { display: false }, ticks: { color: css('--text-secondary'), precision: 0 } },
        y: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: css('--text-primary'), autoSkip: false,
          callback: (v, i) => [STEPS[i].label, `${fmtInt(cohortCounts[i])} · ${i ? fmtPct(cohortCounts[i] / cohortCounts[i - 1]) : '100%'}`] } },
      },
    }),
  });

  // Tempo mediano entre etapas (dias)
  const gaps = STEPS.slice(1).map((s, i) => {
    const from = STEPS[i].key;
    const days = now[i + 1].filter((d) => d[from]).map((d) => (new Date(d[s.key]) - new Date(d[from])) / DAY).filter((x) => x >= 0);
    return { label: `${STEPS[i].label} → ${s.label}`, v: median(days), n: days.length };
  });
  draw('c-res-tempo', {
    type: 'bar',
    data: { labels: gaps.map((g) => g.label), datasets: [{ label: 'Dias (mediana)', data: gaps.map((g) => g.v == null ? null : Math.round(g.v * 10) / 10), ...bar(css('--series-1')) }] },
    options: baseOptions({
      indexAxis: 'y',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (it) => `${it.raw.toLocaleString('pt-BR')} dias (mediana de ${gaps[it.dataIndex].n} leads)` } } },
      scales: {
        x: { beginAtZero: true, grid: { color: css('--grid') }, border: { display: false }, ticks: { color: css('--text-secondary') }, title: { display: true, text: 'dias', color: css('--text-secondary') } },
        y: { grid: { display: false }, border: { color: css('--axis') }, ticks: { color: css('--text-primary'), autoSkip: false } },
      },
    }),
  });

  // Por semana (segunda-feira como início), 4 séries em ordem fixa
  const weeks = [];
  const monday = startOfDay(new Date());
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  for (let i = 11; i >= 0; i--) weeks.push(new Date(monday.getTime() - i * 7 * DAY));
  draw('c-res-weekly', {
    type: 'bar',
    data: {
      labels: weeks.map((w) => w.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })),
      datasets: STEPS.map((s, i) => ({
        label: s.label,
        data: weeks.map((w) => reached(s.key, w, new Date(w.getTime() + 7 * DAY)).length),
        ...bar(css(`--series-${i + 1}`)), maxBarThickness: 14, borderWidth: { left: 2, right: 0 }, borderColor: css('--surface-1'),
      })),
    },
    options: baseOptions({
      plugins: { ...baseOptions().plugins, legend: { ...baseOptions().plugins.legend, display: true, position: 'top', align: 'start' },
        tooltip: { ...baseOptions().plugins.tooltip, callbacks: { title: (it) => `Semana de ${it[0].label}` } } },
    }),
  });

  // Pipeline quente
  const today = new Date();
  const hot = deals.filter((d) => !d._closed && !d.reserva_at && (d.credito_at || d.elegivel_at))
    .map((d) => ({ ...d, _since: d.stage_entered_at || d.elegivel_at || d.credito_at }))
    .sort((a, b) => (b.elegivel_at ? 1 : 0) - (a.elegivel_at ? 1 : 0) || new Date(a._since) - new Date(b._since));
  table('t-res-pipe', [
    { h: 'Lead', v: (d) => `<a href="${dealLink(d)}" target="_blank" rel="noopener">${esc(d.deal_name)}</a>` },
    { h: 'Etapa atual', v: (d) => esc(d._stage) },
    { h: 'Dias na etapa', num: true, v: (d) => { const n = Math.floor((today - new Date(d._since)) / DAY); return `<span class="pill ${n >= 7 ? 'urgent' : ''}">${n}</span>`; } },
    { h: 'Prédio', v: (d) => esc(d.predio || '—') },
    { h: 'Responsável', v: (d) => esc(data.ownerMap.get(d.owner_id) || '—') },
  ], hot.slice(0, 30), 'Ninguém em análise de crédito ou elegível agora.');
  $('t-res-pipe-count').textContent = hot.length > 30 ? `Mostrando 30 de ${hot.length} · elegíveis primeiro, mais antigos no topo` : `${hot.length} leads · elegíveis primeiro, mais antigos no topo`;

  const byPredio = new Map();
  for (const d of now[3]) byPredio.set(d.predio || 'Sem prédio', (byPredio.get(d.predio || 'Sem prédio') || 0) + 1);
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

// ---------------------------------------------------------------- app
function render() {
  $('tab-reservas').hidden = tab !== 'reservas';
  $('tab-renovacao').hidden = tab !== 'renovacao';
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  try {
    tab === 'reservas' ? renderReservas() : renderRenovacao();
  } catch (e) {
    console.error(e);
    showError('Erro ao montar o dashboard: ' + e.message);
  }
}

async function startApp() {
  $('login').hidden = true;
  $('app').hidden = false;
  try {
    data = await loadData();
  } catch (e) {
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
['f-period', 'f-predio', 'f-owner'].forEach((id) => $(id).addEventListener('change', render));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => data && render());

$('logout').addEventListener('click', async () => { if (db) await db.auth.signOut(); location.reload(); });

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('login-email').value.trim();
  const { error } = await db.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: true } });
  $('login-msg').textContent = error ? `Erro: ${error.message}` : 'Pronto! Confira seu e-mail e clique no link.';
});

if (DEMO) {
  startApp();
} else {
  db = createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
  const { data: { session } } = await db.auth.getSession();
  if (session) startApp(); else $('login').hidden = false;
  db.auth.onAuthStateChange((evt, s) => { if (evt === 'SIGNED_IN' && s && $('app').hidden) startApp(); });
}

// ---------------------------------------------------------------- demo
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
  for (let i = 0; i < 900; i++) {
    const created = now - rnd() * 170 * DAY;
    const d = { deal_id: String(1000 + i), pipeline_id: P.v, deal_name: `Lead ${1000 + i}`, owner_id: pick(owners).owner_id, predio: pick(predios), mensalidade: 2500 + Math.round(rnd() * 3500), created_at: iso(created) };
    let t = created + rnd() * 3 * DAY;
    let stage = rnd() < 0.55 ? 'h' : pick(['a', 'b', 'c', 'd']);
    if (rnd() < 0.45 && t < now) {
      d.has_application = true; d.application_at = iso(t); stage = rnd() < 0.4 ? 'h' : 'd';
      t += rnd() * 5 * DAY;
      if (rnd() < 0.55 && t < now) {
        d.credito_at = iso(t); stage = rnd() < 0.3 ? 'h' : 'e';
        t += rnd() * 6 * DAY;
        if (rnd() < 0.6 && t < now) {
          d.elegivel_at = iso(t); stage = 'f';
          t += rnd() * 8 * DAY;
          if (rnd() < 0.65 && t < now) { d.reserva_at = iso(t); stage = 'g'; d.closed_at = d.reserva_at; }
        }
      }
    }
    d.stage_id = stage;
    if (stage === 'h') d.closed_at = iso(Math.min(now, t + rnd() * 10 * DAY));
    d.stage_entered_at = d.reserva_at || d.elegivel_at || d.credito_at || d.application_at || d.created_at;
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

// Visitas da Visitown -> Supabase (tabela visitas).
// Roda no GitHub Actions (workflow "Sync Visitown"). Node 20+, sem dependências.
//
// Variáveis de ambiente:
//   VISITOWN_API_KEY        chave da API (secreta! só no GitHub Secrets)
//   SUPABASE_URL            https://xxxx.supabase.co
//   SUPABASE_SERVICE_KEY    service_role key
//   VT_DIAS                 opcional, quantos dias para trás buscar (padrão 14)
//   VT_MODO                 opcional: "gravar" (padrão) ou "conferir" (compara com o banco e não grava nada)
//
// O log do Actions é público: aqui só saem contagens. Nome, telefone, e-mail e CPF
// dos visitantes nunca são lidos para o banco nem escritos no log.
// A API não informa o custo: visitas que entram por aqui ficam com custo vazio.

const { VISITOWN_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
const API = process.env.VISITOWN_URL || 'https://api.visitown.live';
const DIAS = Math.min(730, Math.max(1, Number(process.env.VT_DIAS) || 14));
const CONFERIR = process.env.VT_MODO === 'conferir';
const DAY = 86400000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- tradução
const semAcento = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const nome = (v) => String(v || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  .map((p, i) => (i && /^(de|da|do|dos|das|e)$/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join(' ');

// "2026-12-29T18:00:00Z" -> "2026-12-29T15:00:00" (horário de São Paulo, como no export)
const spFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' });
const localSP = (d) => spFmt.format(new Date(d)).replace(' ', 'T');

// Mesma regra do visitown/preparar_csv.py: landing-campo-belo-204 -> Landing Campo Belo
export function predio(imovel) {
  if (!imovel || imovel.startsWith('http')) return null;
  let p = semAcento(imovel).split(/[^a-z0-9]+/).filter(Boolean);
  const fim = p.findIndex((x, i) => i && /^(\d|[a-h]\d{1,2}$)/.test(x));
  if (fim > 0) p = p.slice(0, fim);
  while (p.length > 1 && ['nr', 'r', 'ap', 'torre'].includes(p[p.length - 1])) p.pop();
  return p.map((x) => x.replace(/[a-z]+/g, (s) => s[0].toUpperCase() + s.slice(1))).join(' ') || null;
}

// A API manda o e-mail do consultor; o export, o nome. Procura entre os nomes que já estão no banco
// o único que contém todas as partes do e-mail (ana.silva@ -> "Ana Paula Silva").
export function consultorDe(email, nomes) {
  const partes = semAcento(String(email || '').split('@')[0]).split(/[^a-z]+/).filter(Boolean);
  if (!partes.length) return null;
  const achados = nomes.filter((n) => { const t = semAcento(n).split(' '); return partes.every((p) => t.includes(p)); });
  return achados.length === 1 ? achados[0] : nome(partes.join(' '));
}

const PERGUNTAS = {
  intencao: ['intencao de locacao', ['Muito Alta', 'Alta', 'Baixa', 'Nenhuma', 'Não Sei']],
  portaria: ['a portaria te liberou', ['Sim, sem problemas', 'Sim, mas houve dificuldade', 'Não']],
  senha: ['a senha informada funcionou', ['Sim, sem problemas', 'Sim, mas precisei solicitar uma nova', 'Não']],
  condicao: ['condicoes gerais do imovel', ['Excelente', 'Bom', 'Regular', 'Ruim', 'Péssimo']],
  faxina: ['a unidade precisa de faxina', ['Não', 'Sim, faxina leve', 'Sim, faxina pesada']],
  manutencao: ['a unidade precisa de manutencao', ['Não', 'Sim, manutenção leve', 'Sim, manutenção pesada']],
};
const chave = (v) => semAcento(v).replace(/[^a-z]+/g, ' ').trim();
let naoReconhecidas = 0;
// Só entram respostas de múltipla escolha conhecidas; texto livre fica de fora
export function formulario(resp) {
  const out = {};
  for (const [campo, [titulo, opcoes]] of Object.entries(PERGUNTAS)) {
    const item = (resp?.items || []).find((i) => chave(i.question?.title).startsWith(titulo) && i.answer);
    out[campo] = (item && opcoes.find((o) => chave(o) === chave(item.answer))) || null;
    if (item && !out[campo]) naoReconhecidas++;
  }
  return out;
}

// ---------------------------------------------------------------- acesso
async function visitown(path, attempt = 1, max = 5) {
  let res;
  try {
    res = await fetch(API + path, { headers: { apiKey: VISITOWN_API_KEY, 'X-Custom-Lang': 'pt', Accept: 'application/json' } });
  } catch (e) {
    if (attempt > max) throw new Error('Visitown fora do ar');
  }
  if (!res || (res.status === 429 && attempt <= 5) || (res.status >= 500 && attempt <= max)) {
    await sleep(1000 * 2 ** attempt);
    return visitown(path, attempt + 1, max);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`Visitown recusou a chave (${res.status}). Confira o secret VISITOWN_API_KEY.`);
  if (!res.ok) {
    // o log é público: só a mensagem técnica, sem e-mails nem números
    const { message } = await res.json().catch(() => ({}));
    const msg = String(message ?? '').replace(/\S+@\S+/g, '…').replace(/\d+/g, '#').slice(0, 150);
    throw Object.assign(new Error(`Visitown respondeu ${res.status} em ${path.split('?')[0].replace(/\/\d+$/, '/{id}')}: ${msg}`), { status: res.status });
  }
  return res.json();
}

async function supabase(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Supabase ${res.status} em ${method} visitas (código ${(await res.json().catch(() => ({}))).code || '?'})`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

// A documentação não diz quais parâmetros esta consulta aceita e alguns dão erro 500:
// tenta do mais completo ao mais simples e segue com o primeiro que funcionar.
const FORMAS = [(p) => `?pageIndex=${p}&pageSize=100`, (p) => `?pageIndex=${p}&pageSize=100&sort=scheduledAt&order=ASC`, (p) => (p ? `?pageIndex=${p}` : '')];
let forma = null;
async function paginaDoDia(dia, p) {
  const rota = `/integration/visit/by-date/${dia}`;
  if (forma != null) return visitown(rota + FORMAS[forma](p));
  let erro;
  for (let i = 0; i < FORMAS.length; i++) {
    try {
      const r = await visitown(rota + FORMAS[i](p), 1, 2);
      forma = i;
      return r;
    } catch (e) {
      if (!(e.status === 400 || e.status >= 500)) throw e;
      console.log(`Forma ${i + 1} de consulta não funcionou: ${e.message}`);
      erro = e;
    }
  }
  throw erro;
}

async function visitasDoDia(dia) {
  const out = new Map(); // sem ordenação garantida, uma visita pode repetir entre páginas
  for (let p = 0, lidas = 0; p < 50; p++) {
    const { data, pagination } = await paginaDoDia(dia, p);
    const antes = out.size;
    for (const v of data || []) out.set(v.id, v);
    lidas += data?.length || 0;
    if (!data?.length || out.size === antes || (pagination?.length != null && lidas >= pagination.length)) break;
  }
  return [...out.values()];
}

async function visitasNoBanco() {
  const out = [];
  for (;;) {
    const rows = await supabase(`visitas?select=id,agendada_para,status,imovel,motivo,consultor,intencao,portaria,senha,condicao,faxina,manutencao&order=id&limit=1000&offset=${out.length}`);
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

// ---------------------------------------------------------------- principal
async function main() {
  if (!VISITOWN_API_KEY) {
    console.log('::notice::Falta o secret VISITOWN_API_KEY: nada foi feito.');
    return;
  }
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY']) if (!process.env[k]) throw new Error(`Falta a variável ${k}`);

  const banco = await visitasNoBanco();
  const porId = new Map(banco.map((v) => [v.id, v]));
  const nomes = [...new Set(banco.map((v) => v.consultor).filter(Boolean))];

  const api = new Map();
  for (let i = DIAS; i >= 0; i--) {
    for (const v of await visitasDoDia(localSP(Date.now() - i * DAY).slice(0, 10))) api.set(v.id, v);
  }

  const linhas = [], remarcadas = [];
  let abertas = 0, fora = 0;
  for (const v of api.values()) {
    if (!['finished', 'canceled'].includes(v.status)) { abertas++; continue; }
    // visita remarcada vira outra visita; o export só traz a nova
    if (v.status === 'canceled' && v.rescheduleToVisitId) { remarcadas.push(v.id); continue; }
    const motivo = v.status === 'canceled' ? v.cancelReason?.name || null : null;
    if (String(v.visitType).startsWith('INSPECTION') || motivo === 'Visita de teste' || semAcento(v.propertyCode).includes('teste')) { fora++; continue; }
    linhas.push({
      id: v.id, agendada_para: localSP(v.scheduledAt), status: v.status === 'finished' ? 'Realizada' : 'Cancelada',
      natureza: v.visitType === 'REMOTE' ? 'Videochamada' : 'Presencial', motivo,
      consultor: consultorDe(v.responsibleUserEmail, nomes), demonstrador: nome(v.agentName) || null,
      imovel: v.propertyCode || null, predio: predio(v.propertyCode), importada_em: new Date().toISOString(),
    });
  }
  console.log(`Visitown, últimos ${DIAS} dias: ${api.size} visitas · ${linhas.length} concluídas ou canceladas · ${abertas} em aberto · ${remarcadas.length} remarcadas · ${fora} de teste ou vistoria`);

  // Confere com o que já está no banco antes de gravar (fuso, status e imóvel têm que bater)
  const comuns = linhas.filter((l) => porId.has(l.id));
  const iguais = (f) => comuns.filter((l) => f(l, porId.get(l.id))).length;
  const bate = {
    horário: iguais((a, b) => a.agendada_para === String(b.agendada_para).slice(0, 19)),
    status: iguais((a, b) => a.status === b.status),
    imóvel: iguais((a, b) => a.imovel === b.imovel),
    motivo: iguais((a, b) => (a.motivo || null) === (b.motivo || null)),
    consultor: iguais((a, b) => a.consultor === b.consultor),
  };
  console.log(`Já no banco: ${comuns.length}. Iguais em ${Object.entries(bate).map(([k, n]) => `${k} ${n}`).join(' · ')}`);

  // Formulário do demonstrador: só vem na consulta por visita
  const semForm = linhas.filter((l) => l.status === 'Realizada' && !porId.get(l.id)?.intencao);
  const pedir = CONFERIR ? comuns.filter((l) => porId.get(l.id).intencao).slice(-20) : semForm;
  const forms = new Map();
  for (const l of pedir) {
    const { data } = await visitown(`/integration/visit/${l.id}`);
    const f = formulario(data?.agentEvaluationFormResponse);
    if (Object.values(f).some(Boolean)) forms.set(l.id, f);
  }
  if (naoReconhecidas) console.log(`::warning::${naoReconhecidas} respostas do formulário com opção desconhecida ficaram vazias.`);

  if (CONFERIR) {
    const ok = [...forms].filter(([id, f]) => Object.keys(PERGUNTAS).every((c) => (f[c] || null) === (porId.get(id)[c] || null))).length;
    console.log(`Formulários conferidos: ${pedir.length} · com resposta na API: ${forms.size} · iguais ao banco: ${ok}`);
    console.log(`Entrariam ${linhas.length - comuns.length} visitas novas. Nada foi gravado (modo conferir).`);
    return;
  }
  if (comuns.length >= 5) {
    for (const k of ['horário', 'status', 'imóvel']) {
      if (bate[k] / comuns.length < 0.8) throw new Error(`Só ${bate[k]} de ${comuns.length} visitas batem em ${k}. Nada foi gravado.`);
    }
  }

  // Dois lotes: quem não tem formulário novo não pode apagar o que já está salvo
  const lotes = [linhas.filter((l) => !forms.has(l.id)), linhas.filter((l) => forms.has(l.id)).map((l) => ({ ...l, ...forms.get(l.id) }))];
  for (const lote of lotes) {
    for (let i = 0; i < lote.length; i += 500) {
      await supabase('visitas?on_conflict=id', { method: 'POST', body: lote.slice(i, i + 500), prefer: 'resolution=merge-duplicates,return=minimal' });
    }
  }
  const apagar = remarcadas.filter((id) => porId.has(id));
  if (apagar.length) await supabase(`visitas?id=in.(${apagar.join(',')})`, { method: 'DELETE', prefer: 'return=minimal' });
  console.log(`OK: ${linhas.length - comuns.length} novas · ${comuns.length} atualizadas · ${forms.size} formulários · ${apagar.length} remarcadas retiradas`);
}

if (process.argv[1] && import.meta.url.endsWith('/visitown.mjs') && process.argv[1].endsWith('visitown.mjs')) {
  main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
}

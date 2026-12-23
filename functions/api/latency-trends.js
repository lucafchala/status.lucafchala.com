// Tendência de tempo de resposta por serviço.
//
// O dashboard mostra a latência do instante em que a varredura rodou. Isso
// responde "está lento agora?", mas não responde a pergunta que costuma vir
// antes de um incidente: "está ficando lento?". Um serviço que saiu de 300ms
// para 1800ms continua verde — lentidão não é queda (LENTO_GRAVE_MS) — e
// mesmo assim é o aviso mais antecipado que existe de que algo vai quebrar.
//
// Nada aqui faz medição nova: `rt` já é medido em probePrimary() a cada
// varredura e simplesmente era descartado depois de virar texto na tela. Este
// módulo só o guarda.
//
// ORÇAMENTO DE ESCRITA — a restrição que define o desenho:
// as escritas em KV são o recurso mais apertado (1 mi/mês no Workers Paid; 1000/dia se a conta
// voltar ao gratuito; compartilhado com o site de fotos), e varredura acontece a cada disparo do
// cron (10 min, nominal) e a cada pedido de visitante que erra o cache. Gravar
// a cada varredura custaria de 144 a milhares de escritas/dia para uma série
// temporal que ninguém olha nesse detalhe. Por isso a amostra é gravada no
// máximo a cada ~30 minutos: ~48 escritas/dia (~5% da cota) e ainda assim 96
// pontos por janela de 48h, de sobra para enxergar tendência.

export const LATENCY_KEY = 'latency';
export const LATENCY_WINDOW_MS = 48 * 3600_000; // mesma janela do histórico
export const LATENCY_INTERVAL_MS = 30 * 60_000; // cadência mínima entre gravações
export const LATENCY_MAX = 96;                  // 48h ÷ 30min — limita o tamanho do valor

// Recorta por janela e por quantidade, mais novo primeiro. Exportado para que o
// escritor (em /api/status) e o leitor (aqui) nunca discordem sobre o formato.
// Amostra com carimbo no futuro (além de um minuto de folga de relógio) sai:
// ela ficaria no topo da série até o relógio alcançá-la, e shouldSample leria
// "a última amostra é nova" durante todo esse tempo — nenhuma amostra nova
// entraria.
export const LATENCY_FUTURE_SKEW_MS = 60_000;
export function trimLatency(entries, now = Date.now()) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((e) => e && typeof e.at === 'string' && e.rt && typeof e.rt === 'object')
    .filter((e) => {
      const t = new Date(e.at).getTime();
      return Number.isFinite(t) && now - t <= LATENCY_WINDOW_MS && t - now <= LATENCY_FUTURE_SKEW_MS;
    })
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, LATENCY_MAX);
}

// `estrito` é para quem vai gravar por cima: leitura que falhou não é série
// vazia, e tratá-la assim trocava as 48 h por uma amostra só.
export async function readLatency(KV, { estrito = false } = {}) {
  if (!KV) return [];
  try {
    const raw = await KV.get(LATENCY_KEY);
    return trimLatency(raw ? JSON.parse(raw) : []);
  } catch (e) {
    if (estrito && !(e instanceof SyntaxError)) throw e;
    // Um valor corrompido não pode derrubar o endpoint junto: série vazia lê
    // como "ainda não há amostras", que é a interpretação segura.
    return [];
  }
}

// Decide pela IDADE da amostra mais nova, não pelo relógio.
//
// A versão anterior amostrava quando a varredura caía nos 5 primeiros minutos
// de cada meia hora — `(now % 30min) < 5min` —, o que só funciona se houver
// exatamente UMA varredura por janela de 5 min. Em produção nunca houve:
//   • o cron do GitHub, prometido a cada 10 min, rodava a cada ~3 h e quase
//     nunca caía na janela: 3 amostras em 48 h no lugar de 96;
//   • com o painel aberto (uma varredura por minuto), caíam CINCO por janela,
//     e cada uma gravava: ~240 escritas/dia no lugar de 48.
// Olhar a série custa a leitura de KV que a gravação já fazia, e dá as duas
// garantias de uma vez: nunca mais de uma amostra por intervalo, e nunca uma
// janela perdida porque a varredura atrasou.
//
// A folga absorve o atraso normal entre disparos: com o cron a cada 10 min,
// a terceira varredura depois de uma amostra acontece com a amostra "quase"
// 30 min velha, e sem folga a cadência escorregaria para 40 min. Um minuto
// basta para o atraso de segundos de um cron, e põe o pior caso (varredura a
// cada minuto, painel aberto) em uma amostra a cada 29 min: no máximo 50/dia.
export const LATENCY_SLACK_MS = 60_000;
export function shouldSample(series, now = Date.now()) {
  // `series` chega de trimLatency: mais nova primeiro, sem carimbo no futuro.
  const newest = Array.isArray(series) && series[0] ? new Date(series[0].at).getTime() : NaN;
  if (!Number.isFinite(newest)) return true; // série vazia: primeira amostra
  return now - newest >= LATENCY_INTERVAL_MS - LATENCY_SLACK_MS;
}

// Monta a amostra a partir dos serviços da varredura. Só entra quem tem `rt`
// numérico: um serviço que caiu por erro de rede tem tempo de resposta que mede
// o timeout, não o serviço, e poluiria a mediana com o valor do nosso próprio
// limite em vez do desempenho real.
export function buildSample(services, now = Date.now()) {
  const rt = {};
  for (const s of services) {
    if (s && typeof s.rt === 'number' && Number.isFinite(s.rt) && s.rt >= 0 && s.status !== 'down') {
      rt[s.name] = Math.round(s.rt);
    }
  }
  return Object.keys(rt).length ? { at: new Date(now).toISOString(), rt } : null;
}

// Percentil por interpolação do índice mais próximo. Com ~96 amostras não
// compensa nada mais sofisticado.
function percentile(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

// Compara a metade mais recente da janela com a mais antiga. É o que transforma
// a série num sinal acionável: não "quanto está", mas "para onde está indo".
function trendOf(recent, older) {
  if (!recent.length || !older.length) return { direction: 'sem dados', deltaPct: null };
  const a = percentile(recent.slice().sort((x, y) => x - y), 0.5);
  const b = percentile(older.slice().sort((x, y) => x - y), 0.5);
  if (!b) return { direction: 'sem dados', deltaPct: null };
  const deltaPct = Math.round(((a - b) / b) * 100);
  // ±15% absorve o ruído normal de rede entre varreduras; abaixo disso, chamar
  // de tendência seria inventar sinal onde só há variação.
  const direction = deltaPct > 15 ? 'piorando' : deltaPct < -15 ? 'melhorando' : 'estável';
  return { direction, deltaPct };
}

export function summarize(entries) {
  const byService = new Map();
  // entries vem mais novo primeiro; preserva essa ordem por serviço para que a
  // divisão recente/antigo abaixo continue significando o que diz.
  for (const e of entries) {
    for (const [name, ms] of Object.entries(e.rt)) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) continue;
      if (!byService.has(name)) byService.set(name, []);
      byService.get(name).push(ms);
    }
  }

  const out = {};
  for (const [name, series] of byService) {
    const sorted = series.slice().sort((a, b) => a - b);
    const half = Math.floor(series.length / 2);
    out[name] = {
      samples: series.length,
      last: series[0],
      min: sorted[0],
      max: sorted[sorted.length - 1],
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      p99: percentile(sorted, 0.99),
      // Precisa de duas metades povoadas para comparar; com menos de 4 amostras
      // qualquer "tendência" seria ruído com aparência de dado.
      trend: series.length >= 4
        ? trendOf(series.slice(0, half), series.slice(half))
        : { direction: 'sem dados', deltaPct: null },
    };
  }
  return out;
}

// Usada também pelo /api/painel. Devolve o objeto, não a Response.
export async function resumoLatencia(KV) {
  if (!KV) {
    return {
      available: false,
      detail: 'armazenamento não configurado — latência não é registrada',
      entries: [], services: {}, checkedAt: new Date().toISOString(),
    };
  }

  return resumoDeEntradas(await readLatency(KV), LATENCY_INTERVAL_MS / 60_000);
}

// Resumo a partir de uma série já lida — do KV (uma amostra a cada 30 min) ou
// do D1 (uma por varredura, retrato.lerSerie). `intervalMinutes` null quer
// dizer "uma por varredura".
export function resumoDeEntradas(entries, intervalMinutes) {
  const services = summarize(entries);

  // Quem está piorando vem primeiro: é a lista que serve para agir.
  const worsening = Object.entries(services)
    .filter(([, v]) => v.trend.direction === 'piorando')
    .map(([name, v]) => ({ name, deltaPct: v.trend.deltaPct, p50: v.p50 }))
    .sort((a, b) => b.deltaPct - a.deltaPct);

  return {
    available: true,
    windowHours: LATENCY_WINDOW_MS / 3600_000,
    intervalMinutes,
    samples: entries.length,
    services,
    worsening,
    // A série crua acompanha para o dashboard poder desenhar sparkline sem uma
    // segunda ida ao servidor.
    entries,
    checkedAt: new Date().toISOString(),
  };
}

export async function onRequestGet(context) {
  return json(await resumoLatencia(context.env.STATUS_KV));
}

function json(data) {
  return new Response(JSON.stringify(data), {
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      // A série só muda a cada 30 min; cache de borda mais longo que o do
      // /api/status, que reflete estado instantâneo.
      'Cache-Control': 'public, max-age=0, s-maxage=120',
    },
  });
}

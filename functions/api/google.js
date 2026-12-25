// O que o Google diz de cada site na Navegação segura (a tela vermelha do Chrome).
//
// Em 21/12/2026 ele marcou o entrenos2026.com como enganoso e não mandou e-mail
// nenhum: só se soube quatro dias depois, abrindo o Search Console. Aqui a pergunta
// é feita ao relatório público (transparencyreport.google.com), que não tem
// documentação e limita por IP. Por isso:
//   • um domínio por vez, a cada 2 h (cada um é visto umas 4 vezes por dia), com o
//     resultado guardado no D1: 12 gravações por dia, nenhuma no KV;
//   • o que não dá para ler (a página "você é um robô?", um formato novo) é
//     `unknown`: vale o último estado conhecido, como nas linhas de cota e TLS.
//
// As linhas vão só para o NOTIFY_TO e nunca para o histórico, que é público.

import { lerEstado, gravarEstado } from './retrato.js';

export const PREFIXO_GOOGLE = 'Google · ';
export const DOMINIOS = ['entrenos2026.com', 'fotos.lucafchala.com', 'lucafchala.com'];
const CHAVE = 'google_seguro';
const INTERVALO_MS = 2 * 3600_000;
const RELATORIO = 'https://transparencyreport.google.com';

// `)]}'` e depois [["sb.ssr", situação, marca, marca, engana, marca, marca, data, site, …]].
// Situação: 1 = nada perigoso, 2 = o site é perigoso, 3 = algumas páginas são. Qualquer
// outra (sem dados, por exemplo) não diz nada: null.
export function leRelatorio(texto) {
  let linha;
  try { [linha] = JSON.parse(String(texto).replace(/^\)\]\}'\s*/, '')); } catch { return null; }
  if (!Array.isArray(linha) || linha[0] !== 'sb.ssr') return null;
  const situacao = linha[1];
  if (situacao === 1) return { status: 'up' };
  if (situacao !== 2 && situacao !== 3) return null;
  const todo = situacao === 2;
  const marca = linha[4] ? `${todo ? 'enganoso' : 'enganosas'} (pedir dado pessoal ou empurrar programa)` : (todo ? 'perigoso' : 'perigosas');
  return {
    status: todo ? 'down' : 'degraded',
    problema: `o Google marcou ${todo ? 'o site inteiro' : 'algumas páginas deste site'} como ${marca}. Veja "Problemas de segurança" no Search Console`,
  };
}

async function consulta(site) {
  // `manual`: acima do limite, o Google redireciona para a página do robô.
  const r = await fetch(`${RELATORIO}/transparencyreport/api/v3/safebrowsing/status?site=${encodeURIComponent(site)}`, {
    redirect: 'manual', signal: AbortSignal.timeout(6000),
  });
  const texto = await r.text();
  return r.status === 200 ? leRelatorio(texto) : null;
}

export async function googleEntries(DB) {
  // Sem o D1 não há onde guardar o ritmo sem gastar KV.
  if (!DB) return [];
  let memo = {};
  try {
    const cru = await lerEstado(DB, null, CHAVE);
    try { memo = JSON.parse(cru || '{}') || {}; } catch { memo = {}; }
    if (Date.now() - (memo.em || 0) >= INTERVALO_MS) {
      const n = Number(memo.n) || 0;
      const site = DOMINIOS[n % DOMINIOS.length];
      const lido = await consulta(site).catch(() => null);
      memo = { em: Date.now(), n: n + 1, sites: { ...memo.sites, ...(lido && { [site]: lido }) } };
      await gravarEstado(DB, null, CHAVE, JSON.stringify(memo));
    }
  } catch (e) {
    console.error('google: estado da consulta', e);
  }
  return DOMINIOS.map((site) => {
    const lido = memo.sites?.[site];
    return {
      name: PREFIXO_GOOGLE + site,
      status: lido?.status || 'unknown',
      url: `${RELATORIO}/safe-browsing/search?url=${site}`,
      problems: lido?.problema ? [lido.problema] : [],
      ownerOnly: true,
      quiesceOnRecovery: false,
    };
  });
}

// O alerta de "site enganoso" do Google (functions/api/google.js). Ele fica dias sem
// ninguém saber se a consulta falhar calada, e não pode virar recado público.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { leRelatorio, googleEntries, DOMINIOS } = await import('../functions/api/google.js');
const status = await import('../functions/api/status.js');
const { HISTORY_KEY } = await import('../functions/api/status-history.js');
const { d1Sqlite } = await import('./d1.mjs');

const resposta = (situacao, engana = false, site = 'entrenos2026.com') => `)]}'\n[["sb.ssr",${situacao},false,false,${engana},false,false,1797893949879,"${site}",false]]`;
const HORA = 3600_000;
const ORIGIN = 'https://status.lucafchala.com';
const realNow = Date.now;
const realFetch = globalThis.fetch;
let clock = 0;
beforeEach(() => { clock = new Date('2026-12-25T12:00:00Z').getTime(); Date.now = () => clock; });
afterEach(() => { Date.now = realNow; globalThis.fetch = realFetch; });

function fakeKV(initial = {}) {
  const store = new Map(Object.entries(initial)); const escritas = [];
  return { async get(k) { return store.has(k) ? store.get(k) : null; }, async put(k, v) { escritas.push(k); store.set(k, v); }, async delete(k) { store.delete(k); }, escritas, _store: store };
}

/** `google(site)` devolve [status HTTP, corpo]; anota as consultas e os e-mails. */
function mundo(google) {
  const consultas = []; const lotes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.startsWith('https://transparencyreport.google.com/')) {
      assert.equal(init.redirect, 'manual');
      const site = new URL(url).searchParams.get('site'); consultas.push(site);
      const [st, corpo] = google(site);
      return new Response(corpo, { status: st, headers: st === 302 ? { Location: 'https://www.google.com/sorry/index' } : {} });
    }
    if (url.endsWith('/api/quota-stats')) return Response.json({ configured: false });
    if (url === 'https://api.resend.com/emails/batch') { lotes.push(JSON.parse(init.body)); return new Response('{}'); }
    return new Response('{}');
  };
  return { consultas, lotes };
}

describe('a leitura do relatório', () => {
  test('nada perigoso, algumas páginas, o site inteiro', () => {
    assert.deepEqual(leRelatorio(resposta(1)), { status: 'up' });
    assert.equal(leRelatorio(resposta(3, true)).status, 'degraded');
    assert.match(leRelatorio(resposta(3, true)).problema, /algumas páginas deste site como enganosas/);
    assert.equal(leRelatorio(resposta(2)).status, 'down');
    assert.match(leRelatorio(resposta(2)).problema, /o site inteiro como perigoso\./);
  });

  test('sem dados, a página do robô e formato novo não dizem nada', () => {
    for (const t of [resposta(6), '<HTML><TITLE>302 Moved</TITLE>', '', '{}', ')]}\'\n[]', ')]}\'\n[["outro",1]]']) assert.equal(leRelatorio(t), null, t);
  });
});

describe('o ritmo', () => {
  test('um domínio por vez, a cada 2 h, sem escrever no KV', async () => {
    const DB = d1Sqlite(); const m = mundo((s) => [200, resposta(1, false, s)]);
    for (let i = 0; i < 37; i++) { await googleEntries(DB); clock += 10 * 60_000; }
    assert.deepEqual(m.consultas, [...DOMINIOS, DOMINIOS[0]], '6 h de varreduras de 10 min');
    assert.deepEqual((await googleEntries(DB)).map((l) => l.status), ['up', 'up', 'up']);
  });

  test('recusado, guarda o último estado e só tenta de novo na vez seguinte', async () => {
    const DB = d1Sqlite(); let recusa = false;
    const m = mundo((s) => (recusa ? [302, '<HTML>'] : [200, resposta(3, true, s)]));
    assert.equal((await googleEntries(DB))[0].status, 'degraded');
    recusa = true;
    for (let i = 0; i < 3; i++) { clock += 2 * HORA; await googleEntries(DB); }
    assert.equal(m.consultas.length, 4);
    const linhas = await googleEntries(DB);
    assert.equal(linhas[0].status, 'degraded', 'o que se sabia continua valendo');
    assert.equal(linhas[1].status, 'unknown', 'nunca lido não é verde');
  });

  test('sem D1, nada: o KV não paga por isto', async () => {
    const m = mundo(() => [200, resposta(1)]);
    assert.deepEqual(await googleEntries(null), []);
    assert.equal(m.consultas.length, 0);
  });
});

describe('o aviso', () => {
  const svc = [{ name: 'Paste', status: 'up', rt: 100, url: 'https://paste.lucafchala.com', problems: [] }];
  const historicoDe = async (DB) => (await DB.prepare('SELECT valor FROM estado WHERE chave = ?').bind(HISTORY_KEY).first())?.valor || '';

  test('marcado e desmarcado: um e-mail cada, só para o dono, e nada no histórico público', async () => {
    const DB = d1Sqlite(); let marcado = true;
    const m = mundo((s) => [200, resposta(marcado && s === DOMINIOS[0] ? 3 : 1, marcado, s)]);
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'up' }), subscribers: JSON.stringify(['outra@x.co']) });
    const varre = () => status.detectAndNotify({ STATUS_KV: kv, RESEND_API_KEY: 'k', NOTIFY_TO: 'dono@x.co' }, svc, ORIGIN, { DB });
    await varre();
    clock += 10 * 60_000; await varre();
    assert.equal(m.lotes.length, 1);
    assert.deepEqual(m.lotes[0].map((e) => e.to[0]), ['dono@x.co']);
    assert.match(JSON.stringify(m.lotes[0]), /entrenos2026\.com/);
    marcado = false;
    for (let i = 0; i < 3; i++) { clock += 2 * HORA; await varre(); }
    assert.equal(m.lotes.length, 2);
    assert.match(m.lotes[1][0].subject, /RECUPERADO/);
    assert.deepEqual(m.lotes[1].map((e) => e.to[0]), ['dono@x.co']);
    // Controle: um serviço que cai entra no histórico; o Google, nunca.
    await status.detectAndNotify({ STATUS_KV: kv }, [{ ...svc[0], status: 'down', problems: ['caiu'] }], ORIGIN, { DB });
    assert.match(await historicoDe(DB), /Paste/);
    assert.doesNotMatch(await historicoDe(DB), /Google ·/, 'o histórico aparece na página');
  });
});

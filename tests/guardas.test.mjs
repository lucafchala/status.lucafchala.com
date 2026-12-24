// Regras que nenhuma suíte prendia (24/12/2026): uma revisão estragou o código
// de propósito, uma linha por vez, e estas passavam com tudo verde. Quase todas
// decidem quem recebe um e-mail de alerta, quantas vezes, e o que ele diz —
// nada disso aparece em tela quando quebra.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const status = await import('../functions/api/status.js');
const subscribe = await import('../functions/api/subscribe.js');
const confirm = await import('../functions/api/confirm.js');
const unsubscribe = await import('../functions/api/unsubscribe.js');
const healthz = await import('../functions/api/healthz.js');
const destaque = await import('../functions/api/destaque.js');
const { montarResumo } = await import('../functions/api/resumo.js');
const { gravarVarredura } = await import('../functions/api/retrato.js');
const { d1Sqlite } = await import('./d1.mjs');

const ORIGIN = 'https://status.lucafchala.com';
const HORA = 3600_000;

/** KV em memória; `recusa(chave)` faz o put lançar, `opcoes` guarda o TTL pedido. */
function fakeKV(inicial = {}, recusa = () => false) {
  const store = new Map(Object.entries(inicial));
  const opcoes = new Map();
  return {
    store, opcoes,
    async get(k) { return store.get(k) ?? null; },
    async put(k, v, o) { if (recusa(k)) throw new Error('KV: cota do dia'); store.set(k, v); opcoes.set(k, o); },
    async delete(k) { store.delete(k); },
  };
}

const real = { now: Date.now, fetch: globalThis.fetch, erro: console.error, caches: globalThis.caches };
let clock;
beforeEach(() => { clock = Date.parse('2026-12-24T12:00:00Z'); Date.now = () => clock; console.error = () => {}; });
afterEach(() => { Date.now = real.now; globalThis.fetch = real.fetch; console.error = real.erro; globalThis.caches = real.caches; });

const ENV = (kv, extra = {}) => ({ STATUS_KV: kv, RESEND_API_KEY: 'k', NOTIFY_TO: 'dono@x.co', ...extra });
const svc = (name, st, problems = st === 'up' ? [] : ['caiu']) => ({ name, status: st, rt: 200, url: `https://${name.toLowerCase()}.lucafchala.com`, problems });

function correio({ quota = { configured: false }, aceita = () => true } = {}) {
  const lotes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.endsWith('/api/quota-stats')) { const q = typeof quota === 'function' ? quota() : quota; return q ? Response.json(q) : new Response('x', { status: 500 }); }
    if (url === 'https://api.resend.com/emails/batch') {
      const lote = JSON.parse(init.body);
      if (!aceita(lote)) return new Response('não', { status: 429 });
      lotes.push(lote);
    }
    return new Response('{}');
  };
  return lotes;
}
const passo = (env, linhas, min = 10) => { clock += min * 60_000; return status.detectAndNotify(env, linhas, ORIGIN); };

describe('alertas: quem recebe, quantas vezes', () => {
  test('KV que recusa toda escrita: a mesma queda não vira um e-mail por varredura', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ SemCota: 'up' }) }, () => true);
    const lotes = correio();
    // Mais de uma hora, para o cooldown em memória não ser o que segura.
    for (let i = 0; i < 9; i++) await passo(ENV(kv), [svc('SemCota', 'down')]);
    assert.equal(lotes.length, 1);
    // Com o KV de volta, o estado certo é gravado e o espelho sai de cena.
    kv.put = async (k, v) => { kv.store.set(k, v); };
    await passo(ENV(kv), [svc('SemCota', 'down')]);
    assert.equal(JSON.parse(kv.store.get('last_status')).SemCota, 'down');
  });

  test('cooldown que o KV não gravou vale em memória: cair de novo na mesma hora espera', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ SemTrava: 'up' }) }, (k) => k.startsWith('notify_sent:'));
    const lotes = correio();
    for (const st of ['down', 'up', 'down']) await passo(ENV(kv), [svc('SemTrava', st)]);
    assert.equal(lotes.length, 2);
  });

  test('o cooldown vence em uma hora', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Prazo: 'up' }) });
    correio();
    await passo(ENV(kv), [svc('Prazo', 'down')]);
    assert.equal(kv.opcoes.get('notify_sent:Prazo:down').expirationTtl, 3600, 'sem prazo, o serviço nunca mais alertaria');
  });

  test('ALERT_MIN_SEVERITY=critico cala o que é menos que fora do ar', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Piso: 'up' }) });
    const lotes = correio();
    const env = ENV(kv, { ALERT_MIN_SEVERITY: 'critico' });
    await passo(env, [svc('Piso', 'degraded')]);
    assert.equal(lotes.length, 0);
    await passo(env, [svc('Piso', 'down')]);
    assert.equal(lotes.length, 1);
  });

  test('cota que zera na virada do mês não é anunciada como recuperação', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Base: 'up', 'cota · KV': 'degraded' }) });
    const lotes = correio({ quota: { configured: true, quotas: [{ label: 'KV', status: 'up', pct: 0 }], certs: [] } });
    await passo(ENV(kv), [svc('Base', 'up')]);
    assert.equal(lotes.length, 0);
    assert.equal(JSON.parse(kv.store.get('last_status'))['cota · KV'], 'up', 'mas o estado novo fica, para a próxima alertar');
  });

  test('queda adiada que já passou não sai como CRÍTICO, mesmo sem transição nesta varredura', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Passou: 'up' }), alert_adiado: JSON.stringify([{ name: 'Passou', from: 'up', to: 'down', severity: 'critico', avisado: 'up' }]) });
    const lotes = correio();
    await passo(ENV(kv), [svc('Passou', 'up')]);
    assert.equal(lotes.length, 0);
    assert.equal(kv.store.get('alert_adiado'), '[]');
  });

  test('item da fila sem destinatário certo respeita o cooldown', async () => {
    const kv = fakeKV({
      last_status: JSON.stringify({ Repete: 'down' }), 'notify_sent:Repete:down': '1',
      alert_pending: JSON.stringify([{ name: 'Repete', from: 'up', to: 'down', severity: 'critico', attempts: 1 }]),
    });
    const lotes = correio();
    await passo(ENV(kv), [svc('Repete', 'down')]);
    assert.equal(lotes.length, 0);
  });

  test('um envio recusado não derruba da fila quem só esperava leitura', async () => {
    const espera = { name: 'cota · D1', from: 'up', to: 'down', severity: 'critico', ownerOnly: true, attempts: 1, dest: ['dono@x.co'] };
    const kv = fakeKV({ last_status: JSON.stringify({ Outro: 'up', 'cota · D1': 'down' }), alert_pending: JSON.stringify([espera]) });
    correio({ quota: () => null, aceita: () => false });
    await passo(ENV(kv), [svc('Outro', 'down')]);
    assert.deepEqual(JSON.parse(kv.store.get('alert_pending')).map((c) => c.name).sort(), ['Outro', 'cota · D1']);
  });

  test('lista de inscritos que não é lista: o dono é avisado do mesmo jeito', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Torta: 'up' }), subscribers: '{}' });
    const lotes = correio();
    await passo(ENV(kv), [svc('Torta', 'down')]);
    assert.deepEqual(lotes.flat().map((m) => m.to[0]), ['dono@x.co']);
  });

  test('o motivo da falha entra no e-mail como texto, nunca como HTML', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Html: 'up' }) });
    const lotes = correio();
    await passo(ENV(kv), [svc('Html', 'down', ['<img src=x onerror=alert(1)>'])]);
    assert.doesNotMatch(lotes[0][0].html, /<img/);
    assert.match(lotes[0][0].html, /&lt;img/);
  });
});

describe('sondas', () => {
  const cheia = `Marca ${'x'.repeat(300)}`;

  test('página em branco com 200 não é "no ar"', async () => {
    globalThis.fetch = async () => new Response('<html></html>');
    assert.equal((await status.probePrimary('https://x.co')).status, 'degraded');
  });

  test('um soluço de rede é tentado de novo; dois seguidos são queda', async () => {
    let n = 0;
    globalThis.fetch = async () => { if (n++ === 0) throw new TypeError('conexão recusada'); return new Response(cheia); };
    assert.equal((await status.probePrimary('https://x.co', 'Marca')).status, 'up');
    globalThis.fetch = async () => { throw new TypeError('conexão recusada'); };
    assert.equal((await status.probePrimary('https://x.co', 'Marca')).status, 'down');
  });

  test('Access: só o domínio da Cloudflare vale, não um que só contém o nome', () => {
    const para = (loc) => status.avaliarAcesso(new Response(null, { status: 302, headers: { location: loc } }), 'https://fotos.lucafchala.com/dashboard').status;
    assert.equal(para('https://time.cloudflareaccess.com/cdn-cgi/access/login/x'), 'up');
    assert.equal(para('https://time.cloudflareaccess.com.exemplo.net/cdn-cgi/access/login/x'), 'degraded');
  });

  test('Access: a sonda não segue o redirecionamento', async () => {
    let modo;
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input?.url || input);
      if (url === 'https://fotos.lucafchala.com/dashboard') { modo = init.redirect; return new Response(null, { status: 302, headers: { location: 'https://time.cloudflareaccess.com/cdn-cgi/access/login/x' } }); }
      return new Response(cheia);
    };
    await status.varrer({});
    assert.equal(modo, 'manual');
  });

  test('erro nosso ao ler o vigia do homelab é "sem dados", não uma falha dele', async () => {
    const h = status.SERVICES.find((x) => x.vigia), vigia = h.vigia;
    globalThis.fetch = async () => new Response(cheia);
    h.vigia = async () => { throw new Error('erro nosso'); };
    try {
      const linha = (await status.varrer({})).services.find((x) => x.name === h.name);
      assert.equal(linha.status, 'unknown');
      assert.deepEqual(linha.problems, []);
    } finally { h.vigia = vigia; }
  });
});

describe('/api/status sem D1: o público não multiplica varreduras', () => {
  test('o cache responde primeiro, e sem cache vale o piso de 20 s', async () => {
    let sondas = 0, guardada = null;
    globalThis.caches = { default: { match: async () => guardada, put: async () => {} } };
    globalThis.fetch = async () => { sondas++; return new Response('x'.repeat(300)); };
    const pede = () => status.onRequestGet({ request: new Request(`${ORIGIN}/api/status?x=${Math.random()}`), env: {}, waitUntil() {} });
    guardada = new Response('do cache');
    assert.equal(await (await pede()).text(), 'do cache');
    assert.equal(sondas, 0);
    guardada = null;
    await pede();
    const uma = sondas;
    assert.ok(uma > 0);
    clock += 5000;
    assert.equal((await pede()).headers.get('X-Sweep-Age-Ms'), '5000');
    assert.equal(sondas, uma);
  });
});

describe('inscrição', () => {
  const id = 'a'.repeat(32);
  const token = '00000001-2222-3333-4444-555555555555';
  const pendente = { [subscribe.pendingKey(id)]: JSON.stringify({ email: 'ana@x.co', token }) };
  const confirma = (kv) => confirm.onRequestPost({ request: new Request(`${ORIGIN}/api/confirm`, { method: 'POST', body: new URLSearchParams({ id, token }) }), env: { STATUS_KV: kv } });

  test('confirmar gasta o link, e um segundo link da mesma pessoa não a põe duas vezes na lista', async () => {
    const kv = fakeKV(pendente);
    assert.equal((await confirma(kv)).status, 200);
    assert.equal(kv.store.has(subscribe.pendingKey(id)), false);
    kv.store.set(...Object.entries(pendente)[0]);
    assert.equal((await confirma(kv)).status, 200);
    assert.equal(JSON.parse(kv.store.get('subscribers')).length, 1);
  });

  test('a lista que encheu entre o pedido e o clique não passa do teto', async () => {
    const cheia = JSON.stringify(Array.from({ length: subscribe.MAX_SUBSCRIBERS }, (_, i) => ({ email: `u${i}@x.co`, token: `t${i}` })));
    const kv = fakeKV({ ...pendente, subscribers: cheia });
    assert.equal((await confirma(kv)).status, 503);
    assert.equal(kv.store.get('subscribers'), cheia);
  });

  test('o endereço de quem não confirmou some em 24 h', async () => {
    globalThis.fetch = async () => new Response('{}');
    const kv = fakeKV();
    const r = await subscribe.onRequestPost({
      request: new Request(`${ORIGIN}/api/subscribe`, { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '203.0.113.77' }, body: JSON.stringify({ email: 'bia@x.co' }) }),
      env: { STATUS_KV: kv, RESEND_API_KEY: 'k' },
    });
    assert.equal(r.status, 200);
    assert.deepEqual([...kv.opcoes.values()].map((o) => o?.expirationTtl), [24 * HORA / 1000]);
  });

  test('cancelar com token malformado é 400, não "cancelada"', async () => {
    const r = await unsubscribe.onRequestPost({ request: new Request(`${ORIGIN}/api/unsubscribe?token=x`, { method: 'POST' }), env: { STATUS_KV: fakeKV() } });
    assert.equal(r.status, 400);
  });
});

describe('o que sai para fora', () => {
  test('healthz: segredo vazio não casa com cabeçalho vazio', async () => {
    const r = await healthz.onRequestGet({ request: { headers: { get: () => '' } }, env: { STATUS_ADMIN_TOKEN: '', STATUS_KV: fakeKV() } });
    assert.deepEqual(await r.json(), { ok: true });
  });

  test('resumo: linha sem endereço (o Homelab) fica de fora', async () => {
    const DB = d1Sqlite();
    const services = [svc('Keys', 'up'), { ...svc('Homelab', 'up'), url: '' }];
    await gravarVarredura(DB, { services, checkedAt: new Date(clock).toISOString() }, 'agendador', clock);
    assert.deepEqual((await montarResumo(DB, clock)).services.map((s) => s.name), ['Keys']);
  });

  test('a pergunta ao fotos tem prazo: ele mudo não prende a página', async () => {
    let sinal;
    globalThis.fetch = async (_, init) => { sinal = init.signal; return Response.json({ ativo: false }); };
    await destaque.lerDestaque();
    assert.ok(sinal instanceof AbortSignal);
  });
});

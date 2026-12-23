// Fase 2: o caminho dos alertas, a inscrição com confirmação e o que os
// endpoints públicos deixam de contar.
//
// Mesma regra das outras suítes: o que falha em SILÊNCIO precisa de teste. Um
// lote recusado pelo Resend, um cooldown gasto num envio que não saiu, uma
// recuperação engolida pelo cooldown da queda — nada disso aparece em tela.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const status = await import('../functions/api/status.js');
const terceiros = await import('../functions/api/third-party-status.js');
const subscribe = await import('../functions/api/subscribe.js');
const confirm = await import('../functions/api/confirm.js');
const healthz = await import('../functions/api/healthz.js');
const { d1Sqlite } = await import('./d1.mjs');

function fakeKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = new Map();
  return {
    writesOf(k) { return writes.get(k) || 0; },
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { writes.set(k, (writes.get(k) || 0) + 1); store.set(k, v); },
    async delete(k) { store.delete(k); },
    _store: store,
  };
}

const realNow = Date.now;
const realFetch = globalThis.fetch;
let clock = 0;
beforeEach(() => { clock = new Date('2026-09-24T12:00:00Z').getTime(); Date.now = () => clock; });
afterEach(() => { Date.now = realNow; globalThis.fetch = realFetch; });

const ORIGIN = 'https://status.lucafchala.com';
const ENV = (kv, extra = {}) => ({ STATUS_KV: kv, RESEND_API_KEY: 'k', NOTIFY_TO: 'dono@x.co', ...extra });
const svc = (name, st) => ({ name, status: st, rt: 200, url: `https://${name.toLowerCase()}.lucafchala.com`, problems: st === 'up' ? [] : ['caiu'] });

/** fetch falso: quota-stats responde `quota`, o Resend responde `resend(lote)`. */
function mundo({ quota = { configured: false }, resend = () => new Response('{}') } = {}) {
  const lotes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.endsWith('/api/quota-stats')) {
      return typeof quota === 'function' ? quota() : new Response(JSON.stringify(quota));
    }
    if (url === 'https://api.resend.com/emails/batch') {
      const lote = JSON.parse(init.body);
      lotes.push(lote);
      return resend(lote);
    }
    return new Response('{}');
  };
  return { lotes, destinatarios: () => lotes.flat().map((m) => m.to[0]) };
}

describe('cooldown por serviço e destino', () => {
  test('a recuperação dentro da hora passa; a mesma queda repetida não', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'up' }) });
    const m = mundo();
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'down')], ORIGIN);
    clock += 5 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up')], ORIGIN);
    clock += 5 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 2, 'queda + recuperação; a segunda queda na mesma hora espera o cooldown');
    assert.match(m.lotes[1][0].subject, /RECUPERADO/);
  });

  test('piorar de degradado para fora do ar dentro da hora também passa', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Keys: 'up' }) });
    const m = mundo();
    await status.detectAndNotify(ENV(kv), [svc('Keys', 'degraded')], ORIGIN);
    clock += 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Keys', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 2);
  });
});

describe('o cooldown adia, não apaga', () => {
  // O KV de verdade expira a chave em 1 h; o falso, não.
  const expira = (kv, nome, to) => kv._store.delete(`notify_sent:${nome}:${to}`);
  const passo = async (kv, nome, st, min, DB) => { clock += min * 60_000; await status.detectAndNotify(ENV(kv), [svc(nome, st)], ORIGIN, { DB }); };

  test('caiu de novo dentro da hora e ficou fora: o aviso sai quando o cooldown acaba, uma vez', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Volta: 'up' }) });
    const DB = d1Sqlite();
    const m = mundo();
    await passo(kv, 'Volta', 'down', 0, DB);
    await passo(kv, 'Volta', 'up', 10, DB);
    const escritas = kv.writesOf('alert_pending') + kv.writesOf('alert_adiado');
    await passo(kv, 'Volta', 'down', 10, DB);
    await passo(kv, 'Volta', 'down', 10, DB);
    assert.equal(m.lotes.length, 2, 'ainda no cooldown');
    assert.equal(kv.writesOf('alert_pending') + kv.writesOf('alert_adiado'), escritas, 'com D1, adiar não custa KV');
    expira(kv, 'Volta', 'down');
    await passo(kv, 'Volta', 'down', 31, DB);
    assert.equal(m.lotes.length, 3);
    assert.match(m.lotes[2][0].subject, /CRÍTICO/);
    await passo(kv, 'Volta', 'down', 10, DB);
    assert.equal(m.lotes.length, 3, 'avisado uma vez só');
    // E a recuperação dela também chega, mesmo com o "recuperado" anterior recente.
    expira(kv, 'Volta', 'up');
    await passo(kv, 'Volta', 'up', 10, DB);
    assert.match(m.lotes[3][0].subject, /RECUPERADO/);
  });

  test('voltou antes de o cooldown acabar: não há o que contar', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Pisca: 'up' }) });
    const m = mundo();
    for (const st of ['down', 'up', 'down', 'up']) await passo(kv, 'Pisca', st, 10);
    expira(kv, 'Pisca', 'up'); expira(kv, 'Pisca', 'down');
    await passo(kv, 'Pisca', 'up', 90);
    assert.equal(m.lotes.length, 2, 'nem a queda que passou, nem um segundo RECUPERADO');
    assert.equal(kv._store.get('alert_adiado'), '[]');
  });

  test('sem leitura (unknown) a queda adiada espera, não some', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Calado: 'up' }) });
    const m = mundo();
    for (const st of ['down', 'up', 'down', 'unknown']) await passo(kv, 'Calado', st, 10);
    expira(kv, 'Calado', 'down');
    await passo(kv, 'Calado', 'down', 60);
    assert.equal(m.lotes.length, 3);
  });
});

describe('lista de inscritos ilegível', () => {
  test('o dono é avisado já; os inscritos, quando a lista volta a ser lida', async () => {
    const sub = { email: 'i@x.co', token: '00000000-2222-3333-4444-555555555555' };
    const kv = fakeKV({ last_status: JSON.stringify({ Lista: 'up' }), subscribers: JSON.stringify([sub]) });
    const get = kv.get; let fora = true;
    kv.get = async (k) => { if (k === 'subscribers' && fora) throw new Error('KV fora'); return get(k); };
    const m = mundo();
    await status.detectAndNotify(ENV(kv), [svc('Lista', 'down')], ORIGIN);
    assert.deepEqual(m.destinatarios(), ['dono@x.co']);
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Lista', 'down')], ORIGIN);
    assert.deepEqual(m.destinatarios(), ['dono@x.co'], 'ainda ilegível: nada em dobro para o dono');
    fora = false; clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Lista', 'down')], ORIGIN);
    assert.deepEqual(m.destinatarios(), ['dono@x.co', 'i@x.co']);
    assert.equal(kv._store.has('alert_pending'), false);
  });
});

describe('envio', () => {
  test('mais de 100 destinatários: lotes de no máximo 100, dono no primeiro', async () => {
    const subs = Array.from({ length: 150 }, (_, i) => ({ email: `u${i}@x.co`, token: `${String(i).padStart(8, '0')}-2222-3333-4444-555555555555` }));
    const kv = fakeKV({ last_status: JSON.stringify({ URL: 'up' }), subscribers: JSON.stringify(subs) });
    const m = mundo();
    await status.detectAndNotify(ENV(kv), [svc('URL', 'down')], ORIGIN);
    assert.deepEqual(m.lotes.map((l) => l.length), [100, 51]);
    assert.equal(m.lotes[0][0].to[0], 'dono@x.co');
  });

  test('lote recusado: só os destinatários dele são tentados de novo, ninguém recebe duas vezes (#56)', async () => {
    const subs = Array.from({ length: 150 }, (_, i) => ({ email: `s${i}@x.co`, token: `${String(i).padStart(8, '0')}-2222-3333-4444-555555555555` }));
    const kv = fakeKV({ last_status: JSON.stringify({ Lote: 'up' }), subscribers: JSON.stringify(subs) });
    let chamadas = 0;
    // O 2º lote da primeira rodada é recusado (limite por segundo); depois tudo passa.
    const m = mundo({ resend: () => (++chamadas === 2 ? new Response('rate', { status: 429 }) : new Response('{}')) });
    await status.detectAndNotify(ENV(kv), [svc('Lote', 'down')], ORIGIN);
    assert.deepEqual(m.lotes.map((l) => l.length), [100, 51]);
    const fila = JSON.parse(kv._store.get('alert_pending'));
    assert.equal(fila.length, 1);
    assert.deepEqual(fila[0].dest.sort(), subs.slice(99).map((s) => s.email).sort(), 'na fila, só quem estava no lote recusado');
    assert.ok(kv._store.has('notify_sent:Lote:down'), 'o envio saiu em parte: cooldown gasto');

    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Lote', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 3);
    assert.equal(m.lotes[2].length, 51, 'a sobra sai mesmo com o cooldown gasto');
    const vezes = new Map();
    for (const d of m.destinatarios()) vezes.set(d, (vezes.get(d) || 0) + 1);
    // O lote recusado também está em m.lotes; tira-o da conta.
    for (const msg of m.lotes[1]) vezes.set(msg.to[0], vezes.get(msg.to[0]) - 1);
    assert.equal(vezes.size, 151);
    assert.ok([...vezes.values()].every((n) => n === 1), 'cada destinatário recebeu uma vez só');
    assert.equal(kv._store.has('alert_pending'), false, 'fila limpa depois do reenvio');

    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Lote', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 3, 'nada mudou: nada sai');
  });

  test('entre lotes há uma pausa (limite por segundo do Resend)', async () => {
    const subs = Array.from({ length: 120 }, (_, i) => ({ email: `p${i}@x.co`, token: `${String(i).padStart(8, '0')}-2222-3333-4444-555555555555` }));
    const kv = fakeKV({ last_status: JSON.stringify({ Pausa: 'up' }), subscribers: JSON.stringify(subs) });
    const horas = [];
    mundo({ resend: () => { horas.push(realNow()); return new Response('{}'); } });
    await status.detectAndNotify(ENV(kv), [svc('Pausa', 'down')], ORIGIN);
    assert.equal(horas.length, 2);
    assert.ok(horas[1] - horas[0] >= 500, `pausa de ${horas[1] - horas[0]} ms`);
  });

  test('item da fila que deixou de ser verdade é limpo, não ressuscita na queda seguinte (ST-3)', async () => {
    // Serviço que nenhum outro teste usa: o cooldown de reserva vive no módulo.
    const kv = fakeKV({ last_status: JSON.stringify({ Treino: 'up' }) });
    let recusa = true;
    const m = mundo({ resend: () => (recusa ? new Response('', { status: 500 }) : new Response('{}')) });
    await status.detectAndNotify(ENV(kv), [svc('Treino', 'down')], ORIGIN);   // envio falha: fila [Treino down]
    recusa = false; clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Treino', 'up')], ORIGIN);     // recuperação enviada
    assert.equal(kv._store.has('alert_pending'), false, 'a fila velha sai junto');
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Treino', 'down')], ORIGIN);   // caiu de novo: um CRÍTICO
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Treino', 'down')], ORIGIN);   // nada mudou: nada sai
    const assuntos = m.lotes.map((l) => l[0].subject);
    assert.equal(assuntos.slice(1).filter((s) => /CRÍTICO/.test(s)).length, 1, assuntos.join(' | '));
  });

  test('item da fila espera a linha voltar a ser lida, sem perder o aviso nem gastar escrita', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Vigia: 'up' }) });
    let recusa = true;
    const m = mundo({ resend: () => (recusa ? new Response('', { status: 500 }) : new Response('{}')) });
    await status.detectAndNotify(ENV(kv), [svc('Vigia', 'down')], ORIGIN);
    recusa = false;
    const escritas = kv.writesOf('alert_pending');
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Vigia', 'unknown')], ORIGIN);
    assert.ok(kv._store.has('alert_pending'));
    assert.equal(kv.writesOf('alert_pending'), escritas);
    assert.equal(m.lotes.length, 1);
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Vigia', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 2, 'o aviso sai quando a linha volta');
  });

  test('D1 fora: responde a varredura, mas não alerta contra o last_status parado do KV', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'down', Keys: 'down' }) });
    const m = mundo();
    const antes = globalThis.caches, espera = [];
    globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
    try {
      const DB = { prepare() { throw new Error('D1 fora'); }, batch() { throw new Error('D1 fora'); }, exec() { throw new Error('D1 fora'); } };
      const r = await status.onRequestGet({ env: ENV(kv, { STATUS_DB: DB }), request: new Request(`${ORIGIN}/api/status`), waitUntil: (p) => espera.push(p) });
      assert.equal(r.status, 200);
      await Promise.all(espera);
    } finally { globalThis.caches = antes; }
    assert.equal(m.lotes.length, 0);
    assert.equal(kv.writesOf('last_status'), 0);
  });

  test('envio recusado não gasta o cooldown, e a próxima varredura tenta de novo', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Proof: 'up' }) });
    let recusa = true;
    const m = mundo({ resend: () => (recusa ? new Response('quota', { status: 429 }) : new Response('{}')) });
    await status.detectAndNotify(ENV(kv), [svc('Proof', 'down')], ORIGIN);
    assert.equal(kv._store.has('notify_sent:Proof:down'), false, 'cooldown só depois de um envio aceito');
    assert.ok(kv._store.has('alert_pending'));
    recusa = false;
    clock += 10 * 60_000;
    // Estado igual: sem transição nova, é a fila que reenvia.
    await status.detectAndNotify(ENV(kv), [svc('Proof', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 2);
    assert.ok(kv._store.has('notify_sent:Proof:down'));
    assert.equal(kv._store.has('alert_pending'), false, 'fila limpa depois do envio');
  });

  test('Resend que não responde: o envio desiste e a queda fica na fila', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Mudo: 'up' }) });
    const real = AbortSignal.timeout;
    AbortSignal.timeout = () => real.call(AbortSignal, 20);
    // Como o fetch de verdade: só termina se alguém abortar.
    const m = mundo();
    const base = globalThis.fetch;
    globalThis.fetch = (input, init = {}) => (String(input) === 'https://api.resend.com/emails/batch'
      ? new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(init.signal.reason)))
      : base(input, init));
    try {
      const fim = await Promise.race([
        status.detectAndNotify(ENV(kv), [svc('Mudo', 'down')], ORIGIN).then(() => 'terminou'),
        new Promise((r) => setTimeout(r, 1000, 'preso')),
      ]);
      assert.equal(fim, 'terminou');
      assert.ok(kv._store.has('alert_pending'), 'last_status já avançou: sem a fila o aviso se perderia');
    } finally { AbortSignal.timeout = real; }
    globalThis.fetch = base; clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Mudo', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 1);
  });

  test('a fila desiste depois de algumas tentativas', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Dash: 'up' }) });
    const m = mundo({ resend: () => new Response('bad', { status: 422 }) });
    await status.detectAndNotify(ENV(kv), [svc('Dash', 'down')], ORIGIN);
    for (let i = 0; i < 5; i++) { clock += 10 * 60_000; await status.detectAndNotify(ENV(kv), [svc('Dash', 'down')], ORIGIN); }
    assert.equal(m.lotes.length, 3);
  });

  test('a fila não reenvia o que deixou de ser verdade', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Pays: 'up' }) });
    let recusa = true;
    const m = mundo({ resend: () => (recusa ? new Response('', { status: 500 }) : new Response('{}')) });
    await status.detectAndNotify(ENV(kv), [svc('Pays', 'down')], ORIGIN);
    recusa = false;
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Pays', 'up')], ORIGIN);
    assert.equal(m.lotes.length, 2);
    const assuntos = m.lotes[1].map((x) => x.subject);
    assert.ok(assuntos.every((a) => /RECUPERADO/.test(a)), 'só a recuperação, não a queda velha');
  });
});

describe('armazenamento que falha', () => {
  test('last_status recusado é gravado na varredura seguinte, mesmo sem transição nova', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Recusa: 'up' }) });
    mundo();
    const put = kv.put;
    kv.put = async (k, v) => { if (k === 'last_status') throw new Error('KV put() limit exceeded'); return put(k, v); };
    await status.detectAndNotify(ENV(kv), [svc('Recusa', 'down')], ORIGIN);
    kv.put = put; clock += 10 * 60_000;
    // Só o espelho deste isolate sabe da queda: outro isolate a alertaria de
    // novo, ou perderia a recuperação, enquanto o gravado seguisse 'up'.
    await status.detectAndNotify(ENV(kv), [svc('Recusa', 'down')], ORIGIN);
    assert.equal(JSON.parse(kv._store.get('last_status')).Recusa, 'down');
    clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Recusa', 'down')], ORIGIN);
    assert.equal(kv.writesOf('last_status'), 1, 'gravado uma vez: em regime, zero escrita');
  });

  test('leitura de last_status que falhou não engole a queda daquela varredura', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Leitura: 'up' }) });
    const m = mundo();
    const get = kv.get;
    kv.get = async (k) => { if (k === 'last_status') throw new Error('KV fora'); return get(k); };
    await status.detectAndNotify(ENV(kv), [svc('Leitura', 'down')], ORIGIN);
    assert.equal(kv.writesOf('last_status'), 0, 'sem saber o estado anterior, não o sobrescreve');
    kv.get = get; clock += 10 * 60_000;
    await status.detectAndNotify(ENV(kv), [svc('Leitura', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 1, 'a queda sai na primeira varredura que consegue ler');
  });

  test('last_status corrompido é reescrito (não trava a detecção para sempre)', async () => {
    const kv = fakeKV({ last_status: '{quebrado' });
    mundo();
    await status.detectAndNotify(ENV(kv), [svc('Corrompido', 'up')], ORIGIN);
    assert.deepEqual(JSON.parse(kv._store.get('last_status')), { Corrompido: 'up' });
  });

  test('leitura do histórico que falhou não apaga as 48 h já registradas', async () => {
    const antiga = { name: 'Outro', from: 'up', to: 'down', at: new Date(clock - 3600_000).toISOString(), problems: [] };
    const kv = fakeKV({ last_status: JSON.stringify({ Hist: 'up' }), history: JSON.stringify([antiga]) });
    mundo();
    const get = kv.get;
    kv.get = async (k) => { if (k === 'history') throw new Error('KV fora'); return get(k); };
    await status.detectAndNotify(ENV(kv), [svc('Hist', 'down')], ORIGIN);
    assert.ok(JSON.parse(kv._store.get('history')).some((e) => e.name === 'Outro'));
  });

  test('leitura da série de latência que falhou não apaga a série', async () => {
    const serie = [{ at: new Date(clock - 3600_000).toISOString(), rt: { Lat: 100 } }];
    const kv = fakeKV({ last_status: JSON.stringify({ Lat: 'up' }), latency: JSON.stringify(serie) });
    mundo();
    const get = kv.get;
    kv.get = async (k) => { if (k === 'latency') throw new Error('KV fora'); return get(k); };
    await status.detectAndNotify(ENV(kv), [svc('Lat', 'up')], ORIGIN);
    assert.equal(kv.writesOf('latency'), 0);
  });
});

describe('primeira aparição', () => {
  test('serviço novo já quebrado alerta (sai do verde implícito)', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'up' }) });
    const m = mundo();
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up'), svc('Novo', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 1);
    assert.match(m.lotes[0][0].subject, /Novo/);
  });

  test('instalação nova (last_status vazio) não vira rajada', async () => {
    const kv = fakeKV();
    const m = mundo();
    await status.detectAndNotify(ENV(kv), [svc('A', 'down'), svc('B', 'down')], ORIGIN);
    assert.equal(m.lotes.length, 0);
    assert.ok(kv._store.has('last_status'));
  });
});

describe('cotas e TLS', () => {
  const quotaRuim = { configured: true, quotas: [{ label: 'KV escritas', status: 'degraded', pct: 85, period: 'dia' }], certs: [] };

  test('alerta de cota vai só para o dono', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'up', 'cota · KV escritas': 'up' }), subscribers: JSON.stringify([{ email: 'publico@x.co', token: '11111111-2222-3333-4444-555555555555' }]) });
    const m = mundo({ quota: quotaRuim });
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up')], ORIGIN);
    assert.deepEqual(m.destinatarios(), ['dono@x.co']);
  });

  // Nomes próprios por teste: o espelho do cooldown em memória é estado de
  // módulo e sobrevive entre testes.
  test('queda pública + cota juntas: inscrito recebe só a queda', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Rádio: 'up', 'cota · D1 leituras': 'up' }), subscribers: JSON.stringify([{ email: 'publico@x.co', token: '11111111-2222-3333-4444-555555555555' }]) });
    const m = mundo({ quota: { ...quotaRuim, quotas: [{ ...quotaRuim.quotas[0], label: 'D1 leituras' }] } });
    await status.detectAndNotify(ENV(kv), [svc('Rádio', 'down')], ORIGIN);
    const msg = m.lotes[0].find((x) => x.to[0] === 'publico@x.co');
    assert.doesNotMatch(msg.html, /cota/);
    assert.match(m.lotes[0].find((x) => x.to[0] === 'dono@x.co').html, /cota/);
  });

  test('quota-stats fora do ar não apaga as linhas de cota (nem as re-alerta na volta)', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'up', 'cota · KV escritas': 'degraded' }) });
    mundo({ quota: () => new Response('', { status: 503 }) });
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up')], ORIGIN);
    assert.equal(kv.writesOf('last_status'), 0, 'nada mudou de verdade');
    const m = mundo({ quota: quotaRuim });
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up')], ORIGIN);
    assert.equal(m.lotes.length, 0);
  });

  test('uma linha que ficou "sem dados" guarda o último estado e não re-alerta na volta', async () => {
    const kv = fakeKV({ last_status: JSON.stringify({ Paste: 'up', 'cota · KV listas': 'degraded', 'TLS · x.co': 'degraded' }) });
    const linhas = (st) => ({ configured: true, quotas: [{ label: 'KV listas', status: st, pct: 85, period: 'dia' }], certs: [{ zone: 'x.co', status: st, detail: 'vence em 10 dias' }] });
    const m = mundo({ quota: linhas('unknown') });
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up')], ORIGIN);
    assert.equal(kv.writesOf('last_status'), 0, 'nada mudou de verdade');
    const m2 = mundo({ quota: linhas('degraded') });
    await status.detectAndNotify(ENV(kv), [svc('Paste', 'up')], ORIGIN);
    assert.equal(m.lotes.length + m2.lotes.length, 0);
  });
});

describe('isolamento da varredura', () => {
  test('uma verificação que lança vira linha degradada, não um 500', async () => {
    const original = status.SERVICES.find((s) => s.name === 'Keys');
    const salvo = original.checks;
    original.checks = () => [Promise.reject(new Error('boom')), Promise.resolve({ label: 'ok', status: 'up', detail: '' })];
    globalThis.fetch = async () => new Response('<html>Chaves Luca Painel Paste url.lucafchala.com subs Hevy fotos Radio monitoramento de serviços Acesso restrito</html>', { headers: { 'content-type': 'text/html' } });
    try {
      const p = await status.varrer({});
      const keys = p.services.find((s) => s.name === 'Keys');
      assert.ok(keys.checks.some((c) => c.detail === 'erro interno na verificação'));
      assert.equal(keys.status, 'degraded');
    } finally { original.checks = salvo; }
  });

  test('healthInfra aguenta corpo nulo', () => {
    assert.equal(status.healthInfra('saúde', null).status, 'down');
    assert.equal(status.healthInfra('saúde', { json: null }).status, 'down');
  });
});

describe('verificação "sem dados" dentro de um serviço', () => {
  // `unknown` não sobe nem apaga: antes, um serviço fora do ar com uma linha
  // sem dados seguida de uma verde saía como operacional, sem alerta.
  const comLinhas = async (corpo, estados) => {
    const salvos = status.SERVICES.splice(0);
    status.SERVICES.push({ name: 'X', url: 'https://x.lucafchala.com', marker: 'MARCA', checks: () => estados.map((s, i) => Promise.resolve({ label: `c${i}`, status: s, detail: s === 'up' ? '' : s })) });
    globalThis.fetch = async () => new Response(corpo, { status: corpo ? 200 : 503, headers: { 'content-type': 'text/html' } });
    try { return (await status.varrer({})).services[0].status; } finally { status.SERVICES.splice(0, Infinity, ...salvos); }
  };
  const bom = `<html>MARCA ${'x'.repeat(200)}</html>`;
  for (const [corpo, estados, esperado] of [
    ['', ['unknown', 'up'], 'down'],
    [bom, ['degraded', 'unknown', 'up'], 'degraded'],
    [bom, ['down', 'unknown'], 'down'],
    [bom, ['unknown', 'degraded'], 'degraded'],
    [bom, ['up', 'unknown'], 'up'],
  ]) {
    test(`${corpo ? 'no ar' : 'fora do ar'} + ${estados.join(', ')} → ${esperado}`, async () => {
      assert.equal(await comLinhas(corpo, estados), esperado);
    });
  }
});

describe('terceiros', () => {
  test('Google: incidente com `end` é passado, não conta', () => {
    const r = terceiros.googleStatus([{ end: '2026-01-01T00:00:00Z', affected_products: [{ title: 'Google Drive' }], status_impact: 'SERVICE_OUTAGE' }], 'Google Drive');
    assert.equal(r.status, 'up');
  });
  test('Google: incidente aberto no produto certo conta; em outro, não', () => {
    const inc = { affected_products: [{ title: 'Google Drive' }], status_impact: 'SERVICE_DISRUPTION', external_desc: '**Title:**\nDrive lento\n**Description:** x' };
    assert.deepEqual(terceiros.googleStatus([inc], 'Google Drive'), { status: 'degraded', description: 'Drive lento' });
    assert.equal(terceiros.googleStatus([{ ...inc, affected_products: [{ title: 'Gmail' }] }], 'Google Drive').status, 'up');
  });
  test('Statuspage: manutenção é degradado; indicador desconhecido é sem dados', () => {
    assert.equal(terceiros.atlassianStatus({ status: { indicator: 'maintenance' } }).status, 'degraded');
    assert.equal(terceiros.atlassianStatus({}).status, 'unknown');
  });
  test('403 e JSON ilegível são "sem dados", não verde', async () => {
    globalThis.fetch = async () => new Response('nope', { status: 403 });
    assert.equal((await terceiros.checkOne({ name: 'X', api: 'https://x/api', page: 'https://x' })).status, 'unknown');
    globalThis.fetch = async () => new Response('<html>');
    assert.equal((await terceiros.checkOne({ name: 'X', api: 'https://x/api', page: 'https://x' })).status, 'unknown');
  });
});

describe('inscrição com confirmação (double opt-in)', () => {
  const post = (body) => new Request(`${ORIGIN}/api/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': `198.51.100.${Math.floor(Math.random() * 250)}` },
    body: JSON.stringify(body),
  });

  test('POST guarda um pendente e manda o link — ninguém entra na lista ainda', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    const mails = [];
    globalThis.fetch = async (u, init) => { mails.push(JSON.parse(init.body)); return new Response('{}'); };
    const res = await subscribe.onRequestPost({ request: post({ email: 'Nova@X.co' }), env: ENV(kv) });
    assert.deepEqual(await res.json(), { ok: true, pending: true });
    assert.equal(JSON.parse(kv._store.get('subscribers')).length, 0);
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /Confirme/);
    const link = mails[0].html.match(/href="([^"]+api\/confirm[^"]+)"/)[1].replace(/&amp;/g, '&');

    // Segundo POST para o mesmo endereço: sem outro e-mail.
    await subscribe.onRequestPost({ request: post({ email: 'nova@x.co' }), env: ENV(kv) });
    assert.equal(mails.length, 1, 'um link por endereço a cada 24 h');

    // GET só mostra o botão.
    const get = await confirm.onRequestGet({ request: new Request(link), env: ENV(kv) });
    assert.match(await get.text(), /method="POST"/);
    assert.equal(JSON.parse(kv._store.get('subscribers')).length, 0, 'GET não confirma');

    // POST confirma.
    const u = new URL(link);
    const fd = new FormData();
    fd.append('id', u.searchParams.get('id'));
    fd.append('token', u.searchParams.get('token'));
    const ok = await confirm.onRequestPost({ request: new Request(`${ORIGIN}/api/confirm`, { method: 'POST', body: fd }), env: ENV(kv) });
    assert.equal(ok.status, 200);
    const lista = JSON.parse(kv._store.get('subscribers'));
    assert.equal(lista.length, 1);
    assert.equal(lista[0].email, 'nova@x.co');
    assert.equal(lista[0].token, u.searchParams.get('token'));
    assert.match(mails.at(-1).subject, /confirmada/);
    assert.ok(mails.at(-1).headers['List-Unsubscribe']);
  });

  test('Resend inalcançável ou mudo: erro claro, e o pendente não bloqueia a nova tentativa', async () => {
    const real = AbortSignal.timeout;
    AbortSignal.timeout = () => real.call(AbortSignal, 20);
    try {
      for (const falha of [
        async () => { throw new TypeError('fetch failed'); },
        (_, init) => new Promise((_ok, rej) => init.signal?.addEventListener('abort', () => rej(init.signal.reason))),
      ]) {
        const kv = fakeKV();
        globalThis.fetch = falha;
        const pedido = new Request(ORIGIN + '/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.77' }, body: JSON.stringify({ email: 'caiu@x.co' }) });
        const res = await Promise.race([
          subscribe.onRequestPost({ request: pedido, env: ENV(kv) }),
          new Promise((r) => setTimeout(r, 1000, { status: 'preso' })),
        ]);
        assert.equal(res.status, 502);
        assert.deepEqual([...kv._store.keys()].filter((k) => k.startsWith('pending_sub:')), []);
      }
    } finally { AbortSignal.timeout = real; }
  });

  test('confirmar não fica preso num Resend mudo: a inscrição vale e a página sai', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    let link = null;
    globalThis.fetch = async (_u, init) => { link = JSON.parse(init.body).html.match(/href="([^"]+api\/confirm[^"]+)"/)[1].replace(/&amp;/g, '&'); return new Response('{}'); };
    await subscribe.onRequestPost({ request: post({ email: 'mudo@x.co' }), env: ENV(kv) });
    const real = AbortSignal.timeout;
    AbortSignal.timeout = () => real.call(AbortSignal, 20);
    globalThis.fetch = (_, init) => new Promise((_ok, rej) => init.signal?.addEventListener('abort', () => rej(init.signal.reason)));
    try {
      const res = await Promise.race([
        confirm.onRequestPost({ request: new Request(`${ORIGIN}/api/confirm`, { method: 'POST', body: new URL(link).searchParams }), env: ENV(kv) }),
        new Promise((r) => setTimeout(r, 1000, 'preso')),
      ]);
      assert.notEqual(res, 'preso');
      assert.equal(JSON.parse(kv._store.get('subscribers')).length, 1);
    } finally { AbortSignal.timeout = real; }
  });

  test('token errado não confirma nada', async () => {
    const id = await subscribe.emailId('a@x.co');
    const kv = fakeKV({ subscribers: '[]', [subscribe.pendingKey(id)]: JSON.stringify({ email: 'a@x.co', token: '11111111-2222-3333-4444-555555555555' }) });
    const fd = new FormData();
    fd.append('id', id);
    fd.append('token', '99999999-2222-3333-4444-555555555555');
    const res = await confirm.onRequestPost({ request: new Request(`${ORIGIN}/api/confirm`, { method: 'POST', body: fd }), env: ENV(kv) });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(kv._store.get('subscribers')).length, 0);
  });

  test('Turnstile configurado: sem token, recusa antes de tocar no KV', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    const res = await subscribe.onRequestPost({ request: post({ email: 'b@x.co' }), env: ENV(kv, { TURNSTILE_SECRET_KEY: 's' }) });
    assert.equal(res.status, 403);
    assert.equal(kv.writesOf(subscribe.pendingKey(await subscribe.emailId('b@x.co'))), 0);
  });
});

// Abuso da inscrição: cada confirmação é uma escrita de KV (cota da conta,
// dividida com o fotos) e um envio pelo Resend para um endereço escolhido por
// quem chama. As três portas que ficavam abertas: variações do mesmo
// endereço, um /64 de IPv6 inteiro, e nenhum teto global.
describe('inscrição: abuso', () => {
  let n = 0;
  const post = (email, ip = `10.9.${(n >> 8) & 255}.${n++ & 255}`) => new Request(`${ORIGIN}/api/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ email }),
  });
  const kvWrites = (kv) => [...kv._store.keys()].filter((k) => k.startsWith('pending_sub:')).length;
  function correio() {
    const mails = [];
    globalThis.fetch = async (u, init) => { mails.push(JSON.parse(init.body)); return new Response('{}'); };
    return mails;
  }

  test('+tag e pontos do Gmail são a mesma caixa: um e-mail só, para o endereço digitado', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    const mails = correio();
    for (const email of ['ana+1@gmail.com', 'a.na+2@googlemail.com', 'ANA@gmail.com', 'an.a@gmail.com']) {
      const res = await subscribe.onRequestPost({ request: post(email), env: ENV(kv) });
      assert.deepEqual(await res.json(), { ok: true, pending: true });
    }
    assert.equal(mails.length, 1);
    assert.deepEqual(mails[0].to, ['ana+1@gmail.com']);
    assert.equal(kvWrites(kv), 1);
    // Fora do Gmail o ponto é parte do endereço; o +tag, não.
    assert.equal(subscribe.chaveDoEndereco('a.na+x@example.com'), 'a.na@example.com');
  });

  test('já inscrito com outra variação: resposta idempotente, sem e-mail', async () => {
    const kv = fakeKV({ subscribers: JSON.stringify([{ email: 'bia+status@x.co', token: 't' }]) });
    const mails = correio();
    const res = await subscribe.onRequestPost({ request: post('bia@x.co'), env: ENV(kv) });
    assert.deepEqual(await res.json(), { ok: true, pending: true });
    assert.equal(mails.length, 0);
  });

  test('IPv6: a trava conta o /64, não cada endereço', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    correio();
    const codes = [];
    for (let i = 1; i <= 8; i++) codes.push((await subscribe.onRequestPost({ request: post(`v6-${i}@x.co`, `2001:db8:77:1::${i.toString(16)}`), env: ENV(kv) })).status);
    assert.ok(codes.includes(429), `esperava 429 no mesmo /64, veio ${codes.join(',')}`);
    assert.equal(subscribe.chaveDoIp('2001:db8:77:1:aaaa::1'), subscribe.chaveDoIp('2001:0db8:0077:0001:ffff:1:2:3'));
    assert.notEqual(subscribe.chaveDoIp('2001:db8:77:1::1'), subscribe.chaveDoIp('2001:db8:77:2::1'));
    assert.equal(subscribe.chaveDoIp('::ffff:203.0.113.5'), '203.0.113.5');
    assert.equal(subscribe.chaveDoIp('203.0.113.5'), '203.0.113.5');
  });

  test('com STATUS_DB: teto diário de confirmações, recusa sem escrita de KV, e zera no dia seguinte', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    const DB = d1Sqlite();
    const mails = correio();
    const teto = subscribe.MAX_CONFIRMACOES_DIA;
    const codes = [];
    for (let i = 0; i < teto + 3; i++) codes.push((await subscribe.onRequestPost({ request: post(`c${i}@x.co`), env: ENV(kv, { STATUS_DB: DB }) })).status);
    assert.equal(mails.length, teto);
    assert.equal(kvWrites(kv), teto, 'recusa não gasta escrita de KV');
    assert.deepEqual(codes.slice(teto), [429, 429, 429]);
    // Já inscrito/pendente não gasta vaga nem é recusado pelo teto.
    const dup = await subscribe.onRequestPost({ request: post('c0@x.co'), env: ENV(kv, { STATUS_DB: DB }) });
    assert.equal(dup.status, 200);
    // Dia seguinte em São Paulo: a conta recomeça, e a linha velha sai.
    clock += 24 * 3600_000;
    const amanha = await subscribe.onRequestPost({ request: post('novo-dia@x.co'), env: ENV(kv, { STATUS_DB: DB }) });
    assert.equal(amanha.status, 200);
    assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM marca WHERE nome LIKE 'confirmacoes:%'").get().n, 1);
  });

  test('com STATUS_DB fora do ar: recusa (503) sem escrever no KV nem mandar e-mail', async () => {
    const kv = fakeKV({ subscribers: '[]' });
    const mails = correio();
    const quebrado = { prepare() { throw new Error('D1 down'); }, async batch() { throw new Error('D1 down'); } };
    const res = await subscribe.onRequestPost({ request: post('d1@x.co'), env: ENV(kv, { STATUS_DB: quebrado }) });
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /D1|STATUS_DB/);
    assert.equal(mails.length, 0);
    assert.equal(kvWrites(kv), 0);
  });
});

describe('o que os endpoints públicos contam', () => {
  test('healthz sem token: só ok', async () => {
    const res = await healthz.onRequestGet({ request: new Request(`${ORIGIN}/api/healthz`), env: ENV(fakeKV({ subscribers: '[]' }), { STATUS_ADMIN_TOKEN: 'segredo' }) });
    assert.deepEqual(await res.json(), { ok: true });
  });
  test('healthz com o token certo: booleanos e contagens', async () => {
    const req = new Request(`${ORIGIN}/api/healthz`, { headers: { 'X-Status-Token': 'segredo' } });
    const body = await (await healthz.onRequestGet({ request: req, env: ENV(fakeKV({ subscribers: '[{"email":"a"}]' }), { STATUS_ADMIN_TOKEN: 'segredo' }) })).json();
    assert.equal(body.subscribers, 1);
    assert.equal(body.kv, true);
  });
  test('healthz com token errado ou sem segredo configurado: só ok', async () => {
    const req = new Request(`${ORIGIN}/api/healthz`, { headers: { 'X-Status-Token': 'x' } });
    assert.deepEqual(await (await healthz.onRequestGet({ request: req, env: ENV(fakeKV()) })).json(), { ok: true });
  });
  test('linha de configuração do Status não nomeia segredos', async () => {
    const st = status.SERVICES.find((s) => s.name === 'Status');
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }));
    const rows = await Promise.all(st.checks('https://status.lucafchala.com', {}));
    const cfg = rows.find((r) => r.label === 'configuração de alertas');
    assert.equal(cfg.status, 'degraded');
    assert.doesNotMatch(cfg.detail, /RESEND|KV|NOTIFY|inscrit/i);
  });
  test('sem os segredos, nenhuma linha pública nomeia binding ou segredo (ST-10)', async () => {
    const quota = await import('../functions/api/quota-stats.js');
    const trends = await import('../functions/api/latency-trends.js');
    const hist = await import('../functions/api/status-history.js');
    const pedir = async (m) => JSON.stringify(await (await m.onRequestGet({ request: new Request(`${ORIGIN}/x`), env: {}, waitUntil() {} })).json());
    for (const m of [quota, trends, hist]) {
      assert.doesNotMatch(await pedir(m), /CF_API_TOKEN|CF_ACCOUNT_ID|STATUS_KV|STATUS_DB|RESEND_API_KEY/);
    }
  });
});

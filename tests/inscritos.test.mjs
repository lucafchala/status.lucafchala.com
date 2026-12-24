// A lista de inscritos muda por gravação condicional no D1 (mudarInscritos).
// Perder uma inscrição numa disputa, ou desfazer um cancelamento, não aparece
// em tela nenhuma: só na caixa de entrada de quem não recebeu, ou recebeu.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { mudarInscritos, lerInscritos } = await import('../functions/api/retrato.js');
const confirm = await import('../functions/api/confirm.js');
const unsubscribe = await import('../functions/api/unsubscribe.js');
const { pendingKey } = await import('../functions/api/subscribe.js');
const { d1Sqlite } = await import('./d1.mjs');

const ORIGIN = 'https://status.lucafchala.com';
const token = (n) => `${String(n).padStart(8, '0')}-2222-3333-4444-555555555555`;
const id = (n) => String(n).padStart(32, '0');
const pessoa = (n) => ({ email: `p${n}@x.co`, token: token(n) });

function fakeKV(inicial = {}) {
  const store = new Map(Object.entries(inicial));
  return {
    store,
    async get(k) { return store.get(k) ?? null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
}
const pedido = (rota, campos) => new Request(`${ORIGIN}/api/${rota}`, { method: 'POST', body: new URLSearchParams(campos) });
const emails = async (DB, KV) => (await lerInscritos(DB, KV)).map((s) => s.email).sort();

const erroReal = console.error;
beforeEach(() => { console.error = () => {}; });
afterEach(() => { console.error = erroReal; });

describe('lista de inscritos', () => {
  test('confirmações no mesmo instante: ninguém se perde', async () => {
    const KV = fakeKV({ subscribers: JSON.stringify([pessoa(0)]) });
    for (const n of [1, 2, 3]) KV.store.set(pendingKey(id(n)), JSON.stringify(pessoa(n)));
    const DB = d1Sqlite();
    const env = { STATUS_KV: KV, STATUS_DB: DB };
    const rs = await Promise.all([1, 2, 3].map((n) => confirm.onRequestPost({ request: pedido('confirm', { id: id(n), token: token(n) }), env })));
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
    assert.deepEqual(await emails(DB, KV), ['p0@x.co', 'p1@x.co', 'p2@x.co', 'p3@x.co'], 'e quem já estava no KV veio junto');
  });

  test('cancelar e confirmar ao mesmo tempo: os dois valem', async () => {
    const KV = fakeKV({ [pendingKey(id(2))]: JSON.stringify(pessoa(2)) });
    const DB = d1Sqlite();
    await mudarInscritos(DB, KV, () => [pessoa(1)]);
    const env = { STATUS_KV: KV, STATUS_DB: DB };
    await Promise.all([
      confirm.onRequestPost({ request: pedido('confirm', { id: id(2), token: token(2) }), env }),
      unsubscribe.onRequestPost({ request: pedido('unsubscribe', { token: token(1) }), env }),
    ]);
    assert.deepEqual(await emails(DB, KV), ['p2@x.co']);
  });

  test('KV velho não ressuscita quem saiu, e a cópia acompanha', async () => {
    const KV = fakeKV({ subscribers: JSON.stringify([pessoa(1), pessoa(2)]) });
    const DB = d1Sqlite();
    await unsubscribe.onRequestPost({ request: pedido('unsubscribe', { token: token(1) }), env: { STATUS_KV: KV, STATUS_DB: DB } });
    assert.deepEqual(JSON.parse(KV.store.get('subscribers')).map((s) => s.email), ['p2@x.co']);
    KV.store.set('subscribers', JSON.stringify([pessoa(1), pessoa(2)]));
    assert.deepEqual(await emails(DB, KV), ['p2@x.co']);
  });

  test('cópia no KV recusada (cota): a inscrição vale do mesmo jeito', async () => {
    const KV = fakeKV();
    KV.put = async () => { throw new Error('cota'); };
    const DB = d1Sqlite();
    await mudarInscritos(DB, KV, (l) => [...l, pessoa(1)]);
    assert.deepEqual(await emails(DB, KV), ['p1@x.co']);
  });

  test('sem D1: segue no KV', async () => {
    const KV = fakeKV();
    await mudarInscritos(undefined, KV, (l) => [...l, pessoa(1)]);
    assert.deepEqual(await emails(undefined, KV), ['p1@x.co']);
  });

  test('D1 fora: 503, nada gravado e o link continua valendo', async () => {
    const KV = fakeKV({ [pendingKey(id(1))]: JSON.stringify(pessoa(1)), subscribers: JSON.stringify([pessoa(2)]) });
    const fora = { prepare() { throw new Error('D1 fora'); }, async batch() { throw new Error('D1 fora'); } };
    const env = { STATUS_KV: KV, STATUS_DB: fora };
    const c = await confirm.onRequestPost({ request: pedido('confirm', { id: id(1), token: token(1) }), env });
    const u = await unsubscribe.onRequestPost({ request: pedido('unsubscribe', { token: token(2) }), env });
    assert.deepEqual([c.status, u.status], [503, 503]);
    assert.doesNotMatch(await u.text(), /Inscrição cancelada/, 'não pode dizer que cancelou');
    assert.ok(KV.store.has(pendingKey(id(1))));
    assert.equal(JSON.parse(KV.store.get('subscribers')).length, 1);
  });

  test('lista corrompida não é lista vazia: ninguém grava por cima', async () => {
    for (const ruim of ['{quebrado', '{"a":1}']) {
      const KV = fakeKV({ subscribers: ruim });
      await assert.rejects(mudarInscritos(d1Sqlite(), KV, (l) => [...l, pessoa(1)]));
      await assert.rejects(mudarInscritos(undefined, KV, (l) => [...l, pessoa(1)]));
      assert.equal(KV.store.get('subscribers'), ruim);
    }
  });
});

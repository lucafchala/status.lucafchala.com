// Cotas do Workers Paid em /api/quota-stats.
//
// A conta está no plano pago desde 01/12/2026 e a tabela seguia com os tetos
// diários do grátis: 75 mil requisições num dia do álbum mandariam ATENÇÃO à
// toa. O que se pina aqui: a cota soma o mês, "Por Worker, hoje" só o dia, e
// passar do incluído (que é cobrado, não para nada) não vira "fora do ar".

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const quota = await import('../functions/api/quota-stats.js');

const realFetch = globalThis.fetch;
const RealDate = Date;
const AGORA = '2026-12-23T18:00:00.000Z';
beforeEach(() => {
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  globalThis.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [AGORA])); }
    static now() { return RealDate.parse(AGORA); }
  };
});
afterEach(() => { globalThis.fetch = realFetch; globalThis.Date = RealDate; });

function cloudflare(porDataset) {
  const pedidos = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url || input);
    if (url.includes('/zones?')) return new Response(JSON.stringify({ success: true, result: [] }));
    const { query, variables } = JSON.parse(init.body);
    const nome = query.includes('datetimeHour') ? 'hora' : Object.keys(porDataset).find((k) => query.includes(k));
    pedidos.push({ query, variables });
    return new Response(JSON.stringify({ data: { viewer: { accounts: [nome && porDataset[nome] ? { [nome]: porDataset[nome] } : {}] } } }));
  };
  return pedidos;
}
const ctx = () => ({ request: new Request('https://status.lucafchala.com/api/quota-stats'), env: { CF_API_TOKEN: 't', CF_ACCOUNT_ID: 'a' }, waitUntil() {} });
const worker = (date, requests) => ({ sum: { requests, errors: 0 }, quantiles: { cpuTimeP50: 1000, cpuTimeP99: 9000 }, dimensions: { scriptName: 'fotos', date } });
const linha = (body, key) => body.quotas.find((q) => q.key === key);

describe('/api/quota-stats — cota mensal do plano pago', () => {
  test('um dia de 90 mil requisições está longe do limite, e não alerta', async () => {
    cloudflare({ workersInvocationsAdaptive: [worker('2026-12-23', 90000)] });
    const q = linha(await quota.lerCotas(ctx()), 'workerRequests');
    assert.equal(q.period, 'mes');
    assert.equal(q.limit, 10e6);
    assert.equal(q.status, 'up');
  });

  test('a cota soma o mês; "Por Worker, hoje" traz só o dia', async () => {
    const pedidos = cloudflare({
      workersInvocationsAdaptive: [worker('2026-12-01', 500), worker('2026-12-22', 300), worker('2026-12-23', 40)],
      pagesFunctionsInvocationsAdaptiveGroups: [
        { sum: { requests: 70, errors: 0 }, dimensions: { scriptName: 'x', date: '2026-12-10' } },
        { sum: { requests: 5, errors: 0 }, dimensions: { scriptName: 'x', date: '2026-12-23' } },
      ],
    });
    const body = await quota.lerCotas(ctx());
    assert.equal(linha(body, 'workerRequests').used, 915);
    assert.deepEqual(body.porWorker.map((w) => [w.script, w.requests]), [['fotos', 40], ['Pages Functions', 5]]);
    const mes = pedidos.filter((p) => /kvOperations|pagesFunctions|d1Analytics/.test(p.query));
    assert.equal(mes.length, 3);
    for (const { variables: v } of mes) assert.equal((v.since || v.sinceDate).slice(0, 10), '2026-12-01');
  });

  test('passar do incluído é aviso, não queda', async () => {
    cloudflare({ workersInvocationsAdaptive: [worker('2026-12-20', 12e6)] });
    const body = await quota.lerCotas(ctx());
    assert.equal(linha(body, 'workerRequests').status, 'degraded');
    assert.equal(body.status, 'degraded');
  });
});

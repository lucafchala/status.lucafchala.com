// Lentidão não é defeito: a sonda roda de um colo da Cloudflare e uma leitura
// lenta isolada é ruído dela, não do site. Esta regra falha calada (a página
// volta a ficar amarela e os e-mails de "caiu/voltou" voltam), então fica pinada.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const status = await import('../functions/api/status.js');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const PAGINA = `<html>Luca ${'x'.repeat(300)}</html>`;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/** Responde cada pedido com o atraso da fila `atrasos` (o último se repete). */
function comAtrasos(atrasos) {
  let n = 0;
  globalThis.fetch = async () => {
    await espera(atrasos[Math.min(n++, atrasos.length - 1)]);
    return new Response(PAGINA, { headers: { 'content-type': 'text/html' } });
  };
  return () => n;
}

describe('lentidão não é degradado', () => {
  test('resposta lenta, mas dentro do teto: continua operacional, sem segunda sonda', async () => {
    // Folga larga até o teto: com 40 ms, uma máquina ocupada reprovava o teste.
    const pedidos = comAtrasos([60]);
    const r = await status.probePrimary('https://x.test/', 'Luca', { graveMs: 3000 });
    assert.equal(r.status, 'up');
    assert.ok(r.rt >= 55); // o relógio do setTimeout pode acordar um instante antes
    assert.equal(pedidos(), 1);
  });

  test('uma leitura acima do teto é confirmada: a segunda, boa, vale', async () => {
    const pedidos = comAtrasos([700, 5]);
    const r = await status.probePrimary('https://x.test/', 'Luca', { graveMs: 600 });
    assert.equal(r.status, 'up');
    assert.ok(r.rt < 600);
    assert.equal(pedidos(), 2);
  });

  test('lenta também na confirmação (perto do timeout): aí sim, degradado', async () => {
    const pedidos = comAtrasos([150]);
    const r = await status.probePrimary('https://x.test/', 'Luca', { graveMs: 100 });
    assert.equal(r.status, 'degraded');
    assert.match(r.detail, /muito lenta/);
    assert.equal(pedidos(), 2);
  });

  test('o teto está longe dos 2,5 s de antes e abaixo do timeout de 10 s', () => {
    assert.ok(status.LENTO_GRAVE_MS >= 5000 && status.LENTO_GRAVE_MS < 10000);
  });

  test('o healthz do fotos com KV/D1 lentos não vira degradado', () => {
    const h = { status: 200, json: { ok: true, kv: true, events: 3, d1: 'ok', kvLatencyMs: 900, d1LatencyMs: 2500 } };
    const r = status.healthInfra('infra', h);
    assert.equal(r.status, 'up', JSON.stringify(r));
  });
});

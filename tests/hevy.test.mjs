// hevy.lucafchala.com — o Worker do Deload Planner (site estático + proxy /v1).
//
// A regra que falha calada aqui é a do proxy: ele TEM de recusar (401) quem
// chega sem chave, sem falar com a API do Hevy. Se um dia responder 200 sem
// chave, o proxy virou um relé aberto e a linha precisa ficar amarela — e a
// sonda nunca pode mandar chave nenhuma, nem sair para api.hevyapp.com.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const status = await import('../functions/api/status.js');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const B = 'https://hevy.lucafchala.com';
const svc = () => status.SERVICES.find((s) => s.name === 'Hevy');
const PAGINA = (extra = '') => `<html>${extra} ${'x'.repeat(300)}</html>`;

/** O site de pé; `muda` troca a resposta de um caminho. */
function site(muda = {}) {
  const pedidos = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input?.url || input));
    pedidos.push({ host: url.host, path: url.pathname, headers: new Headers(init?.headers || input?.headers || {}) });
    if (muda[url.pathname]) return muda[url.pathname]();
    if (url.pathname === '/healthz') return new Response('ok', { headers: { 'content-type': 'text/plain' } });
    if (url.pathname === '/v1/workouts') return new Response('Missing api-key or Authorization header', { status: 401 });
    if (url.pathname === '/deload/') return new Response(PAGINA('Deload Planner for Hevy'), { headers: { 'content-type': 'text/html' } });
    return new Response(PAGINA('Hevy tools'), { headers: { 'content-type': 'text/html' } });
  };
  return pedidos;
}

const roda = async () => Promise.all(svc().checks(B, {}, {}));
const linha = (rows, trecho) => rows.find((r) => r.label.includes(trecho));

describe('Hevy (hevy.lucafchala.com)', () => {
  test('o serviço existe, com o marcador do hub, e a página o lista', () => {
    assert.equal(svc().url, B);
    assert.equal(svc().marker, 'Hevy tools');
  });

  test('tudo de pé: as três linhas ficam verdes', async () => {
    site();
    const rows = await roda();
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.status === 'up'), JSON.stringify(rows));
  });

  test('proxy sem chave que responde 200: amarelo (relé aberto), com o código no detalhe', async () => {
    site({ '/v1/workouts': () => new Response('{"workouts":[]}', { status: 200 }) });
    const r = linha(await roda(), 'proxy');
    assert.equal(r.status, 'degraded');
    assert.match(r.detail, /HTTP 200 \(esperado 401\)/);
  });

  test('Worker fora (5xx no /healthz): vermelho', async () => {
    site({ '/healthz': () => new Response('erro', { status: 502 }) });
    assert.equal(linha(await roda(), 'saúde').status, 'down');
  });

  test('/deload/ sem a ferramenta: amarelo', async () => {
    site({ '/deload/': () => new Response(PAGINA('outra coisa'), { headers: { 'content-type': 'text/html' } }) });
    assert.equal(linha(await roda(), 'Deload Planner').status, 'degraded');
  });

  test('a sonda não manda chave nem credencial, e só fala com o próprio domínio', async () => {
    const pedidos = site();
    await roda();
    assert.ok(pedidos.length >= 3);
    for (const p of pedidos) {
      assert.equal(p.host, 'hevy.lucafchala.com');
      assert.equal(p.headers.get('api-key'), null);
      assert.equal(p.headers.get('authorization'), null);
    }
  });
});

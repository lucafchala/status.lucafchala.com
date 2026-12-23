// O evento só para a turma do álbum (fotos v6.3.0): cada cartão com cadeado
// da linha do tempo tem de levar ao pedido de acesso, nunca às fotos. É uma
// regra que falha em silêncio — a página abre, em verde, com as fotos de uma
// festa que devia estar fechada —, então tem teste.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const status = await import('../functions/api/status.js');

const B = 'https://entrenos2026.com';
const L = 'evento só para a turma: fechado';
const CADEADO = '<!DOCTYPE html><main><form id="ac-form" data-slug="festa"></form><p>Pedir acesso</p></main>';
const indice = (...hrefs) => ({ text: `<main>${hrefs.map((h) => `<a class="al-card al-fechado" href="${h}"><b>Festa</b></a>`).join('')}<a class="al-card" href="/viagem">x</a></main>` });

const fetchReal = globalThis.fetch;
/** @type {string[]} */
let pedidos = [];
/** @param {(url: string) => Response} responde */
function site(responde) {
  pedidos = [];
  globalThis.fetch = async (i) => {
    const url = String(i?.url || i);
    pedidos.push(url);
    return responde(url);
  };
}
const pagina = (corpo, headers = {}) => new Response(corpo, { status: 200, headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store, no-cache', 'X-Robots-Tag': 'noindex, nofollow', ...headers } });
afterEach(() => { globalThis.fetch = fetchReal; });

describe('o evento fechado do álbum (checkEventosFechados)', () => {
  test('sem evento fechado no álbum: verde, sem requisição nenhuma', async () => {
    site(() => { throw new Error('não devia pedir'); });
    const r = await status.checkEventosFechados(L, B, indice());
    assert.equal(r.status, 'up');
    assert.equal(pedidos.length, 0);
  });

  test('a sonda principal sem corpo: ela já responde pela falha', async () => {
    site(() => { throw new Error('não devia pedir'); });
    assert.equal((await status.checkEventosFechados(L, B, { text: undefined })).status, 'up');
  });

  test('o cartão leva ao pedido de acesso, no-store e noindex: verde', async () => {
    site(() => pagina(CADEADO));
    const r = await status.checkEventosFechados(L, B, indice('/festa-de-formatura'));
    assert.equal(r.status, 'up');
    assert.deepEqual(pedidos, [`${B}/festa-de-formatura`]);
  });

  test('fotos na página do evento fechado: fora do ar, com um detalhe que não anuncia o vazamento', async () => {
    for (const vaza of ['<img src="https://lh3.googleusercontent.com/d/x=w480">', '<a href="https://drive.google.com/drive/folders/X">', '<img src="/f/ABC/480?k=1">']) {
      site(() => pagina(`<main>${vaza}</main>`));
      const r = await status.checkEventosFechados(L, B, indice('/festa'));
      assert.equal(r.status, 'down', vaza);
      assert.doesNotMatch(r.detail, /foto|aberto|vaz/i);
      assert.doesNotMatch(r.detail, /\//, 'o endereço do evento não vai aos inscritos');
    }
  });

  test('sem a tela do pedido, "fora do ar", cache compartilhado ou indexável: degradado', async () => {
    site(() => pagina('<main>O pedido de acesso está fora do ar agora.</main>'));
    assert.match((await status.checkEventosFechados(L, B, indice('/festa'))).detail, /fora do ar/);
    site(() => pagina(CADEADO, { 'Cache-Control': 'public, max-age=60' }));
    assert.equal((await status.checkEventosFechados(L, B, indice('/festa'))).status, 'degraded');
    site(() => pagina(CADEADO, { 'X-Robots-Tag': '' }));
    assert.equal((await status.checkEventosFechados(L, B, indice('/festa'))).status, 'degraded');
    site(() => new Response('erro', { status: 503 }));
    assert.equal((await status.checkEventosFechados(L, B, indice('/festa'))).status, 'down');
  });

  test('o cartão com o endereço inteiro: a sonda pede ao domínio do álbum, nunca a outro', async () => {
    site(() => pagina(CADEADO));
    await status.checkEventosFechados(L, B, indice('https://mal.example/festa'));
    assert.deepEqual(pedidos, [`${B}/festa`]);
  });

  test('no máximo três eventos fechados por varredura (o custo no fotos)', async () => {
    site(() => pagina(CADEADO));
    await status.checkEventosFechados(L, B, indice('/a', '/b', '/c', '/d', '/a'));
    assert.equal(pedidos.length, 3);
  });

  test('o serviço "Entre Nós" roda a sonda', () => {
    const svc = status.SERVICES.find((s) => s.name === 'Entre Nós');
    assert.equal(typeof svc.checks, 'function');
  });
});

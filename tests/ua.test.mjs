// As sondas se identificam (13/12/2026): sem User-Agent, cada varredura que
// abria entrenos2026.com virava "uma pessoa abriu a galeria" nas métricas do
// fotos. Com `lucafchala-status`, o fotos reconhece o robô e não conta.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const status = await import('../functions/api/status.js');
const fetchReal = globalThis.fetch;
afterEach(() => { globalThis.fetch = fetchReal; });

test('toda sonda manda o User-Agent do status', async () => {
  /** @type {Headers[]} */
  const vistos = [];
  globalThis.fetch = async (_i, init = {}) => {
    vistos.push(new Headers(init.headers || {}));
    return new Response('<main><form id="ac-form"></form><p>Pedir acesso</p></main>', { status: 200, headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
  };
  await status.checkEventosFechados('fechado', 'https://entrenos2026.com', { text: '<a class="al-card al-fechado" href="/festa"><b>Festa</b></a>' });
  assert.ok(vistos.length > 0, 'a sonda pediu a página');
  for (const h of vistos) assert.equal(h.get('User-Agent'), status.UA_STATUS);
  assert.match(status.UA_STATUS, /^lucafchala-status\//);
});

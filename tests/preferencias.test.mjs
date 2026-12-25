// O tema e o idioma valem para a rede toda, e a página pode voltar à tela sem
// rodar nada de novo: o navegador a guarda inteira para o botão Voltar, e uma
// aba fica aberta por horas. Sem reler o cookie, ela mostrava a escolha antiga
// e ninguém percebia nos testes, que sempre abrem a página do zero.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const ler = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const APP = ler('app.js');

function lfPrefs(potes) {
  const document = { documentElement: { setAttribute() {}, lang: '' }, get cookie() { return Object.entries(potes).map(([k, v]) => `${k}=${v}`).join('; '); } };
  const window = {};
  vm.runInNewContext(ler('tema.js'), { window, document, navigator: { language: 'pt-BR' }, location: { hostname: 'status.lucafchala.com', protocol: 'https:' }, localStorage: { getItem: () => null, setItem() {} }, fetch: () => new Promise(() => {}) });
  return window.lfPrefs;
}

function acompanha({ potes, tema, idioma }) {
  const i = APP.indexOf('function acompanhaEscolha()');
  assert.ok(i > 0, 'acompanhaEscolha sumiu do app.js');
  const trocas = [];
  const ctx = {
    window: { lfPrefs: lfPrefs(potes) }, lang: idioma,
    document: { documentElement: { getAttribute: () => tema } },
    toggleTheme: () => trocas.push('tema'), toggleLang: () => trocas.push('idioma'),
  };
  vm.runInNewContext(`${APP.slice(i, APP.indexOf('\n}\n', i) + 3)}\nacompanhaEscolha();`, ctx);
  return trocas.join(',');
}

test('a escolha feita em outro site é relida do cookie', () => {
  assert.equal(acompanha({ potes: { lf_theme: 'light', lf_lang: 'en' }, tema: 'dark', idioma: 'pt' }), 'tema,idioma');
  assert.equal(acompanha({ potes: { lf_theme: 'dark', lf_lang: 'en' }, tema: 'dark', idioma: 'pt' }), 'idioma');
  assert.equal(acompanha({ potes: { lf_theme: 'dark', lf_lang: 'pt' }, tema: 'dark', idioma: 'pt' }), '', 'igual não troca nada');
  assert.equal(acompanha({ potes: {}, tema: 'dark', idioma: 'pt' }), '', 'sem cookie não troca nada');
  assert.equal(acompanha({ potes: { lf_theme: 'azul', lf_lang: 'fr' }, tema: 'dark', idioma: 'pt' }), '');
});

test('a página relê ao voltar pelo botão Voltar e quando a aba reaparece', () => {
  assert.match(APP, /'pageshow', \(ev\) => \{ if \(ev\.persisted\) acompanhaEscolha\(\)/);
  const i = APP.indexOf("document.addEventListener('visibilitychange'");
  const ouvinte = APP.slice(i, APP.indexOf('\n});', i));
  assert.match(ouvinte, /return;\n {2}\}\n {2}acompanhaEscolha\(\);/, 'depois da saída da aba escondida');
});

// A página estática contra a CSP estrita do _headers.
//
// A política diz `script-src 'self'; style-src 'self'; font-src 'self'`, sem
// 'unsafe-inline'. Isso só vale enquanto nenhum arquivo servido trouxer script
// inline, atributo `on…`, atributo de estilo ou recurso de terceiro — e um
// deslize desses não quebra teste nenhum de função: quebra a página no
// navegador, calado (a lição mais cara do fotos, RETOMADA §5.1). Este arquivo
// confere o texto; a verificação de verdade é o navegador (ver o PR).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const raiz = new URL('../', import.meta.url);
const ler = (p) => readFileSync(new URL(p, raiz), 'utf8');
const HTML = ler('index.html');
const CSS = ler('app.css');
const JS = ler('app.js');
const HEADERS = ler('_headers');

const semComentarios = (js) => js.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

// Falha calada: nada quebra na tela, só o leitor de tela lê errado.
describe('rótulos para leitor de tela', () => {
  test('toda imagem com papel de img nasce com rótulo', () => {
    assert.doesNotMatch(HTML, /role="img"[^>]*aria-label=""/);
  });
  test('o botão de idioma diz no rótulo o texto que mostra (WCAG 2.5.3)', () => {
    const pares = [...JS.matchAll(/lang_btn: '(\w+)', lang_aria: '([^']+)'/g)];
    assert.equal(pares.length, 2);
    for (const [, texto, rotulo] of pares) assert.ok(rotulo.startsWith(texto), rotulo);
    const [, rotulo, texto] = HTML.match(/id="btn-lang"[^>]*aria-label="([^"]+)"[^>]*>([^<]+)</);
    assert.ok(rotulo.startsWith(texto), rotulo);
  });
});

describe('página estática × CSP estrita', () => {
  test('a CSP não tem unsafe-inline nem origem de terceiro', () => {
    const csp = HEADERS.match(/^\s+Content-Security-Policy:\s*(.+)$/m)[1];
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.doesNotMatch(csp, /googleapis|gstatic|https:\/\//);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /style-src 'self'(;|$)/);
    assert.match(csp, /font-src 'self'(;|$)/);
  });

  test('index.html: nenhum script ou estilo inline, nenhum atributo on… ou de estilo', () => {
    assert.doesNotMatch(HTML, /<style/i);
    assert.doesNotMatch(HTML, /\sstyle=/i);
    assert.doesNotMatch(HTML, /\son[a-z]+=/i);
    for (const tag of HTML.match(/<script\b[^>]*>/gi) || []) {
      assert.match(tag, /\ssrc="\/[^"]+"/, `script sem src: ${tag}`);
    }
    assert.doesNotMatch(HTML, /<script\b[^>]*>[^<\s]/i, 'script com corpo inline');
  });

  // Sem o 404.html, a Cloudflare Pages responde o painel, com 200, para qualquer endereço errado.
  test('404.html existe, não tem script e só carrega o que é da casa', () => {
    const html = ler('404.html');
    assert.doesNotMatch(html, /<script|<style|\sstyle=|\son[a-z]+=/i);
    for (const [, href] of html.matchAll(/<link\b[^>]*href="([^"]+)"/gi)) {
      assert.match(href, /^\//);
      assert.ok(existsSync(new URL('.' + href, raiz)), href);
    }
    assert.match(html, /<a href="\/">/);
  });

  test('index.html só carrega recursos da própria origem', () => {
    const recursos = [...HTML.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="([^"]+)"/gi)]
      .filter((m) => !/rel="(canonical|sitemap|author)"/.test(m[0]))
      .map((m) => m[1]);
    assert.ok(recursos.length >= 4);
    for (const r of recursos) assert.match(r, /^\//, `recurso de fora: ${r}`);
  });

  test('app.js não gera HTML com atributo de estilo ou handler inline', () => {
    const js = semComentarios(JS);
    assert.doesNotMatch(js, /style="/);
    assert.doesNotMatch(js, /\son[a-z]+="/);
  });

  test('cada fonte do app.css existe, está no preload certo, e o hash do nome é o do conteúdo', () => {
    const fontes = [...CSS.matchAll(/url\('(\/fonts\/[^']+\.woff2)'\)/g)].map((m) => m[1]);
    assert.equal(fontes.length, 2); // Inter + JetBrains Mono (código)
    for (const f of fontes) {
      const caminho = new URL('.' + f, raiz);
      assert.ok(existsSync(caminho), `${f} não existe`);
      // `immutable` no _headers só é seguro se o nome muda quando o conteúdo
      // muda: o hash no nome tem de ser o do arquivo.
      const hash = createHash('sha256').update(readFileSync(caminho)).digest('hex').slice(0, 10);
      assert.match(f, new RegExp(`\\.${hash}\\.woff2$`), `${f}: hash do conteúdo é ${hash}`);
    }
    for (const m of HTML.matchAll(/<link rel="preload" as="font"[^>]*href="([^"]+)"/g)) {
      assert.ok(fontes.includes(m[1]), `preload de fonte que o CSS não usa: ${m[1]}`);
    }
    assert.match(HEADERS, /\/fonts\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);
  });
});

describe('página de cancelamento (Function) × a mesma CSP', () => {
  test('sem estilo inline e sem fonte de terceiro', async () => {
    const { onRequestGet } = await import('../functions/api/unsubscribe.js');
    const res = await onRequestGet({
      request: new Request('https://status.lucafchala.com/api/unsubscribe?token=11111111-2222-3333-4444-555555555555'),
      env: { STATUS_KV: { async get() { return '[]'; } } },
    });
    const html = await res.text();
    assert.doesNotMatch(html, /<style|\sstyle=|googleapis|gstatic/i);
    assert.match(html, /href="\/cancelar\.css"/);
    const csp = res.headers.get('Content-Security-Policy');
    assert.match(csp, /style-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
  });

  // O leitor de tela usa o <main> para pular direto ao conteúdo. Estas duas
  // páginas nascem em Function, fora do que os testes de HTML estático leem.
  test('as duas páginas do link do e-mail dizem onde está o conteúdo', async () => {
    const env = { STATUS_KV: { async get() { return null; } } };
    for (const nome of ['unsubscribe', 'confirm']) {
      const { onRequestGet } = await import(`../functions/api/${nome}.js`);
      const res = await onRequestGet({ request: new Request(`https://status.lucafchala.com/api/${nome}?token=x`), env });
      const html = await res.text();
      assert.equal(html.match(/<main\b/g)?.length, 1, `${nome}: um <main>, e só um`);
      assert.match(html, /<main\b[\s\S]*<h1>[\s\S]*<\/main><\/body>/, `${nome}: o conteúdo inteiro dentro do <main>`);
    }
  });
});

// Contraste (WCAG 2.x) das cores do app.css, nos dois temas. As cores de
// estado antigas não passavam — `--down` dava 2,6:1 no escuro, abaixo até dos
// 3:1 de elemento gráfico — e ninguém percebe contraste ruim num teste de
// função. Este lê os tokens do CSS e mede.
function tokens(css, seletor) {
  const bloco = css.slice(css.indexOf(seletor + ' {'));
  const corpo = bloco.slice(bloco.indexOf('{') + 1, bloco.indexOf('}'));
  return Object.fromEntries([...corpo.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
}
function luminancia(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contraste(a, b) {
  const [x, y] = [luminancia(a), luminancia(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

describe('contraste AA das cores do painel', () => {
  const escuro = tokens(CSS, ':root');
  const claro = { ...escuro, ...tokens(CSS, '[data-theme="light"]') };
  for (const [nome, t] of [['escuro', escuro], ['claro', claro]]) {
    test(`tema ${nome}: texto e estados ≥ 4,5:1 sobre o fundo e os painéis`, () => {
      for (const fg of ['text', 'muted', 'accent', 'up', 'degraded', 'down']) {
        for (const bg of ['bg', 'panel']) {
          const c = contraste(t[fg], t[bg]);
          assert.ok(c >= 4.5, `--${fg} sobre --${bg}: ${c.toFixed(2)}:1`);
        }
      }
    });
    test(`tema ${nome}: texto sobre as faixas coloridas e os ícones ≥ 4,5:1`, () => {
      for (const s of ['up', 'degraded', 'down']) {
        for (const fg of ['text', 'muted']) {
          const c = contraste(t[fg], t[`${s}-fundo`]);
          assert.ok(c >= 4.5, `--${fg} sobre --${s}-fundo: ${c.toFixed(2)}:1`);
        }
        const ic = contraste(t.bg, t[s]);
        assert.ok(ic >= 4.5, `ícone (--bg) sobre --${s}: ${ic.toFixed(2)}:1`);
      }
      const botao = contraste(t.bg, t.accent);
      assert.ok(botao >= 4.5, `botão primário (--bg sobre --accent): ${botao.toFixed(2)}:1`);
    });
  }
});

test('cores forçadas: as marcas feitas só de fundo mantêm a cor', () => {
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const regra = css.match(/([^{}]*)\{ forced-color-adjust: none; \}/);
  assert.ok(regra, 'sem a regra, o alto contraste do Windows apaga as barras e os medidores');
  const lista = regra[1].replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((s) => s.trim());
  for (const s of ['.b', '.b-amostra', '.marca-ponto', '.janela-barra', '.quota-bar']) assert.ok(lista.includes(s), s);
});

test('pular para o conteúdo: legível também com o mouse em cima', () => {
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  assert.match(css, /\.pular:hover \{ color: var\(--bg\); \}/, 'sem a regra, o `a:hover` geral dá 1,1:1');
});

// Texto ampliado (o "aA" do iPhone, a letra grande do Android): a linha que não
// quebra põe o estado em cima do nome do serviço. E o número das cotas, com
// largura fixa, passava da tela numa janela de 960 px, no tamanho normal.
test('texto ampliado: as linhas quebram, e o número das cotas ocupa o que precisa', () => {
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const regra = (s) => css.split('\n').find((l) => l.startsWith(`${s} {`)) ?? '';
  for (const s of ['.comp-linha', '.lat', '.quota']) assert.match(regra(s), /flex-wrap: wrap/, s);
  assert.match(regra('.quota-val'), /flex: 0 0 auto/);
  assert.match(regra('.anel'), /width: calc\(\d+em/, 'em px o texto ampliado vaza do anel');
});

// A faixa do álbum tem cores fixas (azul do colégio, branco) e é um <a>. O
// `a:hover` global (especificidade 0,1,1) vence um `color: inherit` no
// .destaque-link (0,1,0): no hover, o título virava --accent-forte sobre o
// azul (1,5:1) e só o navegador mostrava. O branco tem de estar preso também
// no :hover.
test('faixa do álbum: o título continua branco no hover (o a:hover global não vence)', () => {
  assert.match(CSS, /\.destaque-link:hover\s*[,{][^}]*color:\s*#fff/);
  assert.ok(contraste('#ffffff', '#243580') >= 4.5);
});

// `t(chave)` é a tradução, e quase toda linha de app.js a chama. Uma variável
// local chamada `t` (um tempo, uma tendência) esconde a função no escopo
// dela, e a primeira chamada ali vira "t is not a function" — foi o que deixou
// "Tempo de resposta" vazio e a página dizendo "sem resposta do servidor" a
// cada atualização (renderLatency, 2026-09). Nada no servidor pega isso, e o
// navegador só mostra no console; por isso a regra vira teste.
describe('app.js: a tradução t() não é sombreada', () => {
  const js = semComentarios(JS);
  const temT = (lista) => lista.split(',').some((p) => /^\s*(\.\.\.)?t\s*(=.*)?$/.test(p));

  test('nenhuma declaração const/let/var chamada t', () => {
    assert.deepEqual(js.match(/\b(?:const|let|var)\s+t\b(?!\w)/g) || [], []);
  });

  test('nenhum parâmetro chamado t (function, arrow, catch)', () => {
    const achados = [];
    for (const m of js.matchAll(/\bfunction\b\s*(\w*)\s*\(([^)]*)\)/g)) if (temT(m[2])) achados.push(m[0]);
    for (const m of js.matchAll(/\(([^()]*)\)\s*=>/g)) if (temT(m[1])) achados.push(m[0]);
    for (const m of js.matchAll(/(?<![\w$.])t\s*=>/g)) achados.push(m[0]);
    for (const m of js.matchAll(/\bcatch\s*\(\s*t\s*\)/g)) achados.push(m[0]);
    assert.deepEqual(achados, []);
  });

  test('a própria função t continua existindo, uma vez só', () => {
    assert.equal((js.match(/\bfunction t\(/g) || []).length, 1);
  });
});

test('/api/status não manda CORS: outro site lê o /api/resumo, nunca o que varre (#57)', () => {
  const src = readFileSync(new URL('../functions/api/status.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /Access-Control-Allow-Origin/);
});

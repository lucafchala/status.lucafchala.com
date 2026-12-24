# CLAUDE.md — status.lucafchala.com

The ecosystem's status page: a static page plus Cloudflare Pages Functions that sweep every `*.lucafchala.com` service, keep history, and email alerts. It's the only repo in the ecosystem with real server code. Read `README.md` (long, but it's the spec) before changing the sweep or the alert path. Code comments are in Portuguese; keep new ones in the same language and tone (explain *why*, not what).

## Map

| File | Role |
|---|---|
| `index.html`, `app.js`, `app.css`, `tema.js`, `uptime.js` | Page. `uptime.js` is the meter's math (mean / window / colour thresholds) and the daily bars' colour (`classeDia`: the day follows the same ruler as the meter, turning amber again only when slow sweeps are ≥ 5 % of the day — `LIMIAR_LENTAS`), shared by `app.js`, `resumo.js` and `retrato.js` — change the rule there, not in either caller. `tema.js` is sync in `<head>` (theme/lang before paint, `window.lfPrefs`); `app.js` does everything else |
| `404.html` | Wrong address. Without it, Cloudflare Pages answers `index.html` with a 200 for any path. No script; styled by `cancelar.css` |
| `functions/api/status.js` | `SERVICES` (what's checked, the markers), the sweep (`varrer`), change detection and alerts (`detectAndNotify` → `sendAlerts`) |
| `functions/api/painel.js` | Everything the page reads, in one call (same origin only: no CORS, ~90 KB) |
| `functions/api/resumo.js` | Tiny public summary with `Access-Control-Allow-Origin: *` for other sites (dash's status dots, plus `uptime: { h24, h48 }`; the homepage no longer shows live status). Reads D1 only; never sweeps |
| `functions/api/destaque.js` | fotos' album launch notice, fetched **server-side** from `fotos.lucafchala.com/api/destaque` and sanitised; same origin only, no CORS. Drawn by `app.js` (`mostraDestaque` / `pintaDestaque`) into `#destaque` |
| `functions/api/retrato.js` | D1 snapshot, global sweep lock, bars |
| `functions/api/subscribe.js` / `confirm.js` / `unsubscribe.js` | Double opt-in sign-up, confirmation, RFC 8058 unsubscribe |
| `functions/api/third-party-status.js`, `quota-stats.js`, `status-history.js`, `latency-trends.js`, `healthz.js` | The other sections |
| `agendador/` | Cron Worker that requests a sweep every 10 min |
| `scripts/vigia.mjs` + `.github/workflows/monitor.yml` | Watchdog outside Cloudflare |
| `tests/*.test.mjs` | `node --test tests/*.test.mjs` — no package.json, no deps. `monitor.test.mjs` also pins fotos v3: galleries without `noindex` (`checkGaleriaIndexavel`). `regua.test.mjs` pins the three rulers that fail silently: the day bar's colour, fotos' `/dashboard` behind Cloudflare Access, and Cloudflare‑Brazil (GRU rules). `fechado.test.mjs` pins the album's members-only event: closed, access form up. `lentidao.test.mjs` pins that slowness alone is not `degraded` (only > `LENTO_GRAVE_MS` after a second probe). `ua.test.mjs` pins the probes' User-Agent. `guardas.test.mjs` holds the rules that survived a mutation pass on 2026-12-24 (break one line, see if a test notices): new server code should be checked the same way. `hevy.test.mjs` pins hevy.lucafchala.com's proxy probe: sent with no key, `/v1` must answer 401 (200 = open relay = degraded) |

## Rules

- **Markers are contracts.** Each entry in `SERVICES` has a `marker` that must appear on that site (`Luca`, `Painel`, `Paste`, `url.lucafchala.com`, `Chaves`, `subs`, `Hevy tools` on hevy.lucafchala.com (the hub's title; its `/v1` proxy is probed with **no key** and must answer 401 — never add a key to that probe), `Luca Ferriani Chala` in proof's `.txt`, `Entre Nós` on entrenos2026.com — fotos' "em breve" page before the album's launch, the album after it, …). A service can instead set `acesso: true` (fotos' `/dashboard`, "Fotos — Dashboard"): it has **no marker** — it's checked by the Cloudflare Access 302 (`probeAcesso` → `avaliarAcesso` in `status.js`), and the old `/dashboard/login` marker is no longer the contract. Don't add a marker behind an Access gate — no probe sees that body. The other repos' CLAUDE.md files tell their authors not to remove them; don't change them here without changing the site. This page's own marker is `monitoramento de serviços`, kept in the static footer outside `data-i18n` (CI checks it).
- **CSP is strict:** `script-src 'self'; style-src 'self'; font-src 'self'`, no third-party origin (`tests/pagina.test.mjs`). No inline `<script>`, no `on*=`, no `style=` (including in HTML built by `app.js` — set widths with CSSOM). Events go through `data-action` + one delegated listener. Every `<script>` has `data-cfasync="false"`.
- **KV writes are the scarce resource** (shared account-wide with fotos: 1M/month on Workers Paid since 2026-12-01, billed beyond that; 1k/day if the account ever goes back to the free plan). Steady state must cost zero writes: `last_status` only on a real change, `alert_pending` only on a failed send, latency at most every ~30 min. With `STATUS_DB`, `last_status` and `history` live in D1's `estado` table (`lerEstado`/`gravarEstado` in `retrato.js`; a key D1 lacks is still read from KV, never written there; `subscribers` is the exception, it keeps a KV copy), so a flapping service costs zero KV writes (#55). `tests/monitor.test.mjs` counts writes.
- **Alerts:**
  - cooldown key `notify_sent:{name}:{to}`;
  - the cooldown postpones, never discards: a repeat inside the hour goes to `alert_adiado` (`estado` in D1, so flapping still costs no KV write) and is sent when the hour ends if still true;
  - `subscribers` is changed only through `mudarInscritos` (`retrato.js`): with `STATUS_DB` it is a compare-and-swap on D1's `estado`, KV is just a copy. Never read, edit and `put` it by hand, or two sign-ups at once lose one — `tests/inscritos.test.mjs`;
  - an unreadable `subscribers` is not an empty one: the owner is mailed, the rest waits in `alert_pending` (`dest: ['*inscritos']`);
  - the cooldown is written only after Resend accepts at least one batch;
  - batches of ≤ 100, spaced ~600 ms apart; a refused batch is retried for **its recipients only** (`dest` in `alert_pending`), never the whole list — `tests/alertas.test.mjs` (#56);
  - `cota ·` / `TLS ·` rows go only to `NOTIFY_TO`;
  - every call to Resend carries `AbortSignal.timeout`: without it a silent Resend loses the alert, since `last_status` has already advanced;
  - never let a client request shape an email.
- **Public endpoints don't leak internals.** No binding names or subscriber counts in `/api/status`, `/api/healthz` (detail only with `X-Status-Token` = `STATUS_ADMIN_TOKEN`) or `/api/subscribe` errors. Raw upstream errors go to `console.error`.
- **Quotas follow the plan the account pays for.** `LIMITS` in `quota-stats.js` is what Workers Paid includes per calendar month (UTC); `period: 'mes'` rows never go `down`, because passing the allowance is billed, not blocked. Change of plan → change `LIMITS`, the page note and the README together. `tests/cota-mensal.test.mjs` pins it.
- **D1 storage is a size, not a flow.** `usage.d1Storage` (quota `d1Storage`, 5 GB) comes from `d1StorageAdaptiveGroups` (`max { databaseSizeBytes }`, dimensions `databaseId`, `date`), separate from the rows query: per database, the size on the most recent date of a 3‑day window, summed across databases (`somaTamanhoD1` in `quota-stats.js`). Never sum the series, and no data (empty or GraphQL error, listed in `errors[]` as `D1 storage`) stays `unknown`, never 0. It sat unfilled for months and showed "sem dados" without anyone noticing; `tests/d1-armazenamento.test.mjs` pins it.
- **Homelab is read, not probed.** Its state comes from the `homelab-vigia` Worker (`HOMELAB_STATUS_URL`, `lerVigiaHomelab`). Never probe the tunnel from here, and never show any homelab address (the row has `url: ''`). Watchdog unreachable → `unknown`, never `down`.
- **A members-only event must stay closed.** `checkEventosFechados` (on "Entre Nós") follows each padlock card of the album timeline and fails `down` if the page has a photo or Drive link instead of fotos' access-request form. Contracts with fotos: the card class `al-card al-fechado` and `id="ac-form"`. The detail stays neutral ("página inesperada"): service rows reach subscribers. At most 3 events per sweep, album domain only. `tests/fechado.test.mjs` pins it.
- **D1 down means no alerts.** When `STATUS_DB` is bound but throws, `/api/status` still sweeps for the page but skips `detectAndNotify`: the only `last_status` left to compare with is KV's, frozen since #55, and it used to mail false recoveries. And a queued alert whose row is unread in this sweep waits in `alert_pending`, with no extra KV write. `tests/alertas.test.mjs`.
- **Slowness is not an outage.** `probePrimary` never returns `degraded` for a merely slow response: the probe runs from a Cloudflare colo, and one slow reading used to mean two e-mails and an amber page for a site that was fine. Only `rt` > `LENTO_GRAVE_MS` (8 s), still so on a second probe in the same sweep (no stored state), is `degraded`. Don't bring back per-service latency budgets (fotos' 1500 ms is gone), nor KV/D1/Resend latency as a failure — show the number, don't judge it. `rt` keeps feeding the trends. `tests/lentidao.test.mjs`.
- **Unknown is not up.** Anything unread (a third-party page that 403s, a quota dataset that failed, a cert the token can't see) is `unknown`, not green and not red. It also never erases a failure: `worst()` ignores it (it used to turn a service that was down into "operacional"), and `detectAndNotify` keeps the last known state of an `unknown` row, service or quota/TLS. `tests/alertas.test.mjs`.
- **Unreadable is not empty.** Before writing over `last_status`, `history` or the latency series, the read must have worked (`{ estrito: true }` in `readHistory`/`readLatency`); only a corrupt value is overwritten. A refused `last_status` write is retried every sweep until accepted (`_fallback.lastStatus`). `tests/alertas.test.mjs`.
- **Cloudflare (Brazil): São Paulo (GRU) rules.** `estadoBrasil` in `third-party-status.js` returns GRU's state (unknown GRU status stays `unknown`), not the worst of the ~30 Brazil PoPs; the others weigh only when the problem is broad — ≥ 1/3 of them non‑operational → at least degraded, ≥ 1/2 in `major_outage` → down. The description still lists every affected PoP. `tests/regua.test.mjs` pins it.
- **fotos' launch notice comes in server-side, never as fotos' script.** The other sites load `https://fotos.lucafchala.com/destaque.js`; this one can't (CSP above), so `functions/api/destaque.js` fetches fotos' `/api/destaque` and `app.js` draws the strip. Treat fotos' answer as foreign data: only known album hosts (`HOSTS_DE_ALBUM`) may become the link, text is capped, and any failure is `{ ativo: false }`. **A new album domain in fotos (`DOMINIOS_DE_ALBUM`) must be added to `HOSTS_DE_ALBUM`**, or the strip silently disappears for it. `tests/destaque.test.mjs` pins it.
- **Other sites read `/api/resumo`, never `/api/painel` or `/api/status`.** `/api/status` can sweep; the painel is heavy. Anything cross-origin must stay read-only, small, cached and CORS-open.
- **Uptime averages skip missing data.** The meter (and `/api/resumo`'s `uptime`) averages only services/periods that have a reading; no data is `null`/neutral, never 100 %. Colour thresholds: ≥ 99.9 green, ≥ 99 amber, else red. The 90‑day daily bars obey the same ruler per day (`classeDia` in `uptime.js`, used by `barrasDiarias` in `retrato.js`): the day's availability (non‑offline sweeps / total) gets the meter's thresholds, and an already‑green day only turns amber when slow sweeps are ≥ 5 % of the day (`LIMIAR_LENTAS`) — a single outage of 144 is amber, two are red; `lentas`/`fora` stay in the bar's tip. One implementation: `uptime.js`; `tests/uptime.test.mjs` and `tests/regua.test.mjs` pin it.
- **GET never mutates.** Confirm and unsubscribe show a button on GET; the POST acts.
- **i18n:** page chrome strings live in `S.pt` / `S.en` (`t(key, …)`), static markup uses `data-i18n` / `data-i18n-attr` with the PT text in the HTML and EN in `HTML_EN`. Server-provided text stays PT.
- **Prefs:** `lf_theme` / `lf_lang` cookies on `.lucafchala.com`, shared with every sibling site.

## Document everything (standing rule)

Every change leaves its trace in the docs **in the same PR** — never "later":

- `README.md` is the spec: endpoint table, file structure, behaviour sections. A new/changed endpoint field, file, test or UI behaviour goes there.
- This file: the **Map** (new file → new row), a **Rule** for any invariant someone could break silently, and this checklist if the process changed.
- A comment in the code for the *why* (Portuguese), and a test for any rule that fails silently.
- Touched a contract other repos read (`/api/resumo`, markers, cookies)? Say so in the PR and in the README, and tell the user which sibling repo needs the matching change — don't assume it was made.
- The PR body lists what was and wasn't verified (tests, real-browser check, what ran only on mock data).

## Checks

Run `node --test tests/*.test.mjs` and the steps in `.github/workflows/checks.yml` before pushing. For UI changes, also load the page in a real browser under the `_headers` CSP: a CSP violation only shows up there.

## SEO

The head carries `robots` (with `max-image-preview:large`), Open Graph / Twitter tags (image: the shared card on lucafchala.com) and `<link rel="author" href="https://lucafchala.com/">`. `rel="author"` doesn't load anything, so `tests/pagina.test.mjs` exempts it from the same-origin resource rule like `canonical` and `sitemap`. No JSON-LD here: the test above forbids any inline `<script>` body. Bump `lastmod` in `sitemap.xml` when the page changes. The title and the footer keep the full name, *Luca Ferriani Chala*: people look for him by name (lucafchala.com README → "Being found by name").

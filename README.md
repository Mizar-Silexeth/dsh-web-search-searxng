<div align="center">

# dsh-web-search-searxng

**Local-first web search for DeepSeek Harness — without the official paid search turn.**

[![Release](https://img.shields.io/github/v/release/Mizar-Silexeth/dsh-web-search-searxng)](https://github.com/Mizar-Silexeth/dsh-web-search-searxng/releases)
[![License](https://img.shields.io/badge/license-BSD--3--Clause-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-49%2F49-brightgreen.svg)](tests/search-quality.test.mjs)

</div>

`dsh-web-search-searxng` replaces DSH's default `web_search` backend with a self-hosted SearXNG pipeline. It rewrites noisy questions, routes each query to the most suitable sources, filters irrelevant results, fuses multiple rankings, and optionally reads page bodies — all without sending a search through DeepSeek's official API.

> **Privacy boundary:** queries stay between DSH, this provider, your local SearXNG, and the search engines you configure. No DeepSeek official search request is made.

---

## Why this exists

The default search path is capable, but it has two practical problems:

1. **Cost** — a search can become a full model turn on the official API.
2. **Quality variance** — a single keyword engine often returns dictionary entries, homepages, or off-site results for technical questions.

This provider treats search as a **retrieval pipeline**, not a single HTTP request.

### Before / after

| Query | Before | After |
|---|---|---|
| `为什么 node fetch 在 macOS 上 DNS 解析慢` | “为” dictionary pages | Node.js / GitHub / DNS material |
| `site:github.com langchain` | Off-site LangChain pages | GitHub repository links |
| `RULER benchmark long context synthetic tasks github NVIDIA` | “Ruler” dictionary | NVIDIA/RULER and related repositories |
| `MemBench LLM memory` | Generic benchmark pages | Arxiv paper results |
| `DeepBinDiff Learning Program-Wide Code Representations for Binary Diffing` | Unrelated results | DOI / conference paper result |

---

## How it works

![Architecture](docs/architecture.svg)

1. **Rewrite** — remove question filler and generate compact identifier variants.
2. **Route** — send the query to GitHub, npm, Arxiv, Crossref, Google News, or general web engines.
3. **Retrieve** — query local SearXNG with per-source timeouts and fallback channels.
4. **Filter** — require entity/version coverage and reject irrelevant candidates.
5. **Fuse** — combine rankings with Reciprocal Rank Fusion.
6. **Enrich** — optionally read top pages with SSRF and size guards.

---

## Quick start

### 1. Install SearXNG

Use a local SearXNG instance bound to `127.0.0.1:8888`.

Copy the bundled engines and example configuration:

```bash
cp deploy/searxng/engines/*.py /path/to/searxng/searx/engines/
cp deploy/searxng/settings.example.yml /path/to/searxng/settings.yml
```

Generate a real SearXNG secret:

```bash
openssl rand -hex 32
```

Put the generated value into `settings.yml`.

Apply the two compatibility patches if your SearXNG version needs them:

```bash
cd /path/to/searxng
patch -p1 < /path/to/dsh-web-search-searxng/deploy/searxng/patches/network-impersonate.patch
patch -p1 < /path/to/dsh-web-search-searxng/deploy/searxng/patches/brave-absolute-url.patch
```

Start SearXNG and verify the JSON endpoint:

```bash
curl 'http://127.0.0.1:8888/search?q=searxng&format=json'
```

### 2. Install the DSH plugin

From the release directory:

```bash
npm install
npm run build
npm test
```

Add the package to your DSH profile:

```bash
cd ~/.dsh/profiles/web
npm install /path/to/dsh-web-search-searxng
```

Then add the bundle to `package.json`:

```json
{
  "dependencies": {
    "@dsh-external/dsh-web-search-searxng": "file:/path/to/dsh-web-search-searxng"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@dsh-external/dsh-web-search-searxng"
      ]
    }
  }
}
```

### 3. Select the provider

In your profile's `cordis.patch.yml`:

```yaml
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: searxng
```

If you also use the companion cross-origin fetch provider, keep:

```yaml
    fetchProvider: cross-origin
```

Restart DSH after changing the profile composition.

---

## Configuration

Minimal configuration:

```yaml
- id: web-search-searxng
  name: "@dsh-external/dsh-web-search-searxng"
  config:
    baseURL: http://127.0.0.1:8888
    maxResults: 8
    enrichTop: 2
```

Full engine set:

```yaml
- id: web-search-searxng
  name: "@dsh-external/dsh-web-search-searxng"
  config:
    baseURL: http://127.0.0.1:8888
    timeoutMs: 15000
    retryBudgetMs: 30000
    maxResults: 8
    maxTotalChars: 12000
    language: auto
    safeSearch: 0
    engines:
      - bingrss
      - brave
      - braveproxy
      - githubhtml
      - githubproxy
      - googlenews
      - arxiv
      - crossref
      - npmsearch
    enrichTop: 2
    enrichTimeoutMs: 4000
    enrichChars: 800
    enrichBudgetMs: 5000
    distillQueries: 0
```

### Options

| Option | Default | Purpose |
|---|---:|---|
| `baseURL` | `http://127.0.0.1:8888` | Local SearXNG endpoint |
| `timeoutMs` | `15000` | Single upstream attempt timeout |
| `retryBudgetMs` | `30000` | Total retry budget |
| `maxResults` | `8` | Result limit |
| `maxTotalChars` | `12000` | Global character budget across titles, URLs, and summaries |
| `language` | `auto` | Search language |
| `safeSearch` | `0` | Safe-search level |
| `engines` | `[]` | Empty uses built-in routing |
| `enrichTop` | `2` | Pages to enrich |
| `enrichTimeoutMs` | `4000` | Per-page timeout |
| `enrichChars` | `800` | Summary length cap |
| `enrichBudgetMs` | `5000` | Total enrichment budget |
| `distillQueries` | `0` | Optional local-LLM rewriting |

Local-LLM distillation is optional. To enable it, run an OpenAI-compatible local model and set `distillQueries` plus `distillModel`. Deterministic rewriting works without any model.

---

## Source routing

| Query shape | Primary route |
|---|---|
| npm/package name | npm Registry |
| Explicit GitHub/repo | GitHub HTML → proxy fallback |
| Cache/DNS/format topics | GitHub → general web |
| Paper title | Arxiv / GitHub / Crossref |
| News/blog/security advisory | Google News |
| General English/mixed | Brave → proxy fallback → Bing |
| Pure Chinese | Bing RSS |

Specialised sources are tried first. If they cannot produce a relevant result, the provider falls back or returns a successful empty `sources: []` response — it never silently returns unrelated generic results.

---

## Quality and safety

- **Real-query evaluation** — tested against historical DSH searches, not only synthetic examples.
- **Strict relevance** — entity/version coverage is required; identifier-aware matching avoids substring false positives such as `MemBench` → `Arm-membench`.
- **Strict `site:`** — off-site results are never presented as on-site results; exact `site:github.com/owner/repo` queries return the repository directly.
- **Documentation-aware routing** — API/docs/reference queries use general web search instead of paper or repository indexes.
- **Product-query routing** — consumer names such as `MacBook`, `MagSafe`, and `MacRumors` no longer trigger GitHub search; long product/review queries no longer trigger Arxiv.
- **Bounded latency** — a 3-search semaphore, congestion fast path, Bing-first staged fallback, serialised queues, graded engine cooldowns, caching, and a 30-second total deadline.
- **Agent-sized output** — snippet/summary deduplication plus a global `maxTotalChars` budget.
- **Useful page text** — lightweight extraction preserves headings, lists, and fenced code.
- **Page cache + singleflight** — repeated enrichment requests reuse a bounded 5-minute cache and share in-flight fetches.
- **SSRF-safe enrichment** — DNS checks, private-range blocking, per-hop redirect validation, and a 2 MiB body limit.
- **Honest empty results** — reachable engines with no relevant candidates return `sources: []`; network failures remain errors.

Current verification:

- Unit tests: **63/63**
- Latest strict regression: **10/11** (the remaining miss was latency-only; results were relevant)
- Historical 12-query evaluation: **9/12** in the latest upstream-variable run; failures were 30-second deadline cases, not off-site leakage

Details: [docs/SEARCH_QUALITY.md](docs/SEARCH_QUALITY.md)

---

## Troubleshooting

### `configured web provider "searxng" is not registered`

The package is installed but the bundle is not active. Check that:

1. `@dsh-external/dsh-web-search-searxng` is in `dsh.profile.bundles`.
2. A `link:` dependency still points to an existing directory.
3. The runtime entry `lib/index.cjs` exists. Version 0.2.0 ships a CommonJS bundle because DSH's hot-reload path can reject ESM entries with `ERR_REQUIRE_CYCLE_MODULE`.

Then reload the plugin entry. A full DSH restart is not required.

### `No relevant results`

This is a successful empty response, not a network failure. Check that the expected engines are enabled:

```bash
curl http://127.0.0.1:8888/config
```

Then try the same query directly:

```bash
curl -G 'http://127.0.0.1:8888/search' \
  --data-urlencode 'q=your query' \
  --data 'format=json'
```

### `engines unresponsive` / `Suspended`

The upstream exit is rate-limited. Wait for the cooldown, enable the proxy fallback engines, or reduce query concurrency.

### Brave SSL errors

Set an explicit CA bundle in the Brave engine network configuration:

```yaml
network:
  impersonate: safari
  enable_http2: true
  verify: /etc/ssl/cert.pem
```

### Malformed `http:///go/v1/...` URLs

Apply `deploy/searxng/patches/brave-absolute-url.patch`.

---

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
node scripts/quality-check.mjs --delay-ms 5000
```

If the DSH checkout is not in a standard location:

```bash
DSH_CHECKOUT=/path/to/deepseek-harness npm run build
```

---

## Repository layout

```text
src/                 DSH provider source
lib/                 Built JavaScript and type declarations
scripts/             Build, typecheck, and quality regression scripts
tests/               Unit and regression tests
deploy/searxng/      Example settings, custom engines, compatibility patches
docs/                Architecture, quality, and benchmark notes
```

---

## License

- DSH plugin source: **BSD-3-Clause** — [LICENSE](LICENSE)
- SearXNG engines: **AGPL-3.0-or-later** — [engine license](deploy/searxng/engines/LICENSE.AGPL-3.0)

The engines run as a separate SearXNG process and are not linked into the plugin. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

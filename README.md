# dsh-web-search-searxng

A local-first `web_search` provider for **DeepSeek Harness (DSH)**. It routes searches through a self-hosted SearXNG instance and adds deterministic query rewriting, relevance filtering, reciprocal-rank fusion, specialised source routing, rate limiting, caching, and SSRF-safe page enrichment.

No DeepSeek official search request is made. Search queries stay between DSH, the local provider, and the configured search engines.

## Features

- **Local SearXNG backend** — no paid search API and no official DeepSeek search turn.
- **Deterministic query rewriting** — removes question filler and generates compact/identifier variants without requiring an LLM.
- **Relevance gate** — rejects dictionary/homepage noise instead of falling back to an all-irrelevant result set.
- **RRF reranking** — fuses original, rewritten, multi-engine, and multi-source results.
- **Specialised routing** — GitHub, npm, Arxiv, Crossref, Google News, and general web queries use the most suitable sources first.
- **Dual-channel fallbacks** — direct and proxy instances for Brave and GitHub reduce single-exit failures.
- **Rate limiting and caching** — serialised Brave/GitHub queues and a short successful-result cache limit upstream bursts.
- **Safe enrichment** — DNS/private-range checks, per-hop redirect validation, and a 2 MiB response limit.
- **Strict `site:` handling** — off-site results are never presented as on-site results.

## Architecture

```text
DSH web_search
  -> dsh-web-search-searxng
  -> query rewrite + source routing
  -> local SearXNG (:8888)
       -> bingrss
       -> brave / braveproxy
       -> githubhtml / githubproxy
       -> googlenews
       -> arxiv / crossref
       -> npmsearch
  -> relevance gate + RRF
  -> optional SSRF-safe enrichment
```

## Requirements

- DeepSeek Harness with Cordis plugin support
- Node.js 22+
- A local SearXNG instance bound to `127.0.0.1`
- Optional: a local HTTP proxy (for example Clash on `127.0.0.1:7897`) for proxy fallback engines

The plugin itself does not require an API key.

## Install

### 1. Build from source

```bash
npm install
npm run build
npm run typecheck
npm test
```

`lib/` is included in the repository, so a build is optional if you only want to install the plugin.

### 2. Install into a DSH profile

Link or copy this directory into your profile's `node_modules`, then add the bundle to the profile composition. The package name is:

```text
@dsh-external/dsh-web-search-searxng
```

Select the provider in your profile patch:

```yaml
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: searxng
    fetchProvider: cross-origin
```

Restart DSH after changing the profile composition.

## SearXNG setup

1. Copy the custom engines from `deploy/searxng/engines/` into your SearXNG `searx/engines/` directory.
2. Apply the compatibility patches in `deploy/searxng/patches/` if your SearXNG version does not already include them:
   - `network-impersonate.patch` allows per-engine `impersonate` settings.
   - `brave-absolute-url.patch` normalises Brave `/go/v1/...` result URLs.
3. Copy `deploy/searxng/settings.example.yml` to your SearXNG `settings.yml`.
4. Replace `secret_key` with a random value:

   ```bash
   openssl rand -hex 32
   ```

5. Remove `braveproxy` / `githubproxy` if you do not use a local proxy.

The engines under `deploy/searxng/engines/` are AGPL-3.0-or-later; the DSH plugin is BSD-3-Clause. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Configuration

| Field | Default | Meaning |
|---|---:|---|
| `baseURL` | `http://127.0.0.1:8888` | SearXNG base URL |
| `timeoutMs` | `15000` | Single upstream attempt timeout |
| `retryBudgetMs` | `30000` | Total retry budget per query |
| `maxResults` | `8` | Default result limit |
| `language` | `auto` | SearXNG language |
| `safeSearch` | `0` | SearXNG safe-search level |
| `engines` | `[]` | Empty uses built-in routing; otherwise restricts available engines |
| `enrichTop` | `2` | Number of result pages to enrich |
| `enrichTimeoutMs` | `4000` | Per-page enrichment timeout |
| `enrichChars` | `800` | Maximum summary characters |
| `enrichBudgetMs` | `5000` | Total enrichment budget |
| `distillQueries` | `0` | Optional local-LLM query distillation; disabled by default |
| `distillBaseURL` | `http://127.0.0.1:18081/v1` | OpenAI-compatible local model endpoint |
| `distillModel` | `""` | Model name; required when distillation is enabled |
| `distillTimeoutMs` | `2500` | Distillation timeout |

Example with optional local distillation:

```yaml
- id: web-search-searxng
  name: "@dsh-external/dsh-web-search-searxng"
  config:
    baseURL: http://127.0.0.1:8888
    engines: [bingrss, brave, braveproxy, githubhtml, githubproxy, googlenews, arxiv, crossref, npmsearch]
    enrichTop: 2
    distillQueries: 0
```

## Query routing

| Query type | Primary sources |
|---|---|
| npm/package name | `npmsearch` |
| Explicit GitHub/repo | `githubhtml` → `githubproxy` → site-scoped Brave |
| Technical cache/DNS/format | GitHub direct links → Brave |
| Paper title | Arxiv / GitHub / Crossref → Brave |
| News/blog/security advisory | Google News → Brave |
| General English/mixed | Brave → proxy Brave → Bing |
| Pure Chinese | Bing RSS |

A source is accepted only after the relevance gate passes. If a specialised source cannot produce a relevant result, the provider either falls back to the next source or returns an explicit error; it does not silently return unrelated generic results.

## Quality and safety

- Search quality is evaluated with real historical queries, not only synthetic cases.
- The included regression script checks result count, source diversity, latency, expected sources, title/text relevance, and `site:` violations.
- Enrichment rejects loopback, private, link-local, CGNAT, unspecified, and multicast addresses.
- Redirects are followed manually and every hop is revalidated.
- Response bodies are streamed with a 2 MiB cap.
- Brave and Google News redirect URLs are not fetched during enrichment.

Run the regression suite against your local SearXNG:

```bash
node scripts/quality-check.mjs --base http://127.0.0.1:8888 --delay-ms 5000
```

## Development

```bash
npm run build
npm run typecheck
npm test
node scripts/quality-check.mjs --delay-ms 5000
```

`npm run build` uses the TypeScript compiler from a DeepSeek Harness checkout. Set `DSH_CHECKOUT` if the checkout is not in a standard location:

```bash
DSH_CHECKOUT=/path/to/deepseek-harness npm run build
```

## Known limitations

- Upstream search engines can still rate-limit or suspend an exit IP. Queues, caching, and dual channels reduce the probability but cannot eliminate it.
- Brave and Google News return redirect URLs rather than final article URLs.
- GitHub HTML search depends on GitHub's result-page markup and may break when that markup changes.
- Exact paper titles may take longer when Arxiv does not contain the work and Crossref must be queried.
- Local-LLM distillation is optional and disabled by default; deterministic rewriting works without it.

## License

- DSH plugin source: [BSD-3-Clause](LICENSE)
- SearXNG engines and derived files: [AGPL-3.0-or-later](deploy/searxng/engines/LICENSE.AGPL-3.0)

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the boundary between the two.

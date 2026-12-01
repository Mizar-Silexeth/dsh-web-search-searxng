# Search quality notes

## Method

The provider was evaluated against real historical `web_search` queries extracted from local DSH session logs. The evaluation compared the same queries before and after the changes and checked:

- result count and source diversity;
- expected source and title/text relevance;
- `site:` violations;
- latency;
- obvious irrelevant results such as dictionary entries and homepages.

## Final independent verification

| Metric | Result |
|---|---:|
| Strict regression suite | 11/11 |
| Representative historical queries | 11/12 mechanical |
| After manual irrelevant-result removal | 10/12 effective |
| `site:` violations | 0 |
| Mean latency | 3792 ms |
| P95 latency | 7280 ms |
| Rate-limit/suspend errors during final run | 0 |

The single mechanical failure was a relevant DeepBinDiff paper result that took 16.8 seconds. A separate low-precision pass was found for MemBench because `Arm-membench` matched the `MemBench` substring; this is recorded as a known evaluation limitation.

## Main failure modes addressed

1. Single-engine dependency and empty upstream responses.
2. Natural-language questions producing dictionary/homepage noise.
3. Over-broad relevance gates and all-irrelevant fallback.
4. `site:` operators being ignored upstream.
5. Missing deterministic query rewriting when a local LLM is unavailable.
6. Excessive enrichment and retry latency.
7. SSRF and unbounded response reads during enrichment.

## Implementation summary

- Deterministic rewrite plus compact and identifier query variants.
- Coverage-based relevance gate with required entity/version terms.
- RRF fusion across queries and engines.
- Specialised routing for GitHub, npm, Arxiv, Crossref, Google News, and technical queries.
- Direct/proxy fallback channels for Brave and GitHub.
- Serialised queues, short successful-result caching, and a 30-second total deadline.
- Legal empty results advance immediately to the next variant instead of being retried five times.
- SSRF-safe enrichment with DNS checks, per-hop redirect validation, and a 2 MiB body limit.

## Reproducing

Run the bundled regression script against a configured SearXNG instance:

```bash
node scripts/quality-check.mjs --base http://127.0.0.1:8888 --delay-ms 5000
```

The historical query corpus itself is not published because it contains local session metadata.

## 0.2.0 benchmark-driven update

Version 0.2.0 compared the provider with high-star AI search, agent-search, and retrieval projects, then implemented only changes that were locally measurable or clearly improved the agent contract.

Implemented:

- identifier-aware relevance matching and entity-phrase checks;
- global result character budget and snippet/summary deduplication;
- successful empty-result semantics;
- bounded page cache and singleflight enrichment;
- Markdown-preserving extraction for headings, lists, and code;
- graded engine cooldowns that do not turn one upstream failure into a hard outage;
- shorter per-engine timeouts and bounded paper/technical query variants;
- npm TLS fingerprint/CA configuration;
- CommonJS runtime bundle for reliable DSH hot reload.

Latest local evidence:

| Check | Result |
|---|---:|
| Unit tests | 58/58 |
| Build + typecheck | pass |
| 11-query strict regression | 10/11 |
| Remaining strict miss | latency-only, relevant results returned |
| Historical 12-query run | 9/12 |
| Historical failures | three 30-second deadline cases during upstream variance |
| End-to-end provider registration | pass |
| `/healthz` keepalive probe | 200, ~3 ms |

The historical failures are kept in the record rather than hidden. They were caused by npm TLS/timeouts and slow upstream routes; npm TLS was fixed and the affected package/paper queries were re-tested successfully through `web_search`.

## 0.2.1 concurrency and routing fix

A second incident showed that the main session could search while eight subagents all timed out. The provider now has:

- a three-search semaphore;
- a congestion fast path with one query, one variant, at most five results, and no enrichment;
- documentation-aware routing for API/docs/reference queries;
- path-term extraction for `site:host/path` queries;
- direct GitHub repository results for exact `site:github.com/owner/repo` queries.

Verification: 62/62 unit tests, build/typecheck pass, subagent retries no longer hit the 60-second tool timeout.

## 0.2.2 product-query routing and fallback fix

A real session audit found 27 of 57 queries being misrouted to GitHub because consumer camelCase names such as `MacBook` and `MagSafe` were treated as code identifiers. Long product queries could also be misrouted to Arxiv.

Version 0.2.2:

- requires stronger camelCase evidence before GitHub routing;
- excludes consumer/review/troubleshooting language from paper routing;
- uses staged `Bing RSS → Brave → Brave proxy` fallback with a two-result threshold;
- keeps Yahoo/Mojeek optional and off the default path;
- adds a non-`site:` relaxed fallback when strict relevance returns zero;
- documents TLS fingerprint and proxy-environment requirements for SearXNG.

Verification: 63/63 unit tests, build/typecheck pass. Five representative queries from the affected session all returned sources, with latency reduced from tens of seconds to roughly 2–17 seconds.

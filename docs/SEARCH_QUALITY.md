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

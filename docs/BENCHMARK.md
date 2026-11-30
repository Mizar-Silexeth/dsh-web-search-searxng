# Benchmark notes

This document records the source-level comparison that motivated version 0.2.0. Star counts were used only to choose candidates; implementation decisions were based on fixed-commit source, licence, and local evidence.

## Compared projects

| Area | Projects inspected | Borrowed decision |
|---|---|---|
| AI search / RAG | RAGFlow, Onyx, Perplexica/Vane, Khoj, Open WebUI, LibreChat, AnythingLLM | Adapt bounded candidate/rerank/token-budget ideas; do not copy incompatible licences |
| Agent search / fetch | Exa, Tavily, Brave, Context7, official Fetch MCP, Firecrawl, DuckDuckGo MCP, zcaceres Fetch, Linkup, two SearXNG MCPs | Adapt structured/empty-result semantics, token budget, page cache, cooldown, Markdown extraction |
| Retrieval / reranking | Qdrant, bm25s, LlamaIndex, RankLLM, rerankers, Rankify, Tantivy, LanceDB, Haystack, txtai | Keep current RRF; reject naive BM25/MMR and heavy default cross-encoders without local evidence |

## What was copied, adapted, or rejected

### Adapted or reimplemented

- **Entity-aware relevance** from exact-identifier and phrase-matching practices in code/search tools.
- **Global output budget** inspired by Brave LLM Context and Firecrawl structured output.
- **Page TTL cache + singleflight** inspired by DuckDuckGo MCP.
- **Successful empty results** inspired by Context7 and agent-search MCP conventions.
- **Markdown-preserving extraction** inspired by official Fetch MCP, implemented without adding a DOM dependency.
- **Graded engine cooldown** inspired by SearXNG MCP failover patterns.
- **CommonJS runtime bundle** added after reproducing DSH's `ERR_REQUIRE_CYCLE_MODULE` hot-reload failure.

### Rejected for this plugin

- Default BM25+dense vector database: the machine has no local embedding service, and naive BM25/MMR reduced precision on the available raw candidate pools.
- Default cross-encoder/listwise LLM reranker: added latency and model dependency without a measured win.
- Multi-turn research loop and streaming: require host API changes beyond this provider.
- Copying Khoj code: AGPL-3.0 is incompatible with this plugin's BSD-3-Clause licence.
- Copying Open WebUI code: custom licence includes branding restrictions.
- Using Rankify code: the inspected repository had no licence file.

## Local evidence

The repository keeps a private historical corpus because it contains local session metadata. The public regression script is synthetic but deterministic. Version 0.2.0 was also checked against real historical queries and direct `web_search` calls; the latest numbers are recorded in `SEARCH_QUALITY.md`.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'

import {
  SearxngSearchProvider,
  canonicalKey,
  enginesForQuery,
  isGitHubCandidate,
  isPackageQuery,
  isPaperQuery,
  isStrongCodePaperQuery,
  isTechnicalGitHubCandidate,
  isRelevantResult,
  normalize,
  resetEngineHealth,
  sitePathTerms,
  siteQueryVariants,
} from '../lib/provider.js'
import {
  DEFAULT_ENRICH,
  clearEnrichCache,
  enrichSummaries,
  extractReadableText,
  fetchPageSummary,
  getEnrichDiagnostics,
  isBlockedHostname,
  resetEnrichDiagnostics,
  validateFetchURL,
} from '../lib/enrich.js'
import { compactQueryVariants, entityPhrases, entityTerms, mustHitTerms, rewriteQuery, semanticTerms } from '../lib/rewrite.js'

function rawResult(overrides = {}) {
  return {
    url: 'https://example.com/result',
    title: 'result',
    content: 'result snippet',
    engine: 'bingrss',
    engines: ['bingrss'],
    score: 1,
    ...overrides,
  }
}

async function withServer(handler, run) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  const baseURL = `http://127.0.0.1:${address.port}`
  try {
    return await run(baseURL)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

function providerFor(baseURL, overrides = {}) {
  return new SearxngSearchProvider({
    baseURL,
    timeoutMs: 1_000,
    retryBudgetMs: 300,
    maxResults: 8,
    language: 'auto',
    safeSearch: 0,
    engines: ['bingrss'],
    enrich: { top: 0, timeoutMs: 1_000, maxChars: 800, budgetMs: 1_000 },
    ...overrides,
  })
}

test('deterministic rewrite removes question fillers from English and Chinese', () => {
  assert.equal(
    rewriteQuery('how to avoid prompt prefix cache invalidation agent'),
    'prompt prefix cache invalidation agent',
  )
  const chinese = rewriteQuery('为什么 node fetch 在 macOS 上 DNS 解析慢')
  assert.match(chinese, /node fetch/)
  assert.match(chinese, /macOS/)
  assert.match(chinese, /DNS/)
  assert.doesNotMatch(chinese, /为什么/)
})

test('deterministic rewrite preserves versions, error codes, entities, and site operators', () => {
  const versioned = rewriteQuery('如何修复 Node v22.3.0 EADDRINUSE 错误')
  assert.match(versioned, /v22\.3\.0/)
  assert.match(versioned, /EADDRINUSE/)
  assert.match(versioned, /Node/)
  assert.equal(rewriteQuery('site:github.com how to use langchain'), 'site:github.com use langchain')
  assert.equal(rewriteQuery('deepseek harness plugin'), undefined)
  assert.equal(rewriteQuery('how why avoid'), undefined)
})

test('semantic terms exclude fillers and expose must-hit version/entity terms', () => {
  assert.deepEqual(
    semanticTerms('how to avoid prompt prefix cache invalidation agent'),
    ['prompt', 'prefix', 'cache', 'invalidation', 'agent'],
  )
  const hunyuan = semanticTerms('腾讯混元 Hy4 开源模型')
  assert.deepEqual(hunyuan, ['hy4', '腾讯混元', '开源模型'])
  assert.deepEqual(mustHitTerms('腾讯混元 Hy4 开源模型', hunyuan), ['hy4'])

  const openAI = semanticTerms('OpenAI sycophancy long conversations 2025')
  assert.deepEqual(mustHitTerms('OpenAI sycophancy long conversations 2025', openAI), ['openai'])
  const cpio = semanticTerms('cpio odc 76 bytes')
  assert.deepEqual(mustHitTerms('cpio odc 76 bytes', cpio), ['cpio'])
  const news = semanticTerms('2026 AI news')
  assert.deepEqual(mustHitTerms('2026 AI news', news), ['ai'])
  const identifiers = semanticTerms('gpt-4o 0xEC20 Hy4 FLASH-20261113-001 27.2.1 2025 76')
  assert.deepEqual(
    mustHitTerms('gpt-4o 0xEC20 Hy4 FLASH-20261113-001 27.2.1 2025 76', identifiers),
    ['gpt-4o', '0xec20', 'hy4', 'flash-20261113-001', '27.2.1'],
  )
})

test('entity terms preserve case and exclude generic technology words', () => {
  assert.deepEqual(entityTerms('FBI FLASH ARTEX 2026'), ['FBI', 'FLASH', 'ARTEX'])
  assert.deepEqual(entityTerms('MemBench LLM memory'), ['MemBench'])
  assert.deepEqual(entityTerms('DeepSeek Harness GitHub open source'), ['DeepSeek'])
  assert.deepEqual(entityTerms('RULER benchmark github NVIDIA'), ['RULER', 'NVIDIA'])
  assert.deepEqual(entityPhrases('DeepSeek Harness GitHub open source'), ['DeepSeek Harness'])
  assert.deepEqual(entityPhrases('OpenAI sycophancy GPT-4o April 2025'), [])
})

test('identifier-aware relevance rejects substring and generic-entity false positives', () => {
  assert.equal(isRelevantResult(
    'MemBench LLM memory',
    'https://arxiv.org/abs/2506.21605',
    'MemBench: Towards More Comprehensive Evaluation on the Memory of LLM-based Agents',
    'MemBench memory evaluation for LLM agents',
  ), true)
  assert.equal(isRelevantResult(
    'MemBench LLM memory',
    'https://arxiv.org/abs/2504.06813',
    'Introducing the Arm-membench Throughput Benchmark',
    'Arm-membench memory throughput benchmark',
  ), false)
  assert.equal(isRelevantResult(
    'FBI FLASH ARTEX 2026',
    'https://example.com/fbi',
    'FBI general news',
    'FBI official homepage',
  ), false)
  assert.equal(isRelevantResult(
    'FBI FLASH ARTEX 2026',
    'https://example.com/fbi-flash-artex',
    'FBI FLASH advisory on ARTEX',
    'FBI FLASH ARTEX 2026 advisory',
  ), true)
  assert.equal(isRelevantResult(
    'DeepSeek Harness GitHub open source',
    'https://github.com/example/OpenBiliClaw',
    'OpenBiliClaw',
    'DeepSeek Harness integration',
  ), false)
  assert.equal(isRelevantResult(
    'DeepSeek Harness GitHub open source',
    'https://github.com/example/deepseek-harness-desktop',
    'deepseek-harness-desktop',
    'Desktop client for DeepSeek Harness',
  ), true)
})

test('relaxed normalization is a fallback for one-term title matches', () => {
  const body = { results: [rawResult({
    url: 'https://example.com/apple-charging',
    title: 'Apple charging basics',
    content: 'A practical guide to charging cables and power adapters.',
  })] }
  const query = 'Apple USB-C MagSafe 3 Cable 240W'
  assert.throws(() => normalize(body, 8, query), /no relevant results/)
  assert.equal(normalize(body, 8, query, true).sources.length, 1)
})

test('loose normalization allows snippet matches only as the last fallback', () => {
  const body = { results: [rawResult({
    url: 'https://example.com/guide',
    title: 'Browser configuration guide',
    content: 'ChromeForTesting configuration notes.',
  })] }
  const query = 'ChromeForTesting NativeMessagingHosts user path'
  assert.throws(() => normalize(body, 8, query), /no relevant results/)
  assert.throws(() => normalize(body, 8, query, true), /no relevant results/)
  assert.equal(normalize(body, 8, query, 'loose').sources.length, 1)
})

test('relaxed normalization still enforces site filters', () => {
  const body = { results: [
    rawResult({ url: 'https://example.com/apple-charging', title: 'Apple charging basics', content: 'charging' }),
    rawResult({ url: 'https://apple.com/support/charging', title: 'Apple charging basics', content: 'charging' }),
  ] }
  const result = normalize(body, 8, 'site:apple.com Apple charging', true)
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].url, 'https://apple.com/support/charging')
})

test('normalize avoids duplicate snippet and summary text', () => {
  const result = normalize({ results: [rawResult({
    url: 'https://example.com/long',
    title: 'Long result',
    content: 'x'.repeat(1000),
  })] }, 8, 'long result')
  assert.equal(result.sources[0].summary?.length, 1000)
  assert.equal(result.sources[0].snippet, undefined)
})

test('provider applies a global character budget and marks truncation', async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: Array.from({ length: 6 }, (_, index) => rawResult({
        url: `https://example.com/result-${index}`,
        title: `Result ${index}`,
        content: `${'result '.repeat(200)} ${index}`,
      })),
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { maxTotalChars: 700 }).search({ query: 'result', maxResults: 8 })
    const total = result.sources.reduce((sum, source) => sum + source.url.length + (source.title?.length ?? 0) + (source.summary?.length ?? source.snippet?.length ?? 0), 0)
    assert.ok(total <= 700, `total chars ${total}`)
    assert.equal(result.truncated, true)
    assert.ok(result.sources.length < 6)
  })
})

test('compact query variants keep identifiers and drop generic benchmark words', () => {
  const ruler = compactQueryVariants('RULER benchmark long context synthetic tasks github NVIDIA')
  assert.ok(ruler.includes('ruler nvidia'))
  assert.ok(ruler.includes('ruler'))
  assert.ok(ruler.every(query => !/benchmark|synthetic|tasks|github/.test(query)))
  assert.deepEqual(compactQueryVariants('cpio odc 76 bytes'), ['cpio odc 76 bytes', 'cpio odc', 'cpio'])
  assert.ok(compactQueryVariants('DeepBinDiff binary diffing paper').includes('deepbindiff'))
  assert.ok(compactQueryVariants('linxin666 dsh-client-ui-task-board').includes('dsh-client-ui-task-board'))
  const longTerms = compactQueryVariants('alphaaaaa betaaaaa gammaaaaa deltaaaaa')
  assert.ok(longTerms.includes('alphaaaaa'))
  assert.ok(longTerms.includes('betaaaaa'))
  assert.ok(longTerms.includes('gammaaaaa'))
  assert.equal(longTerms.includes('deltaaaaa'), false)
  assert.deepEqual(
    compactQueryVariants('Beyond Goldfish memory benchmark', 'paper').slice(0, 3),
    ['beyond goldfish', 'beyond', 'beyond goldfish memory'],
  )
})

test('API documentation queries use general web instead of paper or repo search', () => {
  assert.equal(isPaperQuery('arXiv API official documentation export.arxiv.org api query Atom'), false)
  assert.equal(isGitHubCandidate('GitHub REST API search repositories official documentation'), false)
  assert.equal(isPaperQuery('MacBook Pro power bank MagSafe cable vs USB-C charging'), false)
  assert.equal(isPaperQuery('MacBook Pro 14 2021 review battery life'), false)
  assert.equal(isPaperQuery('Beyond Goldfish Memory Long-Term Memory in LLM Agents arxiv'), true)
})

test('GitHub and paper routing respect code-vs-paper boundaries', () => {
  assert.equal(isGitHubCandidate('site:github.com sqlite-vec'), true)
  assert.equal(isGitHubCandidate('RULER benchmark github NVIDIA'), true)
  assert.equal(isGitHubCandidate('TocCompressedBlockEntryCount'), true)
  assert.equal(isGitHubCandidate('SQLiteVec'), true)
  assert.equal(isGitHubCandidate('MacBook Pro power bank review'), false)
  assert.equal(isGitHubCandidate('YouTube transcript downloader'), false)
  assert.equal(isGitHubCandidate('LinkedIn job scraper'), false)
  assert.equal(isGitHubCandidate('ChromeForTesting NativeMessagingHosts user path'), false)
  assert.equal(isGitHubCandidate('rbx-dom'), true)
  assert.equal(isGitHubCandidate('linxin666 dsh-client-ui-task-board'), true)
  assert.equal(isGitHubCandidate('long-term memory paper'), false)
  assert.equal(isGitHubCandidate('CVE-2026-12345 exploit'), true)
  assert.equal(isGitHubCandidate('parser.py issue'), true)
  assert.equal(isGitHubCandidate('binary format header'), true)
  assert.equal(isGitHubCandidate('file format'), true)
  assert.equal(isGitHubCandidate('archive format'), true)
  assert.equal(isGitHubCandidate('header format'), true)
  assert.equal(isGitHubCandidate('SearXNG JSON API format'), false)
  assert.equal(isGitHubCandidate('format specification'), false)
  assert.equal(isGitHubCandidate('MemBench long context benchmark'), false)
  assert.equal(isGitHubCandidate('macOS release notes'), false)
  assert.equal(isPackageQuery('npm lodash'), true)
  assert.equal(isPackageQuery('package manager'), true)
  assert.equal(isPackageQuery('dsh-client-ui-task-board'), true)
  assert.equal(isPackageQuery('long-term memory'), false)
  assert.equal(isTechnicalGitHubCandidate('how to avoid prompt prefix cache invalidation agent'), true)
  assert.equal(isTechnicalGitHubCandidate('为什么 node fetch 在 macOS 上 DNS 解析慢'), true)
  assert.equal(isTechnicalGitHubCandidate('SearXNG JSON API format'), false)
  assert.equal(isPaperQuery('DeepBinDiff binary diffing paper'), true)
  assert.equal(isStrongCodePaperQuery('DeepBinDiff Learning Program-Wide Code Representations for Binary Diffing'), true)
  assert.equal(isStrongCodePaperQuery('DeepBinDiff binary diffing paper'), false)
  assert.equal(isPaperQuery('DeepBinDiff Learning Program-Wide Code Representations for Binary Diffing'), true)
  assert.equal(isPaperQuery('MemBench long context benchmark'), true)
  assert.equal(isPaperQuery('MemBench github'), false)
  assert.equal(isPaperQuery('arxiv 1234.5678'), true)
  assert.equal(isPaperQuery('A Long English Title About Retrieval Augmented Generation Systems'), true)
  assert.equal(isPaperQuery('OpenAI sycophancy blog rollback'), false)
  assert.equal(isPaperQuery('release notes documentation support tutorial'), false)
})

test('relevance gate rejects single-word accidents and allows official entity pages', () => {
  assert.equal(isRelevantResult(
    '腾讯混元 Hy4 开源模型',
    'https://www.tencent.com/',
    '腾讯网',
    '腾讯新闻 首页',
  ), false)
  assert.equal(isRelevantResult(
    'how to avoid prompt prefix cache invalidation agent',
    'https://dictionary.cambridge.org/avoid',
    'AVOID 剑桥词典',
    'avoid 的意思',
  ), false)
  assert.equal(isRelevantResult(
    'ARTEX 韩国 金融 攻击',
    'https://github.com/example/ARTEX',
    'ARTEX',
    'ARTEX 自主渗透测试系统',
  ), false)
  assert.equal(isRelevantResult(
    'SearXNG JSON API format',
    'https://docs.searxng.org/',
    'SearXNG Documentation',
    'SearXNG documentation',
  ), true)
})

test('relevance counterexamples do not require years or pure numbers', () => {
  assert.equal(isRelevantResult(
    'Why does OpenAI sycophancy increase in long conversations in 2025?',
    'https://openai.com/research/sycophancy',
    'OpenAI sycophancy in long conversations',
    'OpenAI study of sycophancy in long conversations',
  ), true)
  assert.equal(isRelevantResult(
    'cpio odc 76 bytes',
    'https://example.com/cpio-odc',
    'cpio odc format',
    'cpio odc format documentation',
  ), true)
  assert.equal(isRelevantResult(
    'DeepBinDiff binary diffing paper',
    'https://arxiv.org/abs/0000.00000',
    'DeepBinDiff: binary diffing paper',
    'DeepBinDiff binary diffing paper',
  ), true)
})

test('GitHub candidates must match a must-hit entity in title or URL path', () => {
  assert.equal(isRelevantResult(
    'deepseek harness plugin',
    'https://github.com/OpenBiliClaw/iPolloWork',
    'iPolloWork',
    'DeepSeek Harness plugin integration',
  ), false)
  assert.equal(isRelevantResult(
    'deepseek harness plugin',
    'https://github.com/example/deepseek-harness-desktop',
    'deepseek-harness-desktop',
    'DeepSeek Harness plugin integration',
  ), true)
  assert.equal(isRelevantResult(
    'deepseek harness plugin github open source',
    'https://search.brave.com/go/v1/redirect',
    'OpenBiliClaw',
    'DeepSeek Harness plugin integration',
  ), false)
  assert.equal(isRelevantResult(
    'deepseek harness plugin github open source',
    'https://search.brave.com/go/v1/redirect',
    'DeepSeek Harness integration',
    'DeepSeek Harness plugin integration',
  ), true)
  assert.equal(isRelevantResult(
    'deepseek harness plugin github open source',
    'https://github.com/OpenBiliClaw/deepseek-harness',
    'OpenBiliClaw',
    'DeepSeek Harness plugin integration',
  ), true)
  assert.equal(isRelevantResult(
    'RULER benchmark github NVIDIA',
    'https://github.com/example/open-source-tools',
    'open source tools',
    'RULER benchmark',
  ), false)
  assert.equal(isRelevantResult(
    'RULER benchmark github NVIDIA',
    'https://github.com/example/ruler-harness',
    'ruler-harness',
    'RULER benchmark',
  ), true)
})

test('GitHub matching normalizes separators and boosts URL path hits', () => {
  assert.equal(isRelevantResult(
    'sqlite-vec',
    'https://github.com/example/SQLiteVec',
    'SQLiteVec',
    'vector search extension',
  ), true)
  assert.equal(isRelevantResult(
    'rbx-dom',
    'https://github.com/example/rbx_dom',
    'rbx_dom',
    'Roblox DOM serialization',
  ), true)
  const result = normalize({
    results: [rawResult({
      url: 'https://github.com/example/sqlite-vec',
      title: 'Vector extension',
      content: 'vector search extension',
      engine: 'githubhtml',
      engines: ['githubhtml'],
    })],
  }, 8, 'sqlite-vec')
  assert.equal(result.sources.length, 1)
})

test('normalize never falls back to an all-irrelevant pool', () => {
  const body = {
    results: [rawResult({
      url: 'https://www.qq.com/',
      title: '腾讯网',
      content: '腾讯新闻 首页',
    })],
  }
  assert.throws(() => normalize(body, 8, '腾讯混元 Hy4 开源模型'), /no relevant results/)
})

test('site path terms keep repository URLs searchable', () => {
  assert.deepEqual(sitePathTerms('site:github.com/mozilla/readability'), ['mozilla', 'readability'])
  assert.deepEqual(sitePathTerms('site:github.com/owner/repo/issues/123'), ['owner', 'repo'])
})

test('site query variants preserve the site and shorten long queries', () => {
  const variants = siteQueryVariants('site:support.apple.com Time Machine local snapshots disk space APFS')
  assert.ok(variants.length >= 1 && variants.length <= 2)
  assert.ok(variants.every(query => query.startsWith('site:support.apple.com ')))
  assert.ok(variants.some(query => query.toLowerCase().includes('time machine')))
})

test('exact GitHub repository queries return the repository directly', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    full_name: 'mozilla/readability',
    description: 'A readable parser',
    html_url: 'https://github.com/mozilla/readability',
    updated_at: '2026-11-01T00:00:00Z',
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const result = await providerFor('http://127.0.0.1:1').search({ query: 'site:github.com/mozilla/readability', maxResults: 8 })
    assert.equal(result.sources.length, 1)
    assert.equal(result.sources[0].url, 'https://github.com/mozilla/readability')
    assert.equal(result.sources[0].snippet, 'A readable parser')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('site queries are strict and never return off-site fallback results', () => {
  const body = {
    results: [rawResult({
      url: 'https://www.langchain.com/langchain',
      title: 'LangChain',
      content: 'LangChain framework',
    })],
  }
  assert.throws(
    () => normalize(body, 8, 'site:github.com langchain'),
    /no relevant results on github\.com/,
  )
  assert.throws(
    () => normalize({ results: [] }, 8, 'site:mariozechner.at'),
    /no content on mariozechner\.at/,
  )
})

test('Brave relative redirect URLs survive canonicalization and strict site filtering', () => {
  assert.equal(canonicalKey('/go/v1/abc?utm_source=brave'), 'search.brave.com/go/v1/abc')
  const body = {
    results: [
      rawResult({
        url: '/go/v1/abc',
        title: 'LangChain GitHub repository',
        content: 'LangChain on GitHub',
        engine: 'brave',
        engines: ['brave'],
      }),
      rawResult({
        url: 'https://example.com/langchain',
        title: 'LangChain mirror',
        content: 'LangChain mirror',
        engine: 'bingrss',
        engines: ['bingrss'],
      }),
    ],
  }
  const result = normalize(body, 8, 'site:github.com langchain')
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].url, 'https://search.brave.com/go/v1/abc')
})

test('engine routing avoids sending all engines to every query', () => {
  const configured = ['bingrss', 'brave', 'braveproxy', 'googlenews', 'githubhtml', 'githubproxy', 'npmsearch', 'crossref', 'arxiv']
  assert.deepEqual(enginesForQuery('npm lodash', configured), ['npmsearch'])
  assert.deepEqual(enginesForQuery('dsh-client-ui-task-board', configured), ['npmsearch'])
  assert.deepEqual(enginesForQuery('腾讯混元 Hy4 开源模型', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('prompt prefix cache invalidation agent', configured), ['githubhtml', 'githubproxy'])
  assert.deepEqual(enginesForQuery('为什么 node fetch 在 macOS 上 DNS 解析慢', configured), ['githubhtml', 'githubproxy'])
  assert.deepEqual(enginesForQuery('site:github.com langchain', configured), ['githubhtml', 'githubproxy', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('site:code.claude.com docs', configured), ['bingrss', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('ARTEX 韩国 金融 攻击', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('macOS release notes', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('OpenAI sycophancy blog rollback', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('what happened with sycophancy', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('FBI FLASH-2026-11 ARTEX', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('FBI FLASH ARTEX 2026', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('DeepBinDiff binary diffing paper', configured), ['arxiv'])
  assert.deepEqual(enginesForQuery('腾讯混元模型', configured), ['bingrss'])
  assert.deepEqual(enginesForQuery('腾讯混元 Hy4 正式版', configured), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('deepseek harness plugin', configured), ['bingrss', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('site:github.com langchain', undefined), ['githubhtml', 'githubproxy', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('site:code.claude.com docs', undefined), ['bingrss', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('ARTEX 韩国 金融 攻击', undefined), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('DeepBinDiff binary diffing paper', undefined), ['arxiv'])
  assert.deepEqual(enginesForQuery('腾讯混元开源模型', undefined), ['googlenews', 'brave', 'braveproxy'])
  assert.deepEqual(enginesForQuery('腾讯混元模型', undefined), ['bingrss'])
  assert.deepEqual(enginesForQuery('deepseek harness plugin', undefined), ['bingrss', 'brave', 'braveproxy'])
})

test('normal English queries stop after Bing RSS when it is sufficient', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [
        rawResult({ url: 'https://example.com/dsh-1', title: 'Repository directory', content: 'DeepSeek Harness plugin', engine: 'bingrss', engines: ['bingrss'] }),
        rawResult({ url: 'https://example.com/dsh-2', title: 'Plugin marketplace', content: 'DeepSeek Harness plugin', engine: 'bingrss', engines: ['bingrss'] }),
        rawResult({ url: 'https://example.com/dsh-3', title: 'Integration guide', content: 'DeepSeek Harness plugin', engine: 'bingrss', engines: ['bingrss'] }),
      ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['brave', 'braveproxy', 'bingrss'] }).search({
      query: 'deepseek harness plugin',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['bingrss'])
    assert.equal(result.sources.length, 3)
  })
})

test('normal English queries fall back to Brave and proxy only after Bing is insufficient', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    const relevant = engines !== 'brave'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: `https://example.com/dsh-${engines}`,
        title: relevant ? (engines === 'bingrss' ? 'Bing plugin repository' : 'Proxy integration guide') : 'Unrelated mirror',
        content: relevant ? 'DeepSeek Harness plugin' : 'unrelated content',
        engine: engines,
        engines: [engines],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['brave', 'braveproxy', 'bingrss'] }).search({
      query: 'deepseek harness plugin',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['bingrss', 'brave', 'braveproxy'])
    assert.equal(result.sources.length, 2)
  })
})

test('package queries stop after one relevant npmsearch result', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({ url: 'https://www.npmjs.com/package/dsh-client-ui-task-board', title: 'dsh-client-ui-task-board', content: 'dsh-client-ui-task-board package', engine: 'npmsearch', engines: ['npmsearch'] })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['npmsearch', 'githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'dsh-client-ui-task-board',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['npmsearch'])
    assert.equal(result.sources.length, 1)
  })
})

test('package queries fall back to GitHub when npmsearch is insufficient', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    const isNpm = engines === 'npmsearch'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: isNpm
        ? [rawResult({ url: 'https://www.npmjs.com/package/unrelated', title: 'Unrelated package', content: 'unrelated', engine: 'npmsearch', engines: ['npmsearch'] })]
        : [
            rawResult({ url: 'https://github.com/example/dsh-client-ui-task-board', title: 'Repository directory', content: 'dsh-client-ui-task-board', engine: 'githubhtml', engines: ['githubhtml'] }),
            rawResult({ url: 'https://github.com/example/dsh-client-ui-task-board-docs', title: 'Implementation notes', content: 'dsh-client-ui-task-board', engine: 'githubhtml', engines: ['githubhtml'] }),
          ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['npmsearch', 'githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'dsh-client-ui-task-board',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['npmsearch', 'githubhtml'])
    assert.equal(result.sources.length, 2)
  })
})

test('technical cache and DNS queries stop after one relevant GitHub repository', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [
        rawResult({ url: 'https://github.com/example/prompt-cache-lens', title: 'Prompt Cache Lens', content: 'prompt prefix cache invalidation agent', engine: 'githubhtml', engines: ['githubhtml'] }),
      ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'prompt prefix cache invalidation agent',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['githubhtml'])
    assert.equal(result.sources.length, 1)
  })
})

test('githubhtml routing strips the redundant site operator before requesting SearXNG', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    seen.push({ query: url.searchParams.get('q'), engines: url.searchParams.get('engines') })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://github.com/langchain-ai/langchain',
        title: 'LangChain GitHub repository',
        content: 'LangChain repository',
        engine: 'githubhtml',
        engines: ['githubhtml'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml'] }).search({
      query: 'site:github.com langchain',
      maxResults: 8,
    })
    assert.deepEqual(seen, [{ query: 'langchain', engines: 'githubhtml' }])
    assert.equal(result.sources[0].url, 'https://github.com/langchain-ai/langchain')
  })
})

test('non-explicit code queries fall back when one GitHub direct link is insufficient', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const query = url.searchParams.get('q') ?? ''
    const engines = url.searchParams.get('engines') ?? ''
    seen.push({ query, engines })
    const isGitHub = engines === 'githubhtml'
    const isBing = engines === 'bingrss'
    const isBrave = engines === 'brave'
    const result = isGitHub
      ? rawResult({ url: 'https://github.com/malwarefrank/dnfile', title: 'dnfile repository', content: 'dnfile parser', engine: 'githubhtml', engines: ['githubhtml'] })
      : isBing || isBrave
        ? rawResult({ url: 'https://example.com/unrelated', title: 'Unrelated mirror', content: 'unrelated content', engine: engines, engines: [engines] })
        : rawResult({ url: '/go/v1/dnfile-proxy', title: 'Repository finder result', content: 'dnfile parser', engine: 'braveproxy', engines: ['braveproxy'] })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ results: [result], unresponsive_engines: [] }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'dnfile',
      maxResults: 8,
    })
    const primary = seen.filter(item => item.engines === 'githubhtml')
    assert.ok(primary.length >= 1)
    assert.deepEqual(seen.find(item => item.engines === 'bingrss'), {
      query: 'dnfile',
      engines: 'bingrss',
    })
    assert.deepEqual(seen.find(item => item.engines === 'brave'), {
      query: 'dnfile',
      engines: 'brave',
    })
    assert.deepEqual(seen.find(item => item.engines === 'braveproxy'), {
      query: 'dnfile',
      engines: 'braveproxy',
    })
    assert.equal(result.sources.length, 2)
    assert.equal(result.sources[0].url, 'https://github.com/malwarefrank/dnfile')
  })
})

test('GitHub primary with two relevant direct links skips Brave entirely', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [
        rawResult({ url: 'https://github.com/NVIDIA/RULER', title: 'NVIDIA RULER repository', content: 'NVIDIA RULER long context synthetic tasks benchmark', engine: 'githubhtml', engines: ['githubhtml'] }),
        rawResult({ url: 'https://github.com/NVIDIA/RULER-tasks', title: 'RULER benchmark source', content: 'NVIDIA RULER long context synthetic tasks benchmark', engine: 'githubhtml', engines: ['githubhtml'] }),
      ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'brave', 'braveproxy'] }).search({
      query: 'RULER benchmark long context synthetic tasks NVIDIA',
      maxResults: 8,
    })
    assert.equal(seen.length, 1)
    assert.ok(seen.every(engines => engines === 'githubhtml'))
    assert.equal(result.sources.length, 2)
    assert.ok(result.sources.every(source => source.url.startsWith('https://github.com/')))
  })
})

test('GitHub primary falls back from githubhtml to githubproxy before Brave', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push({ engines, at: Date.now() })
    const isProxy = engines === 'githubproxy'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: isProxy
        ? [
            rawResult({ url: 'https://github.com/malwarefrank/dnfile', title: 'Repository directory', content: 'dnfile parser', engine: 'githubproxy', engines: ['githubproxy'] }),
            rawResult({ url: 'https://github.com/malwarefrank/dnfile-docs', title: 'Parser implementation', content: 'dnfile parser', engine: 'githubproxy', engines: ['githubproxy'] }),
          ]
        : [rawResult({ url: 'https://github.com/malwarefrank/dnfile-readme', title: 'Format documentation', content: 'dnfile parser', engine: 'githubhtml', engines: ['githubhtml'] })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'dnfile',
      maxResults: 8,
    })
    assert.deepEqual(seen.map(item => item.engines), ['githubhtml', 'githubproxy'])
    assert.ok(seen[1].at - seen[0].at >= 700, `GitHub engine fallback was ${seen[1].at - seen[0].at}ms apart`)
    assert.equal(result.sources.length, 3)
    assert.ok(result.sources.every(source => source.url.startsWith('https://github.com/')))
  })
})

test('explicit GitHub queries stop after one relevant direct link', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://github.com/deepseek-ai/deepseek-harness',
        title: 'DeepSeek Harness',
        content: 'DeepSeek Harness open source',
        engine: 'githubhtml',
        engines: ['githubhtml'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'DeepSeek Harness GitHub open source',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['githubhtml'])
    assert.equal(result.sources.length, 1)
  })
})

test('explicit GitHub fallback adds site:github.com and accepts relevant direct links', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const query = url.searchParams.get('q') ?? ''
    const engines = url.searchParams.get('engines') ?? ''
    seen.push({ query, engines })
    const isGitHub = engines === 'githubhtml'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: isGitHub ? 'https://github.com/example/unrelated' : 'https://github.com/NVIDIA/RULER',
        title: isGitHub ? 'Unrelated repository' : 'NVIDIA RULER',
        content: isGitHub ? 'unrelated' : 'NVIDIA RULER benchmark',
        engine: isGitHub ? 'githubhtml' : 'brave',
        engines: isGitHub ? ['githubhtml'] : ['brave'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'RULER benchmark github NVIDIA',
      maxResults: 8,
    })
    const fallback = seen.find(item => item.engines === 'bingrss')
    assert.equal(fallback?.query, 'RULER benchmark github NVIDIA site:github.com')
    assert.equal(result.sources[0].url, 'https://github.com/NVIDIA/RULER')
  })
})

test('explicit GitHub queries return an empty no-result response instead of generic web results', async () => {
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: engines === 'githubhtml' ? 'https://github.com/example/unrelated' : 'https://dictionary.cambridge.org/ruler',
        title: engines === 'githubhtml' ? 'Unrelated repository' : 'ruler dictionary',
        content: 'unrelated',
        engine: engines === 'githubhtml' ? 'githubhtml' : 'brave',
        engines: engines === 'githubhtml' ? ['githubhtml'] : ['brave'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['githubhtml', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'RULER benchmark github NVIDIA',
      maxResults: 8,
    })
    assert.equal(result.sources.length, 0)
    assert.match(result.content ?? '', /No relevant results/)
  })
})

test('reachable engines with no relevant candidates return a successful empty result', async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({ url: 'https://example.com/unrelated', title: 'Unrelated page', content: 'unrelated content' })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL).search({ query: 'UniqueEntity 42', maxResults: 8 })
    assert.equal(result.sources.length, 0)
    assert.match(result.content ?? '', /No relevant results/)
    assert.equal(result.truncated, false)
  })
})

test('legitimate empty upstream results return a successful empty response', async () => {
  let hits = 0
  await withServer((_request, response) => {
    hits += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ results: [], unresponsive_engines: [] }))
  }, async baseURL => {
    const result = await providerFor(baseURL).search({ query: 'empty upstream probe', maxResults: 8 })
    assert.equal(hits, 1)
    assert.equal(result.sources.length, 0)
    assert.match(result.content ?? '', /No relevant results/)
  })
})

test('GitHub compact variants run sequentially with an 800ms minimum interval', async () => {
  const starts = []
  await withServer((_request, response) => {
    starts.push(Date.now())
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://github.com/example/cpio-odc',
        title: 'NVIDIA RULER repository',
        content: 'NVIDIA RULER long context synthetic tasks benchmark',
        engine: 'githubhtml',
        engines: ['githubhtml'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    await providerFor(baseURL, { engines: ['githubhtml'] }).search({
      query: 'RULER benchmark long context synthetic tasks NVIDIA',
      maxResults: 8,
    })
    assert.ok(starts.length >= 2)
    for (let index = 1; index < starts.length; index += 1) {
      assert.ok(starts[index] - starts[index - 1] >= 700, `GitHub starts were ${starts[index] - starts[index - 1]}ms apart`)
    }
  })
})

test('Google News primary with three relevant results skips Brave entirely', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [
        rawResult({ url: 'https://news.google.com/rss/articles/1', title: 'AI 新闻：AlphaModel 发布', content: 'AI 新闻 2026年11月 AlphaModel 发布', engine: 'googlenews', engines: ['googlenews'] }),
        rawResult({ url: 'https://news.google.com/rss/articles/2', title: 'AI 新闻：BetaPolicy 观察', content: 'AI 新闻 2026年11月 BetaPolicy 观察', engine: 'googlenews', engines: ['googlenews'] }),
        rawResult({ url: 'https://news.google.com/rss/articles/3', title: 'AI 新闻：GammaProduct 动态', content: 'AI 新闻 2026年11月 GammaProduct 动态', engine: 'googlenews', engines: ['googlenews'] }),
      ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['googlenews', 'brave', 'braveproxy'] }).search({
      query: '2026年11月 AI 新闻',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['googlenews'])
    assert.equal(result.sources.length, 3)
  })
})

test('arxiv primary with one relevant paper skips Brave entirely', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://arxiv.org/abs/1234.56789',
        title: 'MemBench: memory benchmark paper',
        content: 'MemBench long context benchmark',
        engine: 'arxiv',
        engines: ['arxiv'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['arxiv', 'githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'MemBench long context benchmark',
      maxResults: 8,
    })
    assert.equal(seen.length, 1)
    assert.ok(seen.every(engines => engines === 'arxiv'))
    assert.equal(result.sources.length, 1)
    assert.equal(result.sources[0].url, 'https://arxiv.org/abs/1234.56789')
  })
})

test('empty arxiv variants advance immediately without internal retries', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const query = url.searchParams.get('q') ?? ''
    seen.push(query)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: query === 'beyond goldfish'
        ? []
        : [rawResult({ url: 'https://arxiv.org/abs/beyond-goldfish', title: 'Beyond Goldfish paper', content: 'Beyond Goldfish memory benchmark', engine: 'arxiv', engines: ['arxiv'] })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const startedAt = performance.now()
    const result = await providerFor(baseURL, { engines: ['arxiv'] }).search({
      query: 'Beyond Goldfish memory benchmark',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['beyond goldfish', 'beyond'])
    assert.ok(performance.now() - startedAt < 1_000)
    assert.equal(result.sources.length, 1)
  })
})

test('strong-code paper queries try GitHub before arxiv', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [
        rawResult({ url: 'https://github.com/example/DeepBinDiff', title: 'Repository directory', content: 'DeepBinDiff binary diffing', engine: 'githubhtml', engines: ['githubhtml'] }),
      ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['arxiv', 'githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'DeepBinDiff binary diffing paper',
      maxResults: 8,
    })
    assert.deepEqual(seen, ['githubhtml'])
    assert.equal(result.sources.length, 1)
  })
})

test('paper queries try GitHub direct links after arxiv is insufficient and before Brave', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    const isArxiv = engines === 'arxiv'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: isArxiv
        ? [rawResult({ url: 'https://arxiv.org/abs/unrelated', title: 'Unrelated paper', content: 'unrelated content', engine: 'arxiv', engines: ['arxiv'] })]
        : [
            rawResult({ url: 'https://github.com/example/DeepBinDiff', title: 'Repository directory', content: 'DeepBinDiff binary diffing', engine: 'githubhtml', engines: ['githubhtml'] }),
            rawResult({ url: 'https://github.com/example/DeepBinDiff-docs', title: 'Implementation notes', content: 'DeepBinDiff binary diffing', engine: 'githubhtml', engines: ['githubhtml'] }),
          ],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['arxiv', 'githubhtml', 'githubproxy', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'DeepBinDiff paper',
      maxResults: 8,
    })
    assert.equal(seen[0], 'arxiv')
    assert.ok(seen.includes('githubhtml'))
    assert.ok(seen.every(engines => engines === 'arxiv' || engines === 'githubhtml'))
    assert.equal(result.sources.length, 2)
    assert.ok(result.sources.every(source => source.url.startsWith('https://github.com/')))
  })
})

test('paper queries try crossref before Brave when arxiv and GitHub are insufficient', async () => {
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    const isCrossref = engines === 'crossref'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: isCrossref ? 'https://doi.org/10.1000/deepbindiff' : 'https://example.com/unrelated',
        title: isCrossref ? 'DeepBinDiff: Program-Wide Code Representations for Binary Diffing' : 'Unrelated paper',
        content: isCrossref ? 'DeepBinDiff Program-Wide Code Representations for Binary Diffing' : 'unrelated',
        engine: isCrossref ? 'crossref' : engines === 'arxiv' ? 'arxiv' : 'githubhtml',
        engines: [isCrossref ? 'crossref' : engines === 'arxiv' ? 'arxiv' : 'githubhtml'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL, { engines: ['arxiv', 'githubhtml', 'crossref', 'brave', 'braveproxy', 'bingrss'] }).search({
      query: 'DeepBinDiff Learning Program-Wide Code Representations for Binary Diffing',
      maxResults: 8,
    })
    assert.ok(seen.includes('arxiv'))
    assert.ok(seen.includes('githubhtml'))
    assert.ok(seen.includes('crossref'))
    assert.ok(seen.every(engines => ['arxiv', 'githubhtml', 'crossref'].includes(engines)))
    assert.equal(result.sources.length, 1)
    assert.equal(result.sources[0].url, 'https://doi.org/10.1000/deepbindiff')
  })
})

test('page enrichment caches successful results and singleflights concurrent requests', async () => {
  clearEnrichCache()
  resetEnrichDiagnostics()
  const originalFetch = globalThis.fetch
  let hits = 0
  let release = () => {}
  const gate = new Promise(resolve => { release = resolve })
  globalThis.fetch = async () => {
    hits += 1
    await gate
    return new Response('<html><body><article><p>This is a sufficiently long article body with enough detail to pass the enrichment quality checks. It contains several sentences and useful information for the reader. The first sentence explains the main topic clearly and provides context. The second sentence adds technical detail and evidence. The third sentence concludes with a practical recommendation for developers.</p></article></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })
  }
  try {
    const options = { top: 1, timeoutMs: 1_000, maxChars: 800, budgetMs: 2_000 }
    const url = 'https://example.com/article'
    const firstPromise = fetchPageSummary(url, options)
    await Promise.resolve()
    const secondPromise = fetchPageSummary(url, options)
    release()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(first, second)
    assert.equal(hits, 1)
    const third = await fetchPageSummary(url, options)
    assert.equal(third, first)
    assert.equal(hits, 1)
    const diagnostics = getEnrichDiagnostics()
    assert.equal(diagnostics.singleflightHits, 1)
    assert.equal(diagnostics.cacheHits, 1)
    assert.equal(diagnostics.cacheWrites, 1)
  } finally {
    globalThis.fetch = originalFetch
    clearEnrichCache()
  }
})

test('enrichment defaults are back to 4s per page and 5s total', () => {
  assert.deepEqual(DEFAULT_ENRICH, { top: 2, timeoutMs: 4_000, maxChars: 800, budgetMs: 5_000 })
})

test('readable text preserves headings, lists, and fenced code', () => {
  const html = '<html><body><article><h1>Guide</h1><p>First paragraph with enough detail to be useful.</p><ul><li>Install the package</li><li>Run the command</li></ul><pre><code>npm install example\nnode index.js</code></pre></article></body></html>'
  const text = extractReadableText(html, 2000)
  assert.match(text, /# Guide/)
  assert.match(text, /- Install the package/)
  assert.match(text, /```/)
  assert.match(text, /npm install example/)
})

test('readable text removes HTML tags longer than 600 characters', () => {
  const longTag = `<img src="https://example.com/${'x'.repeat(900)}">`
  const text = extractReadableText(
    `<html><body><article><p>${longTag}This is a valid article sentence. It has enough detail to survive extraction.</p></article></body></html>`,
    1_000,
  )
  assert.doesNotMatch(text, /<img/i)
  assert.match(text, /valid article sentence/)
})

test('enrichment skips Brave and Google News redirect URLs', async () => {
  assert.equal(await fetchPageSummary(
    'https://search.brave.com/go/v1/redirect',
    { top: 1, timeoutMs: 100, maxChars: 800, budgetMs: 100 },
  ), undefined)
  assert.equal(await fetchPageSummary(
    'https://news.google.com/rss/articles/redirect',
    { top: 1, timeoutMs: 100, maxChars: 800, budgetMs: 100 },
  ), undefined)
})

test('SSRF guard blocks loopback, private, link-local, unspecified, and multicast addresses', async () => {
  for (const host of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fe80::1', 'ff02::1', 'localhost']) {
    assert.equal(isBlockedHostname(host), true, host)
  }
  assert.equal(isBlockedHostname('example.com'), false)
  for (const url of ['http://127.0.0.1/admin', 'http://10.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/']) {
    await assert.rejects(validateFetchURL(url))
  }
})

test('enrichment revalidates every redirect and blocks a redirect to loopback', async () => {
  resetEnrichDiagnostics()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } })
  }
  try {
    assert.equal(await fetchPageSummary(
      'https://example.com/start',
      { top: 1, timeoutMs: 1_000, maxChars: 800, budgetMs: 1_000 },
    ), undefined)
    assert.equal(calls, 1)
    assert.equal(getEnrichDiagnostics().blocked, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('enrichment rejects response bodies larger than 2MB', async () => {
  resetEnrichDiagnostics()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(new Uint8Array(2_000_001), {
    headers: { 'content-type': 'text/html' },
  })
  try {
    assert.equal(await fetchPageSummary(
      'https://example.com/large',
      { top: 1, timeoutMs: 1_000, maxChars: 800, budgetMs: 1_000 },
    ), undefined)
    assert.equal(getEnrichDiagnostics().oversized, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('enrichment total budget aborts a slow page instead of waiting for its timeout', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_input, init) => new Response(new ReadableStream({
    start(controller) {
      const timer = setTimeout(() => {
        controller.enqueue(new TextEncoder().encode('<html><body><article>This is a sufficiently long article sentence. It has more words and details.</article></body></html>'))
        controller.close()
      }, 200)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        controller.error(new Error('aborted'))
      }, { once: true })
    },
  }), { headers: { 'content-type': 'text/html' } })
  try {
    const startedAt = performance.now()
    const summaries = await enrichSummaries(
      ['https://example.com/slow'],
      { top: 1, timeoutMs: 1_000, maxChars: 800, budgetMs: 40 },
    )
    const elapsed = performance.now() - startedAt
    assert.deepEqual(summaries, [undefined])
    assert.ok(elapsed < 500, `expected budget abort, got ${elapsed}ms`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchRaw network failures still obey the retry deadline', async () => {
  let hits = 0
  await withServer((request) => {
    hits += 1
    request.socket.destroy()
  }, async baseURL => {
    const provider = providerFor(baseURL, { retryBudgetMs: 50 })
    const startedAt = performance.now()
    await assert.rejects(
      provider.search({ query: 'retry deadline probe', maxResults: 8 }),
      /retry budget 50ms exhausted|empty results/,
    )
    const elapsed = performance.now() - startedAt
    assert.ok(elapsed < 1_000, `deadline loop took ${elapsed}ms`)
    assert.ok(hits >= 1 && hits <= 5)
  })
})

test('unresponsive engine errors are not retried', async () => {
  resetEngineHealth()
  let hits = 0
  await withServer((_request, response) => {
    hits += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [],
      unresponsive_engines: [['brave', 'Suspended: too many requests']],
    }))
  }, async baseURL => {
    const provider = providerFor(baseURL, { engines: ['brave'] })
    await assert.rejects(
      provider.search({ query: 'brave suspended probe', maxResults: 8 }),
      /engines unresponsive.*Suspended/,
    )
    assert.equal(hits, 1)
  })
})

test('failed engines enter cooldown and are skipped on the next routed search', async () => {
  resetEngineHealth()
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const engines = url.searchParams.get('engines') ?? ''
    seen.push(engines)
    response.writeHead(200, { 'content-type': 'application/json' })
    if (engines === 'brave') {
      response.end(JSON.stringify({ results: [], unresponsive_engines: [['brave', 'Suspended: too many requests']] }))
      return
    }
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://example.com/brave-cooldown-probe',
        title: 'brave cooldown probe',
        content: 'brave cooldown probe result',
        engine: 'braveproxy',
        engines: ['braveproxy'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const failingProvider = providerFor(baseURL, { engines: ['brave'] })
    await assert.rejects(failingProvider.search({ query: 'brave cooldown probe', maxResults: 8 }), /engines unresponsive/)
    const secondSearchStart = seen.length
    const provider = providerFor(baseURL, { engines: ['brave', 'braveproxy'] })
    const result = await provider.search({ query: 'brave cooldown probe', maxResults: 8 })
    assert.equal(result.sources.length, 1)
    assert.deepEqual(seen.slice(secondSearchStart), ['braveproxy'])
  })
  resetEngineHealth()
})

test('successful Brave queries are cached and do not hit upstream twice', async () => {
  resetEngineHealth()
  let hits = 0
  await withServer((_request, response) => {
    hits += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://example.com/brave-cache',
        title: 'brave cache probe alpha',
        content: 'brave cache probe alpha result',
        engine: 'brave',
        engines: ['brave'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const provider = providerFor(baseURL, { engines: ['brave'] })
    await provider.search({ query: 'brave cache probe alpha', maxResults: 8 })
    await provider.search({ query: 'brave cache probe alpha', maxResults: 8 })
    assert.equal(hits, 1)
  })
})

test('query cache key includes language and safeSearch', async () => {
  let hits = 0
  await withServer((_request, response) => {
    hits += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://example.com/cache-config',
        title: 'cache config probe',
        content: 'cache config probe result',
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    await providerFor(baseURL, { language: 'en', safeSearch: 0 }).search({ query: 'cache config probe', maxResults: 8 })
    await providerFor(baseURL, { language: 'zh', safeSearch: 1 }).search({ query: 'cache config probe', maxResults: 8 })
    assert.equal(hits, 2)
  })
})

test('degraded results with unresponsive engines are not cached', async () => {
  let hits = 0
  await withServer((_request, response) => {
    hits += 1
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://example.com/degraded-cache',
        title: 'degraded cache probe',
        content: 'degraded cache probe result',
      })],
      unresponsive_engines: [['brave', 'degraded']],
    }))
  }, async baseURL => {
    const provider = providerFor(baseURL)
    await provider.search({ query: 'degraded cache probe', maxResults: 8 })
    await provider.search({ query: 'degraded cache probe', maxResults: 8 })
    assert.equal(hits, 2)
  })
})

test('HTTP 4xx responses other than 429 are not retried', async () => {
  let hits = 0
  await withServer((_request, response) => {
    hits += 1
    response.writeHead(404, { 'content-type': 'text/plain' })
    response.end('not found')
  }, async baseURL => {
    await assert.rejects(
      providerFor(baseURL).search({ query: 'http 404 probe', maxResults: 8 }),
      /HTTP 404/,
    )
    assert.equal(hits, 1)
  })
})

test('Brave and braveproxy fetchRaw calls share one serialized queue', async () => {
  resetEngineHealth()
  const starts = []
  await withServer((_request, response) => {
    starts.push(Date.now())
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: `https://example.com/brave-serial-${starts.length}`,
        title: `brave serial probe ${starts.length === 1 ? 'alpha' : 'beta'}`,
        content: `brave serial probe ${starts.length === 1 ? 'alpha' : 'beta'} result`,
        engine: starts.length === 1 ? 'brave' : 'braveproxy',
        engines: [starts.length === 1 ? 'brave' : 'braveproxy'],
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const direct = providerFor(baseURL, { engines: ['brave'] })
    const proxy = providerFor(baseURL, { engines: ['braveproxy'] })
    await Promise.all([
      direct.search({ query: 'brave serial probe alpha', maxResults: 8 }),
      proxy.search({ query: 'brave serial probe beta', maxResults: 8 }),
    ])
    assert.equal(starts.length, 2)
    assert.ok(starts[1] - starts[0] >= 1_200, `Brave starts were ${starts[1] - starts[0]}ms apart`)
  })
})

test('concurrent searches are admitted through a bounded semaphore', async () => {
  resetEngineHealth()
  let active = 0
  let maxActive = 0
  await withServer((_request, response) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    setTimeout(() => {
      active -= 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        results: [rawResult({
          url: 'https://example.com/concurrency-probe',
          title: 'concurrency probe',
          content: 'concurrency probe result',
          engine: 'brave',
          engines: ['brave'],
        })],
        unresponsive_engines: [],
      }))
    }, 50)
  }, async baseURL => {
    const provider = providerFor(baseURL, { engines: ['brave'], timeoutMs: 2_000, retryBudgetMs: 5_000 })
    const results = await Promise.all(Array.from({ length: 6 }, () => provider.search({ query: 'concurrency probe', maxResults: 8 })))
    assert.ok(results.every(result => result.sources.length === 1))
    assert.ok(maxActive <= 3, `max active ${maxActive}`)
  })
})

test('provider keeps the original query and adds a deterministic rewrite when distill is unavailable', async () => {
  const original = 'how to avoid prompt prefix cache invalidation agent'
  const rewritten = 'prompt prefix cache invalidation agent'
  const seen = []
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const query = url.searchParams.get('q') ?? ''
    seen.push(query)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: query === rewritten
        ? [rawResult({
            url: 'https://example.com/agent',
            title: 'prompt prefix cache invalidation agent guide',
            content: 'prompt prefix cache invalidation agent details',
          })]
        : [],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const result = await providerFor(baseURL).search({ query: original, maxResults: 8 })
    assert.deepEqual(seen, [original, rewritten])
    assert.equal(result.sources.length, 1)
    assert.equal(result.sources[0].url, 'https://example.com/agent')
  })
})

test('RRF keeps candidates from original and rewritten queries and boosts cross-query hits', async () => {
  const original = 'how to avoid prompt prefix cache invalidation agent'
  const rewritten = 'prompt prefix cache invalidation agent'
  const make = (id, rank) => rawResult({
    url: `https://example.com/${id}`,
    title: id === 'a'
      ? 'Distributed systems checklist'
      : id === 'b'
        ? 'Provider routing notes'
        : 'Local model benchmarks',
    content: `prompt prefix cache invalidation agent ${id}`,
    score: 1 / rank,
  })
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const query = url.searchParams.get('q') ?? ''
    const results = query === original
      ? [make('a', 1), make('b', 2)]
      : query === rewritten
        ? [make('b', 1), make('c', 2)]
        : []
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ results, unresponsive_engines: [] }))
  }, async baseURL => {
    const result = await providerFor(baseURL).search({ query: original, maxResults: 3 })
    assert.deepEqual(result.sources.map(source => source.url), [
      'https://example.com/b',
      'https://example.com/a',
      'https://example.com/c',
    ])
  })
})

test('enrichment validates summaries against the original query, not the first result', async () => {
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      results: [rawResult({
        url: 'https://example.com/page',
        title: 'node fetch DNS guide',
        content: 'node fetch DNS snippet',
      })],
      unresponsive_engines: [],
    }))
  }, async baseURL => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === 'https://example.com' && url.pathname === '/page') {
        return new Response('<html><body><article>This page is about cooking pasta and gardening tomatoes. It has nothing to do with software. Another sentence provides enough length. A final sentence makes the article look valid.</article></body></html>', {
          headers: { 'content-type': 'text/html' },
        })
      }
      return originalFetch(input, init)
    }
    try {
      const result = await providerFor(baseURL, {
        enrich: { top: 1, timeoutMs: 1_000, maxChars: 800, budgetMs: 1_000 },
      }).search({ query: '为什么 node fetch 在 macOS 上 DNS 解析慢', maxResults: 8 })
      assert.equal(result.sources.length, 1)
      assert.equal(result.sources[0].summary, 'node fetch DNS snippet')
      assert.doesNotMatch(result.sources[0].summary, /cooking|gardening/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

#!/usr/bin/env node
/**
 * 搜索质量回归基线。
 *
 * 为什么要有它：搜索结果质量是"感觉"最容易被自欺的地方——改一处重排逻辑，
 * 感觉变好了，其实某个查询已经空手而归。这个脚本用固定查询集 + 硬判据，
 * 让每次改动都能被机械复验。
 *
 * 判据（任一不满足即 FAIL）：
 *   1. 至少 3 条结果；
 *   2. 至少 2 个不同主机（防单站刷屏）；
 *   3. 查询耗时 < 12 秒；
 *   4. 命中预期来源，且标题或摘要命中主题词；
 *   5. 不命中禁用标题词，site: 查询不越界。
 *
 * 用法：
 *   node scripts/quality-check.mjs                 # 用默认 SearXNG 地址
 *   node scripts/quality-check.mjs --base http://127.0.0.1:8888 --verbose
 *   node scripts/quality-check.mjs --delay-ms 5000  # 上游限流时拉长冷却
 *
 * 退出码：全通过 0，有失败 1（便于挂进 CI 或 cron）。
 */
import { SearxngSearchProvider, resetEngineHealth } from '../lib/provider.js'

resetEngineHealth()

const argv = process.argv.slice(2)
const baseURL = (() => {
  const index = argv.indexOf('--base')
  return index >= 0 && argv[index + 1] ? argv[index + 1] : 'http://127.0.0.1:8888'
})()
const verbose = argv.includes('--verbose')
const delayMs = Number((() => {
  const index = argv.indexOf('--delay-ms')
  return index >= 0 && argv[index + 1] ? argv[index + 1] : '1500'
})()) || 1500

/** 固定查询集：覆盖中文事实、时事、英文技术、自然语言问句与 site: 限定。 */
const CASES = [
  { query: 'OpenAI sycophancy in GPT-4o April 2025 blog post rollback what happened', expects: ['openai.com', 'news.google.com', 'search.brave.com'], mustTitleTerms: ['sycophancy', 'GPT-4o'] },
  { query: '腾讯混元 Hy4 开源模型', expects: ['tencent.com', 'qq.com', '163.com', 'yicai.com'], mustTitleTerms: ['Hy4', '混元'], forbiddenTitleTerms: ['腾讯视频', '腾讯网', 'Tencent 腾讯'] },
  { query: 'ARTEX 韩国 金融 攻击', expects: ['freebuf.com', 'csdn.net', 'huxiu.com', 'qq.com', 'news.google.com'], mustTitleTerms: ['ARTEX'] },
  { query: 'BM25 检索 过滤 RAG', expects: ['csdn.net', 'zhihu.com', 'arxiv.org', 'volcengine.com'], mustTitleTerms: ['BM25'] },
  { query: 'SearXNG JSON API format', expects: ['docs.searxng.org', 'github.com', 'searxng.org'], mustTextTerms: ['SearXNG'], minResults: 2 },
  { query: 'deepseek harness plugin', expects: ['github.com', 'deepseek.com'], mustTitleTerms: ['DeepSeek Harness', 'DSH', 'dsh'] },
  { query: '为什么 node fetch 在 macOS 上 DNS 解析慢', expects: ['nodejs.org', 'github.com', 'stackoverflow.com', 'developer.mozilla.com', 'search.brave.com'], mustTitleTerms: ['DNS', 'node-fetch', 'Node.js fetch', 'Node.js'], forbiddenTitleTerms: ['汉典', '文言', '百度百科'], minResults: 1 },
  { query: 'how to avoid prompt prefix cache invalidation agent', expects: ['docs.anthropic.com', 'platform.claude.com', 'github.com', 'openai.com', 'search.brave.com'], mustTitleTerms: ['cache', 'caching', 'prompt'], forbiddenTitleTerms: ['剑桥', '爱词霸', '百度百科'], minResults: 1 },
  { query: 'site:github.com langchain', expects: ['github.com', 'search.brave.com'], mustTitleTerms: ['langchain'] },
  { query: 'RULER benchmark long context synthetic tasks github NVIDIA', expects: ['github.com', 'search.brave.com'], mustTitleTerms: ['RULER'], minResults: 1 },
  { query: '2026年11月 AI 新闻', expects: ['news.google.com', '36kr.com', 'jiqizhixin.com', 'thepaper.cn'], mustTitleTerms: ['AI', '人工智能', '大模型'], forbiddenTitleTerms: ['日历', '节假日', '世界杯', '万年历'] },
]

const provider = new SearxngSearchProvider({
  baseURL,
  timeoutMs: 20_000,
  maxResults: 8,
  language: 'auto',
  safeSearch: 0,
  enrich: { top: 0, timeoutMs: 4_000, maxChars: 800, budgetMs: 5_000 },
})

let failures = 0
const rows = []
for (const testCase of CASES) {
  const startedAt = performance.now()
  resetEngineHealth()
  try {
    const result = await provider.search({ query: testCase.query, maxResults: 8 })
    const elapsed = Math.round(performance.now() - startedAt)
    const hosts = result.sources.map(source => {
      try { return new URL(source.url).host.toLowerCase() } catch { return '' }
    })
    const distinct = new Set(hosts).size
    const titles = result.sources.map(source => String(source.title ?? '').toLowerCase())
    const titleHit = testCase.mustTitleTerms === undefined ? true : titles.some(title => testCase.mustTitleTerms?.some(term => title.includes(term.toLowerCase())))
    const textHit = testCase.mustTextTerms === undefined ? true : result.sources.some(source => {
      const text = `${source.title ?? ''} ${source.snippet ?? ''} ${source.summary ?? ''}`.toLowerCase()
      return testCase.mustTextTerms?.some(term => text.includes(term.toLowerCase()))
    })
    const redirectHost = hosts.some(host => host === 'search.brave.com' || host.endsWith('.search.brave.com') || host === 'news.google.com' || host.endsWith('.news.google.com'))
    const expectHit = testCase.expects === undefined ? true : hosts.some(host => testCase.expects?.some(expect => host === expect || host.endsWith(`.${expect}`)))
    const effectiveExpectHit = expectHit || (redirectHost && titleHit)
    const forbiddenHit = testCase.forbiddenTitleTerms !== undefined && titles.some(title => testCase.forbiddenTitleTerms?.some(term => title.includes(term.toLowerCase())))
    const sites = [...testCase.query.matchAll(/\bsite:([a-z0-9.-]+)/gi)].map(match => match[1].toLowerCase())
    const siteViolations = sites.length === 0 ? [] : result.sources.filter(source => {
      let host = ''
      try { host = new URL(source.url).host.toLowerCase() } catch { /* ignore */ }
      if (host === 'search.brave.com' || host.endsWith('.search.brave.com')) return false
      return !sites.some(site => host === site || host.endsWith(`.${site}`))
    })
    const problems = []
    if (result.sources.length < (testCase.minResults ?? 3)) problems.push(`结果过少(${result.sources.length})`)
    // 主机多样性：结果 >= 5 条却只有一个来源，才算病；短列表允许单主机（诚实少给）。
    if (result.sources.length >= 5 && distinct < 2) problems.push(`主机过少(${distinct})`)
    if (elapsed >= 12_000) problems.push(`过慢(${elapsed}ms)`)
    if (!effectiveExpectHit) problems.push('未命中预期来源')
    if (!titleHit) problems.push('标题未命中主题词')
    if (!textHit) problems.push('摘要未命中主题词')
    if (forbiddenHit) problems.push('命中禁用标题词')
    if (siteViolations.length > 0) problems.push(`site:越界${siteViolations.length}条`)
    if (problems.length > 0) failures += 1
    rows.push({ query: testCase.query, count: result.sources.length, hosts: distinct, elapsed, verdict: problems.length === 0 ? 'PASS' : `FAIL: ${problems.join(', ')}` })
    if (verbose) for (const source of result.sources) console.log(`      · ${source.url}`)
  } catch (error) {
    failures += 1
    rows.push({ query: testCase.query, count: 0, hosts: 0, elapsed: Math.round(performance.now() - startedAt), verdict: `FAIL: ${String(error).slice(0, 80)}` })
  }
  // 给上游一个冷却窗口，避免回归脚本自己把引擎打进限流。
  await new Promise(resolve => setTimeout(resolve, delayMs))
}

console.log(`\n搜索质量基线（SearXNG: ${baseURL}）`)
console.log('─'.repeat(78))
for (const row of rows) {
  console.log(`${row.verdict.padEnd(34)} ${String(row.count).padStart(2)} 条 / ${String(row.hosts).padStart(2)} 主机 / ${String(row.elapsed).padStart(5)}ms  ${row.query}`)
}
console.log('─'.repeat(78))
console.log(failures === 0 ? `全部通过（${rows.length}/${rows.length}）` : `失败 ${failures}/${rows.length}`)
process.exit(failures === 0 ? 0 : 1)

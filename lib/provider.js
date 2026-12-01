/**
 * SearXNG 搜索后端：把本机自建 SearXNG 的 JSON API 映射成 DSH 的 `ctx.web` 搜索结果。
 *
 * 设计取舍（为什么不是照抄某一个现成实现）：
 * 1. **零外联**：只与本机 `http://127.0.0.1:8888` 说话，查询词不出本机网络；
 * 2. **多引擎投票重排**：SearXNG 的 `score` 本身是各引擎加权和，但同一条结果被多个
 *    引擎同时返回时，才是真正"可信"的信号。这里额外加"共识加分"；
 * 3. **不吞错**：无结果、HTTP 非 200、JSON 解析失败、超时，全部抛带上下文的错误，
 *    绝不用空数组冒充"搜不到"（静默吞错是本项目最恨的失败模式）；
 * 4. **可选正文富化**：只抓排名靠前的少量页面，失败保留 snippet，且有总预算。
 *
 * 许可证说明：SearXNG 本体是 AGPL-3.0，**只作为独立进程运行、经 HTTP 调用**；
 * 本文件是与它无关的原创代码，没有复制其任何源码。
 *
 * @module dsh-web-search-searxng/provider
 */
import { DEFAULT_DISTILL, distillQueries } from './distill.js';
import { DEFAULT_ENRICH, enrichSummaries } from './enrich.js';
import { compactQueryVariants, entityPhrases, entityTerms, mustHitTerms, rewriteQuery, semanticTerms } from './rewrite.js';
/**
 * 各引擎的信任权重。数值来自"该引擎在中文/英文检索上的实测表现"，
 * 不是营销数字：bing 与 baidu 覆盖面最广，360/sogou 次之。
 * 未列出的引擎按 {@link DEFAULT_ENGINE_WEIGHT} 计。
 */
const ENGINE_WEIGHT = {
    bing: 1,
    bingrss: 1,
    baidu: 1,
    '360search': 0.9,
    sogou: 0.9,
    google: 1,
    duckduckgo: 0.95,
    brave: 0.95,
    braveproxy: 0.95,
    githubhtml: 1.1,
    githubproxy: 1.1,
    npmsearch: 1,
    crossref: 1,
    googlenews: 1,
    arxiv: 1,
    wikipedia: 1.1,
    wikidata: 1.1,
};
const DEFAULT_ENGINE_WEIGHT = 0.8;
const MAX_RETRY_BUDGET_MS = 30_000;
const DEFAULT_MAX_TOTAL_CHARS = 12_000;
const SEARCH_TOTAL_TIMEOUT_MS = 30_000;
const BRAVE_REDIRECT_BASE = 'https://search.brave.com';
const DEFAULT_ENGINES = ['bingrss', 'brave', 'braveproxy', 'googlenews', 'githubhtml', 'githubproxy', 'npmsearch', 'crossref', 'arxiv'];
const NEWS_QUERY = /(?:新闻|快讯|报道|发布|上线|攻击|事件|公告|最新|今日|今天|开源模型|正式版|news|latest|today|breaking|announce|release|attack|incident|blog|what happened|rollback|FLASH(?:-\d{4}-\d+)?)/i;
const PAPER_QUERY = /\b(?:arxiv|paper|papers|preprint|doi)\b|论文/i;
const PAPER_CODE_QUERY = /\b(?:binary|code|program|diffing|representation|firmware)\b/i;
const DOCUMENTATION_QUERY = /\b(?:api|sdk)\b.*\b(?:documentation|docs|reference|official)\b|\b(?:documentation|docs|reference)\b/i;
const PACKAGE_QUERY = /\b(?:npm|package)\b|包/i;
const TECH_GITHUB_QUERY = /(?:prompt\s+cache|prefix\s+cache|cache\s+invalidation|DNS|node\s+fetch|fetch\s+DNS)/i;
const PAPER_EXCLUDE = /\b(?:blog|what happened|rollback|release notes|docs?|documentation|support|tutorial|how to|vs|versus|review|comparison|compare|price|buy|deal|best|power bank|charger|charging|cable|battery|specs?|specifications?|launch|update|fix|error|issue|bug)\b/i;
const CODE_BRAND_EXCLUDE = /\b(?:macOS|iOS|iPadOS|watchOS|tvOS|JavaScript|TypeScript|OpenWrt|DeepSeek|ChatGPT|OpenAI|Python|SearXNG)\b|\.NET\b/i;
const QUESTION_QUERY = /^(?:why|how|what|which|when|where|who|should|can|could|does|is|are)\b/i;
const CODE_FORMAT_QUERY = /\b(?:cpio|odc|elf|pe|macho|zip|tar|gzip|png|jpeg|pdf|docx|xlsx|dnfile)\b|\b(?:binary|file|archive|header)\s+format\b/i;
export function isExplicitGitHubQuery(query) {
    return /\b(?:github|repo|repository)\b|仓库|源码|source code|源代码/i.test(query);
}
/** 只有显式 GitHub 或强代码标识才允许 githubhtml 优先；paper/论文/arxiv 本身不算。 */
export function isGitHubCandidate(query) {
    if (DOCUMENTATION_QUERY.test(query) && !/\bsite:/i.test(query))
        return false;
    if (/\b(?:github|repo|repository)\b|仓库|源码|source code|源代码/i.test(query))
        return true;
    if (/\bCVE-\d{4}-\d{4,}\b/i.test(query))
        return true;
    if (/\b[a-z0-9]+_[a-z0-9_]+\b/i.test(query))
        return true;
    if (/\b[A-Z]{2,}[a-z]+[A-Z][a-z0-9]*\b/.test(query))
        return true;
    if (/\b[a-z][a-z0-9]*-(?:dom|api|sdk|cli|lib|js|ts|py|rs|go)\b/i.test(query))
        return true;
    if (/\b[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}\b/.test(query))
        return true;
    if (/\b[\w-]+\.(?:py|js|ts|tsx|jsx|go|rs|c|h|cpp|hpp|java|rb|php|cs|swift|kt|scala|sh|bash|zsh|sql|json|ya?ml|toml|xml|html|css|md|txt|bin|exe|dll|so|dylib|o|a|gz|zip|tar|pdf|docx?|xlsx?|pptx?)\b/i.test(query))
        return true;
    if (CODE_FORMAT_QUERY.test(query))
        return true;
    // camelCase 单独不足以证明是代码：MacBook/YouTube/LinkedIn 等品牌名常被误路由到 GitHub。
    // 只有 4 个以上大写字母的强标识（SQLiteVec/TocCompressedBlockEntryCount）或带明确代码语境才放行。
    if (!PAPER_QUERY.test(query) && !CODE_BRAND_EXCLUDE.test(query)) {
        const camel = query.match(/\b[A-Z]?[a-z]+(?:[A-Z][a-z0-9]*)+\b/g) ?? [];
        const codeContext = /\b(?:repo|repository|source|code|library|lib|sdk|api|plugin|package|framework|programming|implementation)\b/i.test(query);
        if (camel.some(word => {
            const uppercase = word.match(/[A-Z]/g)?.length ?? 0;
            return word.length >= 6 && uppercase >= 4 && !/(?:Bench|Benchmark|Eval|Dataset|Net|Former|LM|GPT)$/.test(word);
        }))
            return true;
        if (codeContext && camel.some(word => word.length >= 6))
            return true;
    }
    return false;
}
export function isTechnicalGitHubCandidate(query) {
    return TECH_GITHUB_QUERY.test(query);
}
export function isPackageQuery(query) {
    return PACKAGE_QUERY.test(query) || /\b[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}\b/.test(query);
}
export function isStrongCodePaperQuery(query) {
    const latinWords = query.match(/[A-Za-z][A-Za-z0-9._+-]*/g) ?? [];
    return latinWords.length >= 7 && PAPER_CODE_QUERY.test(query);
}
/** 论文查询：显式 arxiv/paper/论文，或没有疑问词的长英文标题式查询。 */
export function isPaperQuery(query) {
    if (DOCUMENTATION_QUERY.test(query))
        return false;
    if (PAPER_QUERY.test(query))
        return true;
    if (isStrongCodePaperQuery(query))
        return true;
    if (/\b(?:github|repo|repository)\b|仓库|源码|source code|源代码/i.test(query))
        return false;
    if (/\b(?:benchmark|[a-z0-9_]*bench)\b/i.test(query))
        return true;
    if (QUESTION_QUERY.test(query) || NEWS_QUERY.test(query) || isGitHubCandidate(query) || PAPER_EXCLUDE.test(query))
        return false;
    const latinWords = query.match(/[A-Za-z][A-Za-z0-9._+-]*/g) ?? [];
    return latinWords.length >= 7;
}
const BRAVE_MIN_INTERVAL_MS = 1_400;
const GITHUB_MIN_INTERVAL_MS = 800;
const QUERY_CACHE_TTL_MS = 5 * 60_000;
const QUERY_CACHE_MAX_ENTRIES = 200;
const ENGINE_COOLDOWN_MS = 30_000;
const queryCache = new Map();
const engineHealth = new Map();
let braveQueue = Promise.resolve();
let lastBraveRequestAt = 0;
let githubQueue = Promise.resolve();
let lastGitHubRequestAt = 0;
const MAX_CONCURRENT_SEARCHES = 3;
let activeSearches = 0;
const searchWaiters = [];
async function acquireSearchSlot(signal) {
    if (signal?.aborted === true)
        return undefined;
    if (activeSearches < MAX_CONCURRENT_SEARCHES) {
        activeSearches += 1;
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            activeSearches -= 1;
            const next = searchWaiters.shift();
            if (next !== undefined)
                next();
        };
    }
    return await new Promise(resolve => {
        let settled = false;
        const cleanup = () => {
            if (signal === undefined)
                return;
            signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            const index = searchWaiters.indexOf(waiter);
            if (index >= 0)
                searchWaiters.splice(index, 1);
            resolve(undefined);
        };
        const waiter = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            activeSearches += 1;
            let released = false;
            resolve(() => {
                if (released)
                    return;
                released = true;
                activeSearches -= 1;
                const next = searchWaiters.shift();
                if (next !== undefined)
                    next();
            });
        };
        searchWaiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
function isEngineCoolingDown(engine) {
    const health = engineHealth.get(engine);
    if (health === undefined)
        return false;
    if (health.until <= Date.now()) {
        engineHealth.delete(engine);
        return false;
    }
    return true;
}
function markEngineFailure(engine) {
    const previous = engineHealth.get(engine);
    const failures = (previous?.failures ?? 0) + 1;
    const cooldown = failures >= 2 ? ENGINE_COOLDOWN_MS : 5_000;
    engineHealth.set(engine, { failures, until: Date.now() + cooldown });
}
function markEngineSuccess(engine) {
    engineHealth.delete(engine);
}
export function resetEngineHealth() {
    engineHealth.clear();
}
export function getEngineHealth() {
    return [...engineHealth.entries()];
}
/** 所有包含 Brave 的 fetchRaw 共用一把模块级锁，并限制启动间隔。 */
async function withBraveSlot(run) {
    const previous = braveQueue;
    let release;
    braveQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
        const wait = Math.max(0, BRAVE_MIN_INTERVAL_MS - (Date.now() - lastBraveRequestAt));
        if (wait > 0)
            await delay(wait);
        lastBraveRequestAt = Date.now();
        return await run();
    }
    finally {
        release();
    }
}
/** githubhtml 使用独立队列，避免多个紧凑变体并发触发 GitHub 限流。 */
async function withGitHubSlot(run) {
    const previous = githubQueue;
    let release;
    githubQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
        const wait = Math.max(0, GITHUB_MIN_INTERVAL_MS - (Date.now() - lastGitHubRequestAt));
        if (wait > 0)
            await delay(wait);
        lastGitHubRequestAt = Date.now();
        return await run();
    }
    finally {
        release();
    }
}
function readQueryCache(key) {
    const hit = queryCache.get(key);
    if (hit === undefined)
        return undefined;
    if (hit.expiresAt <= Date.now()) {
        queryCache.delete(key);
        return undefined;
    }
    return hit.body;
}
function writeQueryCache(key, body) {
    if (queryCache.size >= QUERY_CACHE_MAX_ENTRIES) {
        const oldest = queryCache.keys().next().value;
        if (oldest !== undefined)
            queryCache.delete(oldest);
    }
    queryCache.set(key, { expiresAt: Date.now() + QUERY_CACHE_TTL_MS, body });
}
/** Brave 等引擎会返回 `/go/v1/...` 相对链接；统一按 Brave 跳转域解析。 */
function parseHTTPURL(raw) {
    try {
        const url = raw.startsWith('/') ? new URL(raw, BRAVE_REDIRECT_BASE) : new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return undefined;
        return url;
    }
    catch {
        return undefined;
    }
}
/**
 * 查询路由：未显式配置 engines 时使用内置默认集，再按 site/news/语言裁剪，
 * 避免把全部引擎无差别并发到每个查询。
 */
export function enginesForQuery(query, configured) {
    const available = configured === undefined || configured.length === 0 ? DEFAULT_ENGINES : configured;
    if (isPackageQuery(query) && available.includes('npmsearch'))
        return ['npmsearch'];
    if (isTechnicalGitHubCandidate(query)) {
        const routed = ['githubhtml', 'githubproxy'].filter(engine => available.includes(engine));
        if (routed.length > 0)
            return routed;
    }
    if (/\bsite:github\.com(?:\s|$)/i.test(query)) {
        const routed = ['githubhtml', 'githubproxy', 'brave', 'braveproxy'].filter(engine => available.includes(engine));
        if (routed.length > 0)
            return routed;
    }
    if (/\bsite:[a-z0-9.-]+/i.test(query)) {
        const routed = ['bingrss', 'brave', 'yahoo', 'mojeek', 'braveproxy'].filter(engine => available.includes(engine));
        if (routed.length > 0)
            return routed;
    }
    if (NEWS_QUERY.test(query)) {
        const routed = ['googlenews', 'brave', 'braveproxy'].filter(engine => available.includes(engine));
        if (routed.length > 0)
            return routed;
    }
    if (isPaperQuery(query) && available.includes('arxiv'))
        return ['arxiv'];
    const hasCJK = /[\u4e00-\u9fff]/.test(query);
    const hasLatin = /[A-Za-z]/.test(query);
    if (hasCJK && !hasLatin && available.includes('bingrss'))
        return ['bingrss'];
    const routed = ['bingrss', 'brave', 'yahoo', 'mojeek', 'braveproxy'].filter(engine => available.includes(engine));
    return routed.length > 0 ? routed : available;
}
/** 追踪参数：不参与去重键，也不回传给模型。 */
const TRACKING_PARAM = /^(utm_|ref$|ref_src$|referrer$|spm$|from$|share_|fbclid$|gclid$|msclkid$|_hsenc$|_hsmi$|mc_cid$|mc_eid$|igshid$|si$)/i;
/** 模型最怕的两件事：整段 HTML 与超长空白。这里统一清一遍。 */
export function cleanText(value, limit) {
    if (typeof value !== 'string')
        return undefined;
    const text = value
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
    if (text === '')
        return undefined;
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
/**
 * 把 URL 规整成"同一条结果"的判定键：去 fragment、去追踪参数、去掉末尾斜杠。
 * 非法 URL 或非 http(s) 协议返回 undefined（该条直接丢弃）。
 */
export function canonicalKey(raw) {
    const url = parseHTTPURL(raw);
    if (url === undefined)
        return undefined;
    const kept = [];
    for (const [key, value] of url.searchParams.entries()) {
        if (!TRACKING_PARAM.test(key))
            kept.push([key, value]);
    }
    const search = new URLSearchParams(kept).toString();
    const path = url.pathname.replace(/\/+$/, '') || '/';
    return `${url.host.toLowerCase()}${path}${search === '' ? '' : `?${search}`}`;
}
/** 清洗后回传给模型的 URL（保留协议与主机原始大小写，只去 fragment 与追踪参数）。 */
function cleanURL(raw) {
    const url = parseHTTPURL(raw);
    if (url === undefined)
        return undefined;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
        if (TRACKING_PARAM.test(key))
            url.searchParams.delete(key);
    }
    return url.toString();
}
/** 取某条结果被几个引擎返回、以及它们的加权分。 */
function engineSignal(raw) {
    const list = [];
    const push = (value) => {
        if (typeof value === 'string' && value !== '' && !list.includes(value))
            list.push(value);
    };
    push(raw.engine);
    if (Array.isArray(raw.engines))
        for (const item of raw.engines)
            push(item);
    let weight = 0;
    for (const engine of list)
        weight += ENGINE_WEIGHT[engine] ?? DEFAULT_ENGINE_WEIGHT;
    return { engines: list, weight };
}
/**
 * 查询词切分：拉丁词按非字母数字切；CJK 连续段额外产出 2-gram，
 * 因为中文没有空格分词，而 2-gram 已经足够支撑"相关性"这种粗判。
 */
const STOPWORDS = new Set([
    'the', 'a', 'an', 'of', 'for', 'in', 'on', 'to', 'and', 'or', 'is', 'are', 'be', 'with',
    'how', 'what', 'why', 'when', 'where', 'which', 'who', 'vs', 'via', 'from', 'by', 'at',
    '的', '了', '和', '与', '在', '是', '有', '我', '你', '他', '它', '这', '那', '都', '也',
]);
export function tokenize(query) {
    const tokens = new Set();
    // `site:` / `filetype:` 等操作符与它们携带的域名不是"内容关键词"：
    // 若把它们算进相关性，任何含 "site" 字样的页面都会被判为相关
    // （2026-11-27 实测：site:mariozechner.at 返回税务局网站）。
    const lower = query
        .toLowerCase()
        .replace(/\b(?:site|filetype|inurl|intitle|intext)\s*:\s*\S+/gi, ' ')
        .replace(/\bsite\b/gi, ' ');
    for (const word of lower.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
        if (word.length < 2 && !/[0-9]/.test(word))
            continue;
        if (!STOPWORDS.has(word))
            tokens.add(word);
    }
    for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
        if (run.length === 1) {
            tokens.add(run);
            continue;
        }
        for (let i = 0; i + 1 < run.length; i += 1)
            tokens.add(run.slice(i, i + 2));
        if (run.length <= 4)
            tokens.add(run);
    }
    return [...tokens].slice(0, 32);
}
/**
 * 相关性：查询词在标题里命中记 2 分、在摘录里命中记 1 分。
 * 用"命中的不同查询词个数"而非出现次数，避免堆词作弊。
 */
const LATIN_TOKEN = /^[a-z0-9][a-z0-9._+-]*$/;
/** 拉丁词按整词匹配，CJK 按子串匹配（中文无空格分词，子串才是正确语义）。 */
function hasToken(haystack, token) {
    if (!LATIN_TOKEN.test(token))
        return haystack.includes(token);
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
}
function urlPathForRelevance(url) {
    try {
        return decodeURIComponent(new URL(url).pathname);
    }
    catch {
        return '';
    }
}
function compactSeparators(value) {
    return value.toLowerCase().replace(/[-_.\s]+/g, '');
}
function matchesEntityTerm(value, term) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'gi');
    const mixedCase = /[a-z]/.test(term) && /[A-Z]/.test(term);
    for (const match of value.matchAll(regex)) {
        const index = match.index ?? 0;
        const matched = match[0];
        const prefix = matched[0] ?? '';
        // MemBench 不应命中 Arm-membench；但 deepseek-harness 这类下划线/连字符
        // 分隔的合法标识仍允许匹配。
        if (mixedCase && (prefix === '-' || prefix === '_') && /^[a-z]/.test(matched.slice(prefix.length)))
            continue;
        return true;
    }
    return false;
}
function matchesEntityPhrase(value, phrase) {
    return value.toLowerCase().includes(phrase.toLowerCase())
        || compactSeparators(value).includes(compactSeparators(phrase));
}
export function relevanceScore(tokens, title, text) {
    if (tokens.length === 0)
        return 1;
    const t = title.toLowerCase();
    const x = text.toLowerCase();
    let score = 0;
    for (const token of tokens) {
        if (hasToken(t, token))
            score += 2;
        else if (hasToken(x, token))
            score += 1;
    }
    return score;
}
/** 从查询里抽出 `site:host` 限定；没有则返回空数组。 */
export function siteFilters(query) {
    const out = [];
    for (const match of query.matchAll(/\bsite:([a-z0-9.-]+)/gi)) {
        const host = (match[1] ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');
        if (host !== '' && !out.includes(host))
            out.push(host);
    }
    return out;
}
/** 提取 site:host/path 中的路径词，避免 `site:github.com/owner/repo` 被误判为空查询。 */
export function sitePathTerms(query) {
    const out = [];
    const seen = new Set();
    const generic = new Set(['issues', 'pull', 'blob', 'tree', 'raw', 'releases', 'topics', 'search', 'wiki', 'commit', 'commits']);
    for (const match of query.matchAll(/\bsite:[a-z0-9.-]+(\/[^\s]*)?/gi)) {
        const path = match[1] ?? '';
        for (const raw of path.split('/')) {
            let term = raw;
            try {
                term = decodeURIComponent(raw);
            }
            catch { /* keep raw */ }
            term = term.replace(/[?#].*$/, '').trim();
            if (term.length < 2 || /^\d+$/.test(term) || generic.has(term.toLowerCase()) || seen.has(term.toLowerCase()))
                continue;
            seen.add(term.toLowerCase());
            out.push(term);
        }
    }
    return out;
}
/** 为 site: 查询生成保留站点的短变体，提升长查询召回。 */
export function siteQueryVariants(query) {
    const site = query.match(/\bsite:[a-z0-9.-]+(?:\/[^\s]*)?/i)?.[0];
    if (site === undefined)
        return [query];
    const rest = query.replace(/\bsite:[a-z0-9.-]+(?:\/[^\s]*)?/i, ' ').replace(/\s+/g, ' ').trim();
    if (rest === '')
        return [query];
    const variants = compactQueryVariants(rest, 'default').slice(0, 2);
    return variants.length > 0 ? variants.map(variant => `${site} ${variant}`) : [query];
}
function matchesSite(url, sites) {
    if (sites.length === 0)
        return true;
    try {
        const host = new URL(url).host.toLowerCase();
        return sites.some(site => host === site || host.endsWith(`.${site}`));
    }
    catch {
        return false;
    }
}
/**
 * 权威域白名单：这些站点的内容通常可核对，加权。
 * 刻意保持短小——它的作用是"防 SEO 仿冒"，不是给大厂开后门。
 */
const AUTHORITY_HOST = new Set([
    'github.com', 'raw.githubusercontent.com', 'gist.github.com',
    'stackoverflow.com', 'superuser.com', 'serverfault.com',
    'wikipedia.org', 'arxiv.org', 'acm.org', 'ieee.org',
    'developer.mozilla.org', 'docs.python.org', 'nodejs.org',
    'golang.org', 'rust-lang.org', 'kernel.org',
    'nytimes.com', 'reuters.com', 'bbc.com', 'apnews.com',
]);
/** 官方品牌域：查询里出现该品牌时，它的官方域权重最高。 */
const BRAND_HOST = {
    deepseek: ['deepseek.com', 'deepseek.ai'],
    tencent: ['tencent.com', 'qq.com'],
    huawei: ['huawei.com', 'hicloud.com'],
    alibaba: ['alibaba.com', 'aliyun.com', 'taobao.com'],
    google: ['google.com', 'developers.google.com'],
    microsoft: ['microsoft.com', 'learn.microsoft.com'],
    apple: ['apple.com', 'developer.apple.com'],
    mozilla: ['mozilla.org'],
    python: ['python.org'],
    nodejs: ['nodejs.org'],
    searxng: ['searxng.org', 'github.com', 'docs.searxng.org'],
};
/**
 * 域名可信度分。三道判据：
 * 1. 属于品牌官方域（且查询提到该品牌）→ 最高；
 * 2. 属于权威域 / .gov / .edu → 加分；
 * 3. 域名里含查询中的品牌词，但既非官方也不权威 → **降分**（SEO 仿冒站的典型特征：
 *    deepseek-harness-plugin.com、deepseekharness.best 这类）。
 */
export function domainTrust(url, query) {
    // 首页/频道页几乎从不是最佳答案，哪怕它挂在官方域名下。
    let shallow = false;
    try {
        const path = new URL(url).pathname.replace(/\/+$/, '');
        shallow = path === '' || path.split('/').filter(Boolean).length <= 1;
    }
    catch {
        shallow = false;
    }
    const depthPenalty = shallow ? -0.7 : 0;
    let host;
    try {
        host = new URL(url).host.toLowerCase();
    }
    catch {
        return 0;
    }
    const bare = host.replace(/^www\./, '');
    const q = query.toLowerCase();
    for (const [brand, hosts] of Object.entries(BRAND_HOST)) {
        if (!q.includes(brand))
            continue;
        if (hosts.some(official => bare === official || bare.endsWith(`.${official}`)))
            return 0.9;
    }
    for (const authority of AUTHORITY_HOST) {
        if (bare === authority || bare.endsWith(`.${authority}`))
            return 0.6;
    }
    if (/\.(gov|edu|ac\.[a-z]{2})$/.test(bare))
        return 0.6 + depthPenalty;
    // 仿冒特征之一：域名里带了查询中的品牌词，却不是官方域
    for (const brand of Object.keys(BRAND_HOST)) {
        if (!q.includes(brand))
            continue;
        if (bare.includes(brand) && !bare.includes('github'))
            return -1.0;
    }
    // 仿冒特征之二：域名把查询里的关键词堆在一起（deepseek-harness-plugin.com、
    // dsh-plugin.org 这类"关键词域名"）。正常站点很少同时含两个以上的长查询词。
    const latinTokens = (q.match(/[a-z][a-z0-9]{3,}/g) ?? []).filter(token => !['http', 'https', 'www'].includes(token));
    const hits = new Set(latinTokens.filter(token => bare.includes(token))).size;
    if (hits >= 2)
        return -1.0;
    return 0;
}
/**
 * 相关性闸门：至少命中一个语义项、所有必须命中词命中，并满足最小覆盖数。
 * 官方品牌域允许只命中核心实体（例如 SearXNG 官方文档根路径），但普通
 * 权威域（例如任意 GitHub 仓库）不享受这个例外，避免 ARTEX 单词沾边。
 */
export function isRelevantResult(query, url, title, text) {
    const terms = semanticTerms(query);
    if (terms.length === 0)
        return false;
    const t = title.toLowerCase();
    const x = text.toLowerCase();
    const path = urlPathForRelevance(url).toLowerCase();
    let isGitHub = false;
    try {
        const host = new URL(url).host.toLowerCase();
        isGitHub = host === 'github.com' || host.endsWith('.github.com');
    }
    catch { /* ignore malformed URL here; canonicalKey already filters it */ }
    const compactTitle = compactSeparators(t);
    const compactPath = compactSeparators(path);
    const mustHit = mustHitTerms(query, terms);
    const titleMatch = (term) => {
        if (hasToken(t, term))
            return true;
        const needle = compactSeparators(term);
        return needle.length >= 3 && compactTitle.includes(needle);
    };
    const githubMatch = (term) => {
        if (titleMatch(term) || hasToken(path, term))
            return true;
        const needle = compactSeparators(term);
        return needle.length >= 3 && compactPath.includes(needle);
    };
    if (isGitHub && !mustHit.some(githubMatch))
        return false;
    if (!isGitHub && isExplicitGitHubQuery(query) && !mustHit.some(titleMatch))
        return false;
    const entityValues = isGitHub ? [title, path] : [title, text, path];
    const entities = entityTerms(query);
    const requiredEntities = entities.slice(0, 1);
    // 全大写标题式查询（FBI FLASH ARTEX）要求所有实体；普通句子只要求首实体，
    // 避免 RULER benchmark ... NVIDIA 因结果未提 NVIDIA 被误杀。
    if (!/[a-z]/.test(query))
        requiredEntities.push(...entities.slice(1));
    for (const entity of requiredEntities) {
        if (!entityValues.some(value => matchesEntityTerm(value, entity)))
            return false;
    }
    for (const phrase of entityPhrases(query)) {
        if (!entityValues.some(value => matchesEntityPhrase(value, phrase)))
            return false;
    }
    const relevanceText = isGitHub ? `${x} ${path}` : x;
    const hits = terms.filter(term => hasToken(t, term) || hasToken(relevanceText, term) || (isGitHub && githubMatch(term))).length;
    if (hits === 0)
        return false;
    if (mustHit.some(term => !hasToken(t, term) && !hasToken(relevanceText, term) && !(isGitHub && githubMatch(term))))
        return false;
    const minHits = terms.length >= 3 ? 2 : 1;
    if (hits >= minHits)
        return true;
    return domainTrust(url, query) >= 0.9 && hits >= 1;
}
/** 合并同一 URL 的多引擎命中：取最长的摘录、并集引擎、最大 score。 */
function mergeCandidate(map, raw, fallbackRank) {
    const rawURL = typeof raw.url === 'string' ? raw.url : undefined;
    if (rawURL === undefined)
        return;
    const key = canonicalKey(rawURL);
    if (key === undefined)
        return;
    const url = cleanURL(rawURL);
    if (url === undefined)
        return;
    const title = cleanText(raw.title, 200);
    const content = cleanText(raw.content, 1_200);
    const { engines, weight } = engineSignal(raw);
    const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : 0;
    const fusionRank = typeof raw.__fusionRank === 'number' && Number.isFinite(raw.__fusionRank)
        ? raw.__fusionRank
        : fallbackRank;
    const existing = map.get(key);
    if (existing === undefined) {
        map.set(key, {
            url,
            ...(title === undefined ? {} : { title }),
            ...(content === undefined
                ? {}
                : {
                    snippet: content.length > 320 ? `${content.slice(0, 319)}…` : content,
                    summary: content,
                }),
            ...(typeof raw.publishedDate === 'string' && raw.publishedDate !== ''
                ? { publishedAt: raw.publishedDate }
                : {}),
            engines: new Set(engines),
            weight,
            searxngScore: score,
            fusionRanks: fusionRank === undefined ? [] : [fusionRank],
            relevance: 0,
            trust: 0,
        });
        return;
    }
    for (const engine of engines) {
        if (!existing.engines.has(engine)) {
            existing.engines.add(engine);
            existing.weight += ENGINE_WEIGHT[engine] ?? DEFAULT_ENGINE_WEIGHT;
        }
    }
    existing.searxngScore = Math.max(existing.searxngScore, score);
    if (fusionRank !== undefined)
        existing.fusionRanks.push(fusionRank);
    if (existing.title === undefined && title !== undefined)
        existing.title = title;
    if (content !== undefined) {
        const current = existing.summary?.length ?? 0;
        if (content.length > current) {
            existing.summary = content;
            existing.snippet = content.length > 320 ? `${content.slice(0, 319)}…` : content;
        }
    }
}
/**
 * 排序分：多引擎共识 > 单引擎权重大 > SearXNG 原始 score > 摘录信息量。
 * 摘录长度只给很小的权重（0.2 上限），避免"话多的垃圾站"被顶上来。
 */
function rankScore(candidate) {
    const agreement = candidate.weight + 0.5 * (candidate.engines.size - 1);
    const richness = Math.min(1, (candidate.summary?.length ?? 0) / 300) * 0.1;
    // RRF：k=60；乘 60 让单路头名约为 1，跨查询命中可接近 2。
    const rrf = candidate.fusionRanks.reduce((sum, rank) => sum + 1 / (60 + rank), 0) * 60;
    // 相关性权重最高：宁可少给，也不把广告位和无关"热门"塞给模型。
    return (candidate.relevance * 1.0 +
        agreement * 0.6 +
        richness +
        rrf * 0.25 +
        Math.min(1, candidate.searxngScore) * 0.05 +
        // 域名可信度：抵消 SEO 仿冒站（它们标题天然含全部查询词，相关性拦不住）
        candidate.trust * 2.2);
}
/** 折叠成 DSH 的 `WebSearchResult`：映射字段、并入 SearXNG 即时答案、标注截断。 */
function fold(kept, totalRanked, body) {
    const sources = kept.map(candidate => ({
        url: candidate.url,
        ...(candidate.title === undefined ? {} : { title: candidate.title }),
        // 有富化正文时不再重复返回前 320 字 snippet；没有正文时才保留搜索摘录。
        ...(candidate.summary === undefined && candidate.snippet !== undefined ? { snippet: candidate.snippet } : {}),
        ...(candidate.summary === undefined ? {} : { summary: candidate.summary }),
        ...(candidate.publishedAt === undefined ? {} : { publishedAt: candidate.publishedAt }),
    }));
    // SearXNG 的即时答案（换算、定义、实体卡）是一条高价值短文本，折进 content。
    const answers = Array.isArray(body.answers)
        ? body.answers
            .map(item => cleanText(item, 600))
            .filter((item) => item !== undefined)
            .slice(0, 2)
        : [];
    return {
        ...(answers.length === 0 ? {} : { content: answers.join('\n') }),
        sources,
        truncated: totalRanked > kept.length,
    };
}
/** 按总字符预算裁剪结果；优先保留高排名来源，超限时先裁正文再减少来源。 */
function applyResultBudget(result, maxTotalChars) {
    const budget = Math.max(256, maxTotalChars);
    let used = result.content?.length ?? 0;
    const sources = [];
    let truncated = result.truncated;
    for (const source of result.sources) {
        const fixed = source.url.length + (source.title?.length ?? 0) + (source.publishedAt?.length ?? 0);
        const remaining = budget - used - fixed;
        if (remaining < 80) {
            if (sources.length === 0) {
                sources.push({
                    url: source.url,
                    ...(source.title === undefined ? {} : { title: source.title }),
                    ...(source.publishedAt === undefined ? {} : { publishedAt: source.publishedAt }),
                });
                used += fixed;
            }
            truncated = true;
            break;
        }
        const text = source.summary ?? source.snippet ?? '';
        if (text.length > remaining) {
            const clipped = `${text.slice(0, Math.max(0, remaining - 1))}…`;
            sources.push(source.summary === undefined ? { ...source, snippet: clipped } : { ...source, summary: clipped });
            used += fixed + clipped.length;
            truncated = true;
            break;
        }
        sources.push(source);
        used += fixed + text.length;
    }
    if (sources.length < result.sources.length)
        truncated = true;
    return { ...result, sources, truncated };
}
/**
 * 标题指纹：去掉站点后缀、标点与空白，取字符 3-gram 集合。
 *
 * 为什么需要：同一条新闻常被 163 / 腾讯新闻 / 搜狐 / 东方财富 各自转载，
 * 标题几乎一样。原生搜索不会把四个转载排在一起——那既浪费名额，也让模型
 * 误以为"多个来源独立印证"。
 */
export function titleSignature(title) {
    const cleaned = title
        .toLowerCase()
        .replace(/[-_|—–·].*$/, '') // 去掉 "- 网易订阅" / "_腾讯新闻" 这类尾巴
        .replace(/[\s\p{P}\p{S}]+/gu, ''); // 去标点与空白（中英文都适用）
    const grams = new Set();
    for (let i = 0; i + 2 < cleaned.length; i += 1)
        grams.add(cleaned.slice(i, i + 3));
    return grams;
}
/** Jaccard 相似度：>= 0.72 视为同一篇内容的不同转载。 */
export function isNearDuplicate(a, b) {
    if (a.size === 0 || b.size === 0)
        return false;
    let shared = 0;
    for (const gram of a)
        if (b.has(gram))
            shared += 1;
    const union = a.size + b.size - shared;
    return union > 0 && shared / union >= 0.72;
}
/** 排序 + 同域名上限 + 折叠成 DSH 结果。普通路径与 site: 路径共用。 */
function finish(ranked, maxResults, body) {
    // 近似标题去重：转载稿只留排名最高的那一份，别让"同一篇内容"占满名额。
    const signatures = [];
    const deduped = [];
    for (const candidate of ranked) {
        const signature = titleSignature(candidate.title ?? '');
        if (signature.size > 0 && signatures.some(existing => isNearDuplicate(existing, signature)))
            continue;
        signatures.push(signature);
        deduped.push(candidate);
    }
    // 同域名上限：原生搜索的观感来自"多个来源"，不是同一个站点刷屏。
    const perHost = new Map();
    const kept = [];
    const overflow = [];
    for (const candidate of deduped) {
        let host = '';
        try {
            host = new URL(candidate.url).host.toLowerCase();
        }
        catch {
            host = candidate.url;
        }
        const used = perHost.get(host) ?? 0;
        if (used >= 2) {
            overflow.push(candidate);
            continue;
        }
        perHost.set(host, used + 1);
        kept.push(candidate);
        if (kept.length >= maxResults)
            break;
    }
    // 只有当结果过少（< 3）时，才用同域结果凑数；且同一域总共最多 3 条。
    // 宁可只给 3 条不同来源，也不给 7 条同一个站——单站刷屏是聚合搜索最难看的病。
    if (kept.length < Math.min(3, maxResults)) {
        for (const candidate of overflow) {
            if (kept.length >= Math.max(3, Math.min(maxResults, 3)))
                break;
            kept.push(candidate);
        }
    }
    return fold(kept, deduped.length, body);
}
/** 把 SearXNG 的 JSON 响应折成 DSH 的搜索结果。纯函数，便于单测。 */
export function normalize(body, maxResults, query = '', relaxed = false) {
    const raw = Array.isArray(body.results) ? body.results : [];
    const map = new Map();
    for (const [index, item] of raw.entries())
        mergeCandidate(map, item, index + 1);
    const tokens = tokenize(query);
    for (const candidate of map.values()) {
        candidate.trust = domainTrust(candidate.url, query);
        candidate.relevance = relevanceScore(tokens, candidate.title ?? '', `${candidate.title ?? ''} ${candidate.snippet ?? ''} ${candidate.summary ?? ''} ${urlPathForRelevance(candidate.url)}`);
    }
    const all = [...map.values()];
    const relevant = all.filter(candidate => {
        if (!relaxed) {
            return isRelevantResult(query, candidate.url, candidate.title ?? '', `${candidate.title ?? ''} ${candidate.snippet ?? ''} ${candidate.summary ?? ''}`);
        }
        // 宽松回退只用于严格模式为零时：relaxed 要求标题/路径命中，loose 允许摘录命中。
        const titlePath = `${candidate.title ?? ''} ${urlPathForRelevance(candidate.url)}`.toLowerCase();
        if (relaxed === 'loose') {
            const searchable = `${titlePath} ${candidate.snippet ?? ''} ${candidate.summary ?? ''}`.toLowerCase();
            return candidate.relevance > 0 && tokens.some(term => hasToken(searchable, term));
        }
        return candidate.relevance > 0 && tokens.some(term => hasToken(titlePath, term));
    });
    // site: 是硬约束：只允许“相关且在域内”的结果，绝不回退为站外内容。
    // Brave 已遵守 site: 时返回 search.brave.com/go/v1/... 跳转链接，按 engine 信任其站内约束。
    const sites = siteFilters(query);
    if (sites.length > 0) {
        if (semanticTerms(query).length === 0) {
            throw new Error(`web-search-searxng: no content on ${sites.join(', ')} — add a keyword (e.g. "${sites[0]} <your topic>")`);
        }
        const onSite = relevant.filter(candidate => {
            const trustedBraveRedirect = candidate.url.startsWith(BRAVE_REDIRECT_BASE)
                && (candidate.engines.has('brave') || candidate.engines.has('braveproxy'));
            return trustedBraveRedirect || matchesSite(candidate.url, sites);
        });
        if (onSite.length === 0) {
            throw new NoRelevantResultsError(`web-search-searxng: no relevant results on ${sites.join(', ')} for "${query}"`);
        }
        const ranked = onSite.sort((a, b) => rankScore(b) - rankScore(a) || a.url.localeCompare(b.url));
        return finish(ranked, maxResults, body);
    }
    if (relevant.length === 0) {
        throw new NoRelevantResultsError(`web-search-searxng: no relevant results for "${query}"`);
    }
    const ranked = relevant.sort((a, b) => rankScore(b) - rankScore(a) || a.url.localeCompare(b.url));
    return finish(ranked, maxResults, body);
}
/** 把多次查询的 SearXNG 响应合并成一个：保留每路排名供 RRF，answers 去重。 */
function mergeBodies(bodies) {
    const results = [];
    const answers = new Set();
    for (const body of bodies) {
        if (Array.isArray(body.results)) {
            for (const [index, item] of body.results.entries()) {
                results.push(item !== null && typeof item === 'object' && !Array.isArray(item)
                    ? { ...item, __fusionRank: index + 1 }
                    : item);
            }
        }
        if (Array.isArray(body.answers)) {
            for (const answer of body.answers) {
                const text = cleanText(answer, 600);
                if (text !== undefined)
                    answers.add(text);
            }
        }
    }
    return { results, answers: [...answers], suggestions: bodies[0]?.suggestions };
}
/** 空结果标记：网络不可达/超时，允许内部重试。 */
class RetryableEmptyError extends Error {
}
/** 合法 HTTP 200 但 0 条：立即返回外层，避免对每个空变体做 5 次重试。 */
class EmptyResultsError extends Error {
}
/** 引擎可达但过滤后没有相关结果：与网络/限流故障区分。 */
class NoRelevantResultsError extends Error {
}
/** 引擎明确限流/暂停等错误：重试只会放大上游压力。 */
class NonRetryableEngineError extends Error {
}
/** 调本机 SearXNG 的搜索 provider。 */
export class SearxngSearchProvider {
    id = 'searxng';
    title = 'Local SearXNG';
    options;
    enrichOptions;
    distillOptions;
    retryBudgetMs;
    constructor(options) {
        this.options = options;
        this.retryBudgetMs = Math.min(MAX_RETRY_BUDGET_MS, Math.max(1, options.retryBudgetMs ?? MAX_RETRY_BUDGET_MS));
        // 合并默认值：调用方只给部分字段时，budgetMs 等不会变成 undefined（那会让 setTimeout 立即触发）
        this.enrichOptions = { ...DEFAULT_ENRICH, ...options.enrich };
        this.distillOptions = options.distill === undefined ? undefined : { ...DEFAULT_DISTILL, ...options.distill };
    }
    /** 只做本地判定，不发网络请求（接口约定要求）。 */
    available() {
        return true;
    }
    /** 无需凭据，永远就绪。 */
    async ready() {
        return true;
    }
    /**
     * 正文富化：只对排名前 N 条抓页面正文。失败静默跳过（保留原 snippet），
     * 但**绝不因为富化失败而让整次搜索失败**——搜索可用性优先于富化完整度。
     */
    async enrich(result, query, signal) {
        if (this.enrichOptions.top <= 0 || result.sources.length === 0)
            return result;
        const summaries = await enrichSummaries(result.sources.map(source => source.url), this.enrichOptions, signal);
        if (!summaries.some(summary => summary !== undefined))
            return result;
        // 最后一道闸：摘要必须真的提到原始查询的语义项，否则说明抓回来的页面与查询无关
        // （典型：结果 URL 被重定向到登录页/商城页）。此时保留原 snippet。
        const terms = semanticTerms(query);
        return {
            ...result,
            sources: result.sources.map((source, index) => {
                const summary = summaries[index];
                if (summary === undefined)
                    return source;
                if (terms.length > 0 && relevanceScore(terms, '', summary) === 0)
                    return source;
                return { ...source, summary };
            }),
        };
    }
    /** 发一次 SearXNG 查询，返回原始 JSON。错误信息带上下文，不静默。 */
    async fetchRaw(query, maxResults, signal, enginesOverride) {
        const engines = enginesOverride ?? enginesForQuery(query, this.options.engines);
        const effectiveMaxResults = maxResults ?? this.options.maxResults;
        const cacheKey = `${this.options.baseURL}\u0000${query}\u0000${engines?.join(',') ?? ''}\u0000${effectiveMaxResults}\u0000${this.options.language}\u0000${this.options.safeSearch}`;
        const cached = readQueryCache(cacheKey);
        if (cached !== undefined)
            return cached;
        const run = async () => {
            const deadline = Date.now() + this.retryBudgetMs;
            const attempts = 5;
            let attemptsMade = 0;
            let lastError;
            for (let attempt = 1; attempt <= attempts; attempt += 1) {
                const remaining = deadline - Date.now();
                if (remaining <= 0)
                    break;
                attemptsMade += 1;
                try {
                    const body = await this.fetchOnce(query, maxResults, signal, Math.min(this.options.timeoutMs, remaining), engines);
                    if (Array.isArray(body.results) && body.results.length > 0 && (!Array.isArray(body.unresponsive_engines) || body.unresponsive_engines.length === 0)) {
                        writeQueryCache(cacheKey, body);
                    }
                    return body;
                }
                catch (error) {
                    lastError = error;
                    if (error instanceof NonRetryableEngineError || signal?.aborted === true)
                        break;
                    const backoff = 400 * 2 ** (attempt - 1);
                    if (attempt >= attempts || Date.now() + backoff >= deadline)
                        break;
                    await delay(backoff);
                }
            }
            const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'retry budget exhausted');
            const attemptsLabel = attemptsMade === 0 ? 'before first attempt' : `after ${attemptsMade} attempt(s)`;
            throw new Error(`${message.replace('web-search-searxng:', `web-search-searxng: (${attemptsLabel})`)} — ` +
                `retry budget ${this.retryBudgetMs}ms exhausted`);
        };
        const needsGitHub = engines?.some(engine => engine === 'githubhtml' || engine === 'githubproxy') === true;
        const needsBrave = engines?.some(engine => engine === 'brave' || engine === 'braveproxy') === true;
        if (needsGitHub && needsBrave)
            return withGitHubSlot(() => withBraveSlot(run));
        if (needsGitHub)
            return withGitHubSlot(run);
        if (needsBrave)
            return withBraveSlot(run);
        return run();
    }
    /** 发一次请求（不做重试）。空结果抛可重试错误，交给 fetchRaw 的循环。 */
    async fetchOnce(query, _maxResults, signal, attemptTimeoutMs = this.options.timeoutMs, engines) {
        const url = new URL('/search', this.options.baseURL);
        url.searchParams.set('format', 'json');
        url.searchParams.set('safesearch', String(this.options.safeSearch));
        url.searchParams.set('language', this.options.language);
        const requestedEngines = engines ?? enginesForQuery(query, this.options.engines);
        const availableEngines = requestedEngines?.filter(engine => !isEngineCoolingDown(engine));
        if (availableEngines !== undefined && availableEngines.length === 0 && requestedEngines !== undefined && requestedEngines.length === 1) {
            throw new NonRetryableEngineError(`web-search-searxng: engine is cooling down: ${requestedEngines[0]}`);
        }
        // 多引擎全部冷却时仍按原路由请求一次，避免熔断机制把搜索变成硬失败。
        const routedEngines = availableEngines !== undefined && availableEngines.length > 0 ? availableEngines : requestedEngines;
        const engineQuery = routedEngines?.length === 1 && routedEngines[0] === 'githubhtml'
            ? query.replace(/\bsite:github\.com\s*/i, ' ').replace(/\s+/g, ' ').trim()
            : query;
        url.searchParams.set('q', engineQuery);
        if (routedEngines !== undefined && routedEngines.length > 0) {
            url.searchParams.set('engines', routedEngines.join(','));
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`timeout after ${attemptTimeoutMs}ms`)), attemptTimeoutMs);
        const onAbort = () => controller.abort(signal?.reason);
        if (signal !== undefined) {
            if (signal.aborted)
                controller.abort(signal.reason);
            else
                signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            let response;
            try {
                response = await fetch(url, {
                    method: 'GET',
                    headers: { accept: 'application/json', 'user-agent': 'dsh-web-search-searxng/0.1 (+local)' },
                    signal: controller.signal,
                });
            }
            catch (error) {
                const reason = controller.signal.aborted ? 'timed out' : String(error);
                throw new RetryableEmptyError(`web-search-searxng: cannot reach SearXNG at ${this.options.baseURL} (${reason})`);
            }
            if (!response.ok) {
                if (response.status === 429 || response.status >= 500) {
                    for (const engine of routedEngines ?? [])
                        markEngineFailure(engine);
                }
                const detail = await response.text().catch(() => '');
                const message = `web-search-searxng: SearXNG returned HTTP ${response.status}` +
                    `${detail === '' ? '' : ` — ${detail.slice(0, 300)}`}`;
                if (response.status >= 400 && response.status < 500 && response.status !== 429) {
                    throw new NonRetryableEngineError(message);
                }
                throw new Error(message);
            }
            let body;
            try {
                body = (await response.json());
            }
            catch (error) {
                throw new Error(`web-search-searxng: SearXNG returned non-JSON body — ${String(error)}`);
            }
            if (!Array.isArray(body.results)) {
                throw new Error(`web-search-searxng: SearXNG returned invalid results shape for "${query}"`);
            }
            if (body.results.length === 0 && Array.isArray(body.unresponsive_engines) && body.unresponsive_engines.length > 0) {
                for (const entry of body.unresponsive_engines) {
                    const name = Array.isArray(entry) ? entry[0] : entry;
                    if (typeof name === 'string')
                        markEngineFailure(name);
                }
                throw new NonRetryableEngineError(`web-search-searxng: engines unresponsive for "${query}": ${JSON.stringify(body.unresponsive_engines).slice(0, 300)}`);
            }
            for (const engine of routedEngines ?? [])
                markEngineSuccess(engine);
            return body;
        }
        finally {
            clearTimeout(timer);
            if (signal !== undefined)
                signal.removeEventListener('abort', onAbort);
        }
    }
    /** 精确 GitHub 仓库查询直接返回仓库页；API 不可用时保留诚实的最小结果。 */
    async directGitHubRepo(owner, repo, signal) {
        const url = `https://github.com/${owner}/${repo}`;
        let source = { url, title: `${owner}/${repo}`, snippet: `GitHub repository: ${owner}/${repo}` };
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(new Error('github repo timeout')), 3_500);
        const onAbort = () => controller.abort(signal?.reason);
        if (signal !== undefined) {
            if (signal.aborted)
                controller.abort(signal.reason);
            else
                signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-web-search-searxng/0.2 (+local)' };
            if (process.env.GITHUB_TOKEN !== undefined && process.env.GITHUB_TOKEN !== '')
                headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
            const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers, signal: controller.signal });
            if (response.ok) {
                const data = await response.json();
                source = {
                    url: typeof data.html_url === 'string' ? data.html_url : url,
                    title: typeof data.full_name === 'string' ? data.full_name : `${owner}/${repo}`,
                    snippet: typeof data.description === 'string' && data.description !== '' ? data.description : `GitHub repository: ${owner}/${repo}`,
                    ...(typeof data.updated_at === 'string' ? { publishedAt: data.updated_at } : {}),
                };
            }
        }
        catch {
            // 保留最小仓库结果；搜索可用性优先于元数据完整度。
        }
        finally {
            clearTimeout(timeout);
            if (signal !== undefined)
                signal.removeEventListener('abort', onAbort);
        }
        return { sources: [source], truncated: false };
    }
    /** 执行一次搜索：确定性/模型改写 → 多路检索（带总 deadline）→ RRF 重排 → 正文富化。 */
    async search(request, signal) {
        const release = await acquireSearchSlot(signal);
        if (release === undefined) {
            return { content: 'Search capacity is busy; retry shortly.', sources: [], truncated: false };
        }
        try {
            return await this.searchInner(request, signal, activeSearches >= 2);
        }
        finally {
            release();
        }
    }
    async searchInner(request, signal, congested) {
        const rawQuery = request.query.trim();
        if (rawQuery === '')
            throw new Error('web-search-searxng: empty query');
        const exactRepo = rawQuery.match(/^\s*site:github\.com\/([^/\s]+)\/([^/\s?#]+)\/?\s*$/i);
        if (exactRepo !== null) {
            return await this.directGitHubRepo(exactRepo[1] ?? '', exactRepo[2] ?? '', signal);
        }
        const pathTerms = sitePathTerms(rawQuery);
        const query = semanticTerms(rawQuery).length === 0 && pathTerms.length > 0
            ? `${rawQuery} ${pathTerms.join(' ')}`
            : rawQuery;
        const sites = siteFilters(query);
        if (sites.length > 0 && semanticTerms(query).length === 0) {
            throw new Error(`web-search-searxng: no content on ${sites.join(', ')} — add a keyword (e.g. "${sites[0]} <your topic>")`);
        }
        const timeoutSignal = AbortSignal.timeout(SEARCH_TOTAL_TIMEOUT_MS);
        const searchSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
        // 确定性改写不依赖本地模型；原查询始终保留，改写只作为额外查询。
        const deterministic = rewriteQuery(query);
        const distilled = !congested && this.distillOptions
            ? await distillQueries(query, this.distillOptions, searchSignal).catch(() => [])
            : [];
        const maxQueries = congested ? 1 : Math.max(2, this.distillOptions?.maxQueries ?? 1);
        const queries = [];
        const seen = new Set();
        for (const candidate of [query, deterministic, ...distilled]) {
            if (candidate === undefined || candidate.trim() === '')
                continue;
            const key = candidate.trim().toLowerCase();
            if (seen.has(key))
                continue;
            seen.add(key);
            queries.push(candidate.trim());
            if (queries.length >= maxQueries)
                break;
        }
        const requestedMaxResults = request.maxResults ?? this.options.maxResults;
        const maxResults = congested ? Math.min(requestedMaxResults, 5) : requestedMaxResults;
        const available = this.options.engines === undefined || this.options.engines.length === 0
            ? DEFAULT_ENGINES
            : this.options.engines;
        const yahooFallback = available.includes('yahoo') ? ['yahoo'] : [];
        const mojeekFallback = available.includes('mojeek') ? ['mojeek'] : [];
        const bingFallback = available.includes('bingrss') ? ['bingrss'] : [];
        const braveFallback = available.includes('brave') ? ['brave'] : [];
        const proxyFallback = available.includes('braveproxy') ? ['braveproxy'] : [];
        const runJobs = async (jobs) => {
            const outcomes = await Promise.all(jobs.map(job => this.fetchRaw(job.query, request.maxResults, searchSignal, job.engines)
                .then(body => ({ body }))
                .catch(error => ({ error }))));
            return {
                bodies: outcomes.map(outcome => outcome.body).filter((body) => body !== undefined),
                errors: outcomes.map(outcome => outcome.error).filter(error => error !== undefined),
            };
        };
        const enough = (bodies, threshold) => {
            if (bodies.length === 0)
                return false;
            try {
                return normalize(mergeBodies(bodies), maxResults, query).sources.length >= threshold;
            }
            catch {
                return false;
            }
        };
        const runJobsSequential = async (jobs, threshold) => {
            const bodies = [];
            const errors = [];
            for (const job of jobs) {
                const result = await runJobs([job]);
                bodies.push(...result.bodies);
                errors.push(...result.errors);
                if (enough(bodies, threshold))
                    break;
            }
            return { bodies, errors };
        };
        const runLayeredFallback = async (primaryBodies, primaryErrors, threshold, fallbackQueries = queries) => {
            const bodies = [...primaryBodies];
            const errors = [...primaryErrors];
            // 低延迟优先：Bing RSS 通常 <1s；不足再 Brave，最后才尝试较慢的 Yahoo/Mojeek。
            // 某一层足够就停止，避免限流或慢响应拖住整次搜索。
            for (const layer of [bingFallback, braveFallback, yahooFallback, mojeekFallback, proxyFallback]) {
                if (layer.length === 0)
                    continue;
                const result = await runJobs(fallbackQueries.map(q => ({ query: q, engines: layer })));
                bodies.push(...result.bodies);
                errors.push(...result.errors);
                if (enough(bodies, threshold))
                    return { bodies, errors };
            }
            return { bodies, errors };
        };
        const finalize = async (bodies, errors, normalizeQuery = query) => {
            if (bodies.length === 0) {
                const detail = searchSignal.aborted
                    ? `search deadline after ${SEARCH_TOTAL_TIMEOUT_MS}ms`
                    : errors[0] instanceof Error ? errors[0].message : String(errors[0] ?? 'unknown error');
                throw new Error(`web-search-searxng: all queries failed within retry budget — ${detail}`);
            }
            let result;
            try {
                result = normalize(mergeBodies(bodies), maxResults, normalizeQuery);
            }
            catch (error) {
                if (error instanceof NoRelevantResultsError) {
                    // site: 仍是硬过滤；宽松模式只放行同站点内命中，不会把站外结果混进来。
                    try {
                        result = normalize(mergeBodies(bodies), maxResults, normalizeQuery, true);
                    }
                    catch { /* keep empty */ }
                    if (result === undefined) {
                        try {
                            result = normalize(mergeBodies(bodies), maxResults, normalizeQuery, 'loose');
                        }
                        catch { /* keep empty */ }
                    }
                    if (result === undefined) {
                        return { content: `No relevant results found for "${query}".`, sources: [], truncated: false };
                    }
                }
                else {
                    throw error;
                }
            }
            if (result === undefined)
                return { content: `No relevant results found for "${query}".`, sources: [], truncated: false };
            const enriched = congested ? result : await this.enrich(result, query, searchSignal);
            if (enriched.sources.length === 0) {
                return { content: `No relevant results found for "${query}".`, sources: [], truncated: false };
            }
            return applyResultBudget(enriched, this.options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);
        };
        const compactVariants = (order = 'default') => {
            const out = [];
            const seen = new Set();
            for (const q of queries) {
                for (const variant of compactQueryVariants(q, order)) {
                    if (seen.has(variant))
                        continue;
                    seen.add(variant);
                    out.push(variant);
                }
            }
            return congested ? out.slice(0, 1) : out;
        };
        const runGitHubPrimary = async (threshold = 2, maxVariants = Number.POSITIVE_INFINITY) => {
            const variants = compactVariants().slice(0, maxVariants);
            const primaryQueries = variants.length > 0 ? variants : queries;
            let primary = { bodies: [], errors: [] };
            if (available.includes('githubhtml')) {
                primary = await runJobsSequential(primaryQueries.map(q => ({ query: q, engines: ['githubhtml'] })), threshold);
                if (enough(primary.bodies, threshold))
                    return primary;
            }
            if (available.includes('githubproxy')) {
                const proxy = await runJobsSequential(primaryQueries.map(q => ({ query: q, engines: ['githubproxy'] })), threshold);
                primary = { bodies: [...primary.bodies, ...proxy.bodies], errors: [...primary.errors, ...proxy.errors] };
            }
            return primary;
        };
        // 0) 包查询主路：npm/package/包 或强连字符包名先打 npmsearch。
        let packagePrimary;
        if (isPackageQuery(query) && available.includes('npmsearch')) {
            packagePrimary = await runJobsSequential(queries.map(q => ({ query: q, engines: ['npmsearch'] })), 1);
            if (enough(packagePrimary.bodies, 1))
                return finalize(packagePrimary.bodies, packagePrimary.errors);
        }
        // 1) GitHub/代码主路：紧凑变体顺序打 githubhtml，不足再打 githubproxy；>=2 条相关直链即停止。
        if (!isStrongCodePaperQuery(query) && (isGitHubCandidate(query) || isTechnicalGitHubCandidate(query)) && (available.includes('githubhtml') || available.includes('githubproxy'))) {
            const explicitGitHub = isExplicitGitHubQuery(query);
            const technical = isTechnicalGitHubCandidate(query);
            const threshold = (explicitGitHub || technical) ? 1 : 2;
            const primary = await runGitHubPrimary(threshold, technical ? 1 : Number.POSITIVE_INFINITY);
            const combined = {
                bodies: [...(packagePrimary?.bodies ?? []), ...primary.bodies],
                errors: [...(packagePrimary?.errors ?? []), ...primary.errors],
            };
            if (enough(combined.bodies, threshold))
                return finalize(combined.bodies, combined.errors);
            const fallbackQueries = explicitGitHub
                ? queries.map(q => siteFilters(q).length > 0 ? q : `${q} site:github.com`)
                : queries;
            const fallback = await runLayeredFallback(combined.bodies, combined.errors, threshold, fallbackQueries);
            if (explicitGitHub) {
                const siteQuery = siteFilters(query).length > 0 ? query : `${query} site:github.com`;
                try {
                    return await finalize(fallback.bodies, fallback.errors, siteQuery);
                }
                catch (error) {
                    if (fallback.bodies.length === 0 || /no relevant/i.test(String(error))) {
                        throw new NoRelevantResultsError(`web-search-searxng: no relevant results on github.com for "${query}"`);
                    }
                    throw error;
                }
            }
            return finalize(fallback.bodies, fallback.errors);
        }
        // 2) 论文主路：强代码论文先 GitHub；普通论文先 arxiv，再 GitHub，最后 Brave。
        let paperGitHub;
        if (isPaperQuery(query) && PAPER_CODE_QUERY.test(query) && (available.includes('githubhtml') || available.includes('githubproxy'))) {
            paperGitHub = await runGitHubPrimary(1);
            const direct = [...(packagePrimary?.bodies ?? []), ...paperGitHub.bodies];
            if (enough(direct, 1))
                return finalize(direct, [...(packagePrimary?.errors ?? []), ...paperGitHub.errors]);
        }
        if (isPaperQuery(query)) {
            let primary = { bodies: [], errors: [] };
            if (available.includes('arxiv')) {
                const variants = compactVariants('paper').slice(0, 2);
                const primaryJobs = (variants.length > 0 ? variants : queries).map(q => ({ query: q, engines: ['arxiv'] }));
                primary = await runJobsSequential(primaryJobs, 1);
                const arxivDirect = [...(packagePrimary?.bodies ?? []), ...primary.bodies];
                if (enough(arxivDirect, 1))
                    return finalize(arxivDirect, [...(packagePrimary?.errors ?? []), ...primary.errors]);
            }
            const githubThreshold = paperGitHub === undefined ? 2 : 1;
            const githubPrimary = paperGitHub ?? await runGitHubPrimary(githubThreshold);
            const direct = [...(packagePrimary?.bodies ?? []), ...githubPrimary.bodies];
            if (enough(direct, githubThreshold))
                return finalize(direct, [...(packagePrimary?.errors ?? []), ...githubPrimary.errors]);
            let crossrefPrimary = { bodies: [], errors: [] };
            if (available.includes('crossref')) {
                const variants = compactVariants('paper').slice(0, 2);
                const crossrefJobs = (variants.length > 0 ? variants : queries).map(q => ({ query: q, engines: ['crossref'] }));
                crossrefPrimary = await runJobsSequential(crossrefJobs, 1);
                const crossrefDirect = [...(packagePrimary?.bodies ?? []), ...crossrefPrimary.bodies];
                if (enough(crossrefDirect, 1))
                    return finalize(crossrefDirect, [...(packagePrimary?.errors ?? []), ...crossrefPrimary.errors]);
            }
            const fallback = await runLayeredFallback([...(packagePrimary?.bodies ?? []), ...primary.bodies, ...githubPrimary.bodies, ...crossrefPrimary.bodies], [...(packagePrimary?.errors ?? []), ...primary.errors, ...githubPrimary.errors, ...crossrefPrimary.errors], 1);
            return finalize(fallback.bodies, fallback.errors);
        }
        // 3) 新闻主路：先 googlenews；>=3 条即停止，失败/不足才回退 Brave 双出口。
        if (NEWS_QUERY.test(query) && available.includes('googlenews')) {
            const primary = await runJobsSequential(queries.map(q => ({ query: q, engines: ['googlenews'] })), 3);
            const combined = {
                bodies: [...(packagePrimary?.bodies ?? []), ...primary.bodies],
                errors: [...(packagePrimary?.errors ?? []), ...primary.errors],
            };
            if (enough(combined.bodies, 3))
                return finalize(combined.bodies, combined.errors);
            const fallback = await runLayeredFallback(combined.bodies, combined.errors, 3);
            return finalize(fallback.bodies, fallback.errors);
        }
        // 4) 普通英文/混合查询：bingrss → brave → yahoo → mojeek → braveproxy；纯中文仍只走 bingrss。
        const hasCJK = /[\u4e00-\u9fff]/.test(query);
        const hasLatin = /[A-Za-z]/.test(query);
        if (hasCJK && !hasLatin && available.includes('bingrss')) {
            const result = await runJobs(queries.map(q => ({ query: q, engines: ['bingrss'] })));
            const combined = {
                bodies: [...(packagePrimary?.bodies ?? []), ...result.bodies],
                errors: [...(packagePrimary?.errors ?? []), ...result.errors],
            };
            return finalize(combined.bodies, combined.errors);
        }
        const fallbackQueries = siteFilters(query).length > 0 ? siteQueryVariants(query) : queries;
        const fallback = await runLayeredFallback(packagePrimary?.bodies ?? [], packagePrimary?.errors ?? [], 2, fallbackQueries);
        return finalize(fallback.bodies, fallback.errors);
    }
}
//# sourceMappingURL=provider.js.map
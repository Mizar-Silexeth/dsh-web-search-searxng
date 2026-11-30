/**
 * 正文富化：把排名靠前的结果抓下来，抽出正文，写进 `summary`。
 *
 * 为什么值得做：搜索引擎只给一句 snippet（80–150 字），模型据此回答时容易
 * 只答到标题级别；原生搜索之所以"读得懂"，是因为它把页面正文也交给了模型。
 * 我们本地抓取、本地抽取，不经过任何第三方。
 *
 * 设计约束：
 * 1. **有预算**：每个 URL 独立超时，整体并发有限，绝不因为一个慢站拖垮整次搜索；
 * 2. **失败即跳过**：抓不到就保留原 snippet，不报错、不阻塞主流程；
 * 3. **不引入依赖**：自己写轻量抽取（去脚本/样式/导航，优先 article/main），
 *    避免为一个函数拖进整个 readability 生态；
 * 4. **只对前 N 条做**：默认 2 条，控制延迟峰值。
 *
 * @module dsh-web-search-searxng/enrich
 */
import { lookup } from 'node:dns/promises';
/**
 * 默认值：抓 2 条、单页 4 秒、总预算 5 秒、最多 800 字。
 * 实测（2026-11-25）：不设总预算时，两个慢站会把一次搜索拖到 14 秒。
 */
export const DEFAULT_ENRICH = { top: 2, timeoutMs: 4_000, maxChars: 800, budgetMs: 5_000 };
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2_000_000;
const PAGE_CACHE_TTL_MS = 5 * 60_000;
const PAGE_CACHE_MAX_ENTRIES = 200;
const diagnostics = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
    oversized: 0,
    redirects: 0,
    cacheHits: 0,
    cacheWrites: 0,
    singleflightHits: 0,
};
const pageCache = new Map();
const pageInflight = new Map();
export function clearEnrichCache() {
    pageCache.clear();
}
export function getEnrichDiagnostics() {
    return { ...diagnostics };
}
export function resetEnrichDiagnostics() {
    diagnostics.attempted = 0;
    diagnostics.succeeded = 0;
    diagnostics.failed = 0;
    diagnostics.skipped = 0;
    diagnostics.blocked = 0;
    diagnostics.oversized = 0;
    diagnostics.redirects = 0;
    diagnostics.cacheHits = 0;
    diagnostics.cacheWrites = 0;
    diagnostics.singleflightHits = 0;
}
class EnrichBlockedError extends Error {
}
class EnrichSizeError extends Error {
}
/** 判断主机名/IP 字面量是否属于回环、私网、链路本地、保留或组播地址。 */
export function isBlockedHostname(hostname) {
    let host = hostname.toLowerCase().trim();
    while (host.endsWith('.'))
        host = host.slice(0, -1);
    host = host.replace(/^\[|\]$/g, '');
    if (host === '' || host.includes('%'))
        return true;
    if (host === 'localhost' || host.endsWith('.localhost'))
        return true;
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4) {
        const a = Number(v4[1]);
        const b = Number(v4[2]);
        if (a === 0 || a === 10 || a === 127)
            return true;
        if (a === 169 && b === 254)
            return true;
        if (a === 172 && b >= 16 && b <= 31)
            return true;
        if (a === 192 && b === 168)
            return true;
        if (a === 100 && b >= 64 && b <= 127)
            return true;
        if (a === 192 && b === 0)
            return true;
        if (a === 198 && (b === 18 || b === 19))
            return true;
        if (a >= 224)
            return true;
        return false;
    }
    if (host.includes(':')) {
        if (host.startsWith('::'))
            return true;
        if (/^f[cd][0-9a-f]{2}:/.test(host))
            return true;
        if (/^fe[89ab][0-9a-f]:/.test(host))
            return true;
        if (/^ff[0-9a-f]{2}:/.test(host))
            return true;
        if (/^64:ff9b:/.test(host))
            return true;
        return false;
    }
    return false;
}
/** 校验协议、凭据、字面量地址和 DNS 解析结果；任何私有/保留地址都拒绝。 */
export async function validateFetchURL(input) {
    const url = input instanceof URL ? input : new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new EnrichBlockedError(`unsupported scheme "${url.protocol}": only http and https`);
    }
    if (url.username.length > 0 || url.password.length > 0) {
        throw new EnrichBlockedError('credentials in URLs are not allowed');
    }
    if (isBlockedHostname(url.hostname)) {
        throw new EnrichBlockedError(`refusing to fetch a private/loopback address: ${url.hostname}`);
    }
    let records;
    try {
        records = await lookup(url.hostname, { all: true });
    }
    catch (error) {
        throw new EnrichBlockedError(`DNS resolution failed for ${url.hostname}: ${String(error)}`);
    }
    if (records.length === 0)
        throw new EnrichBlockedError(`DNS returned no address for ${url.hostname}`);
    for (const record of records) {
        if (isBlockedHostname(record.address)) {
            throw new EnrichBlockedError(`refusing to fetch ${url.hostname}: it resolves to a blocked address (${record.address})`);
        }
    }
    return url;
}
async function readResponseBytesLimited(response, maxBytes) {
    const declared = response.headers.get('content-length');
    if (declared !== null && Number(declared) > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new EnrichSizeError(`response exceeds the maximum of ${maxBytes} bytes`);
    }
    const reader = response.body?.getReader();
    if (reader === undefined)
        return new Uint8Array();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            const remaining = maxBytes - total;
            if (value.byteLength > remaining) {
                await reader.cancel().catch(() => undefined);
                throw new EnrichSizeError(`response exceeds the maximum of ${maxBytes} bytes`);
            }
            chunks.push(value);
            total += value.byteLength;
        }
    }
    finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}
/** 不该抓的扩展名（不是网页，抓了也没正文）。 */
const SKIP_EXTENSION = /\.(pdf|zip|gz|tar|7z|rar|png|jpe?g|gif|webp|svg|mp4|mp3|m4a|avi|mov|exe|dmg|iso|woff2?|ttf|css|js|json|xml)$/i;
/** 去掉整段标签（含内容），用于剥离脚本/样式/导航等噪声容器。 */
function dropBlocks(html, tag) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
    return html.replace(re, ' ');
}
/** 取最长的那一段 `<article>` / `<main>`；没有就退回整个 body。 */
function mainRegion(html) {
    for (const tag of ['article', 'main']) {
        const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
        let best = '';
        for (const match of html.matchAll(re)) {
            const body = match[1] ?? '';
            if (body.length > best.length)
                best = body;
        }
        if (best.length > 200)
            return best;
    }
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    return bodyMatch?.[1] ?? html;
}
/** 保留常见的 Markdown 结构，避免技术正文里的标题、列表和代码块被抹平。 */
function preserveMarkdownStructure(html) {
    return html
        .replace(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_match, code) => `\n\n\`\`\`\n${code}\n\`\`\`\n\n`)
        .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level, text) => `\n\n${'#'.repeat(Number(level))} ${text}\n\n`)
        .replace(/<li\b[^>]*>/gi, '\n- ')
        .replace(/<\/li>/gi, '\n')
        .replace(/<p\b[^>]*>/gi, '\n\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<br\s*\/?\s*>/gi, '\n');
}
/** HTML → 可读纯文本（无依赖的轻量实现）。 */
export function extractReadableText(html, maxChars) {
    let head = preserveMarkdownStructure(html);
    for (const tag of ['script', 'style', 'noscript', 'svg', 'iframe', 'nav', 'header', 'footer', 'aside', 'form']) {
        head = dropBlocks(head, tag);
    }
    const region = mainRegion(head);
    const text = region
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#x([0-9a-f]{2,6});/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .replace(/&#(\d{2,6});/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/\s+/g, ' ')
        .trim();
    const cleaned = trimLeadingNavigation(text);
    if (cleaned.length <= maxChars)
        return cleaned;
    // 尽量在句末断开，避免把一句话截成两半
    const cut = cleaned.slice(0, maxChars);
    const boundary = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. '), cut.lastIndexOf('！'), cut.lastIndexOf('？'));
    return boundary > maxChars * 0.6 ? cut.slice(0, boundary + 1) : `${cut}…`;
}
/**
 * 裁掉正文前的导航噪声。
 *
 * 典型症状：网易/门户类页面把「首页 应用 新闻 体育 …」这类菜单项抓成正文开头。
 * 判据：按句切分后，跳过开头的"短句碎片"（< 18 字且无句末标点），
 * 从第一个真正的长句开始算正文。若裁完不足 200 字，说明判断不可靠，保留原文。
 */
export function trimLeadingNavigation(text) {
    // 判据 A：中文正文常无空格，长句会是一整个长 token；而菜单/导航是大量 ≤8 字的短 token。
    // 若开头连续 12 个 token 都是短 token，就跳过这串短 token，从第一个长 token 起算正文。
    const tokens = text.split(/\s+/).filter(token => token !== '');
    if (tokens.length > 14 && tokens.slice(0, 12).every(token => token.length <= 8)) {
        let start = 0;
        while (start < tokens.length && (tokens[start] ?? '').length <= 8)
            start += 1;
        const candidate = tokens.slice(start).join(' ');
        if (candidate.length >= 200)
            return candidate;
    }
    // 判据 B：按句切分，跳过开头的短句碎片（< 18 字），从第一个真正的长句起算。
    const parts = text.split(/(?<=[。！？!?])/).map(part => part.trim()).filter(part => part !== '');
    if (parts.length > 1) {
        let start = 0;
        while (start < parts.length - 1) {
            const part = parts[start] ?? '';
            if (part.length >= 18)
                break;
            start += 1;
        }
        const tail = parts.slice(start).join(' ');
        if (tail.length >= 200)
            return tail;
    }
    return text;
}
/**
 * 判定"抽出来的其实还是导航/菜单"：开头 200 字里没有句末标点，且短 token 密集。
 * 命中就当作抽取失败——宁可保留原 snippet，也不给模型一段菜单。
 */
export function looksLikeNavigation(text) {
    const head = text.slice(0, 200);
    const tokens = head.split(/\s+/).filter(token => token !== '');
    const shortRatio = tokens.length === 0 ? 0 : tokens.filter(token => token.length <= 8).length / tokens.length;
    if (!/[。！？!?.]/.test(head) && tokens.length >= 12 && shortRatio > 0.8)
        return true;
    // 中文正文几乎不用空格分词；开头 150 字若没有句末标点却有一堆空格，那是菜单栏。
    const head150 = text.slice(0, 150);
    const spaces = (head150.match(/\s/g) ?? []).length;
    if (spaces >= 8 && !/[。！？!?.]/.test(head150))
        return true;
    // 真文章天然带多个句子；只有 0–2 个句末标点的"正文"通常是首页/登录页/商店页。
    const sentences = (text.match(/[。！？!?.]/g) ?? []).length;
    if (sentences < 3)
        return true;
    // 中文页面还应有足量汉字，否则是纯菜单/英文壳。
    const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const latin = (text.match(/[A-Za-z]/g) ?? []).length;
    return cjk < 80 && latin < 200;
}
/** 抓一个页面并抽正文；失败返回 undefined（调用方保留原 snippet）。 */
async function fetchPageSummaryUncached(url, options, signal) {
    diagnostics.attempted += 1;
    try {
        let current = new URL(url);
        const path = current.pathname;
        if (SKIP_EXTENSION.test(path)) {
            diagnostics.skipped += 1;
            return undefined;
        }
        const host = current.host.toLowerCase();
        if (host === 'search.brave.com' || host === 'news.google.com') {
            diagnostics.skipped += 1;
            return undefined;
        }
        // 根路径 = 首页，抓下来只会是导航/登录页，富化没有意义。
        if (path === '/' || path === '') {
            diagnostics.skipped += 1;
            return undefined;
        }
        current = await validateFetchURL(current);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('enrich timeout')), options.timeoutMs);
        const onAbort = () => controller.abort(signal?.reason);
        if (signal !== undefined) {
            if (signal.aborted)
                return undefined;
            signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            for (let hops = 0;; hops += 1) {
                const response = await fetch(current, {
                    method: 'GET',
                    redirect: 'manual',
                    headers: {
                        accept: 'text/html,application/xhtml+xml',
                        'user-agent': 'dsh-web-search-searxng/0.1 (+local enrichment)',
                    },
                    signal: controller.signal,
                });
                const isRedirect = response.status === 301 || response.status === 302 || response.status === 303
                    || response.status === 307 || response.status === 308;
                if (isRedirect) {
                    diagnostics.redirects += 1;
                    if (hops >= MAX_REDIRECTS) {
                        await response.body?.cancel().catch(() => undefined);
                        throw new Error(`exceeded the maximum of ${MAX_REDIRECTS} redirects`);
                    }
                    const location = response.headers.get('location');
                    if (location === null) {
                        await response.body?.cancel().catch(() => undefined);
                        throw new Error(`redirect (HTTP ${response.status}) without a Location header`);
                    }
                    current = await validateFetchURL(new URL(location, current));
                    await response.body?.cancel().catch(() => undefined);
                    continue;
                }
                if (!response.ok) {
                    await response.body?.cancel().catch(() => undefined);
                    diagnostics.failed += 1;
                    return undefined;
                }
                const finalPath = current.pathname;
                if (finalPath === '/' || finalPath === '') {
                    await response.body?.cancel().catch(() => undefined);
                    diagnostics.skipped += 1;
                    return undefined;
                }
                const type = response.headers.get('content-type') ?? '';
                if (!type.includes('html') && type !== '') {
                    await response.body?.cancel().catch(() => undefined);
                    diagnostics.failed += 1;
                    return undefined;
                }
                const bytes = await readResponseBytesLimited(response, MAX_RESPONSE_BYTES);
                const text = extractReadableText(new TextDecoder().decode(bytes), options.maxChars);
                if (text.length < 120 || looksLikeNavigation(text)) {
                    diagnostics.failed += 1;
                    return undefined;
                }
                diagnostics.succeeded += 1;
                return text;
            }
        }
        finally {
            clearTimeout(timer);
            if (signal !== undefined)
                signal.removeEventListener('abort', onAbort);
        }
    }
    catch (error) {
        if (error instanceof EnrichBlockedError)
            diagnostics.blocked += 1;
        else if (error instanceof EnrichSizeError)
            diagnostics.oversized += 1;
        else
            diagnostics.failed += 1;
        return undefined;
    }
}
/** 带 TTL 缓存与 singleflight 的页面富化入口。 */
export async function fetchPageSummary(url, options, signal) {
    const key = `${url}\u0000${options.maxChars}`;
    const cached = pageCache.get(key);
    if (cached !== undefined) {
        if (cached.expiresAt > Date.now()) {
            diagnostics.cacheHits += 1;
            return cached.summary;
        }
        pageCache.delete(key);
    }
    const pending = pageInflight.get(key);
    if (pending !== undefined) {
        diagnostics.singleflightHits += 1;
        return pending;
    }
    const task = fetchPageSummaryUncached(url, options, signal);
    pageInflight.set(key, task);
    try {
        const summary = await task;
        if (summary !== undefined) {
            if (pageCache.size >= PAGE_CACHE_MAX_ENTRIES) {
                const oldest = pageCache.keys().next().value;
                if (oldest !== undefined)
                    pageCache.delete(oldest);
            }
            pageCache.set(key, { expiresAt: Date.now() + PAGE_CACHE_TTL_MS, summary });
            diagnostics.cacheWrites += 1;
        }
        return summary;
    }
    finally {
        pageInflight.delete(key);
    }
}
/**
 * 并行富化前 `options.top` 条结果。返回与输入等长的数组，抓不到的为 undefined。
 * 并发上限 = top（最多 5），保证不会因为富化把延迟拉爆。
 */
export async function enrichSummaries(urls, options, signal) {
    const limit = Math.max(0, Math.min(options.top, 5, urls.length));
    if (limit === 0)
        return urls.map(() => undefined);
    // 总预算闸门：到点就中止所有未完成的抓取，返回已拿到的。
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new Error('enrich budget exhausted')), options.budgetMs);
    const onAbort = () => budget.abort(signal?.reason);
    if (signal !== undefined) {
        if (signal.aborted)
            budget.abort(signal.reason);
        else
            signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        return await Promise.all(urls.map((url, index) => (index < limit ? fetchPageSummary(url, options, budget.signal) : Promise.resolve(undefined))));
    }
    finally {
        clearTimeout(timer);
        if (signal !== undefined)
            signal.removeEventListener('abort', onAbort);
    }
}
//# sourceMappingURL=enrich.js.map
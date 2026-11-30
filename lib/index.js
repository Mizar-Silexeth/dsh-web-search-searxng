/**
 * `web-search-searxng` —— 把 DSH 的 `web_search` 接到**本机自建 SearXNG**。
 *
 * 为什么要有它：DSH 出厂的搜索 provider（`deepseek-official`）把一次搜索实现成
 * 一次完整的 Messages 请求，按 token 计在官方 API 头上；而 `dsh-search-api` 各条路
 * 也都仍然要官方凭据。本插件让搜索彻底离开第三方：
 *
 *   模型 → web_search → 本插件 → http://127.0.0.1:8888/search?format=json → 本机 SearXNG
 *
 * 于是：零官方计费、查询词不出本机、不依赖任何账号。代价是质量取决于本机
 * SearXNG 启用了哪些引擎（见 settings.yml 里的实测说明）。
 *
 * 注册方式是 `ctx.web.registerSearchProvider`，provider id 为 `searxng`；
 * 在 profile 里用 `searchProvider: searxng` 选中它。
 *
 * @module dsh-web-search-searxng
 */
import z from 'schemastery';
import { SearxngSearchProvider } from './provider.js';
export { SearxngSearchProvider, canonicalKey, cleanText, normalize } from './provider.js';
export { rewriteQuery, semanticTerms, mustHitTerms, compactQueryVariants } from './rewrite.js';
/** Cordis 插件名（loader 诊断用）。 */
export const name = 'web-search-searxng';
/** 本 provider 注册进的 web 接缝。 */
export const inject = ['web'];
/** 默认的 SearXNG 地址：只绑回环，不对外。 */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8888';
export const Config = z.object({
    baseURL: z.string().default(DEFAULT_BASE_URL),
    timeoutMs: z.number().default(15_000),
    retryBudgetMs: z.number().default(30_000),
    maxResults: z.number().default(8),
    maxTotalChars: z.number().default(12_000),
    language: z.string().default('auto'),
    safeSearch: z.number().default(0),
    engines: z.array(z.string()).default([]),
    enrichTop: z.number().default(2),
    enrichTimeoutMs: z.number().default(4_000),
    enrichChars: z.number().default(800),
    enrichBudgetMs: z.number().default(5_000),
    distillQueries: z.number().default(0),
    distillBaseURL: z.string().default('http://127.0.0.1:18081/v1'),
    distillModel: z.string().default(''),
    distillTimeoutMs: z.number().default(2_500),
});
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_RETRY_BUDGET_MS = 30_000;
/** 注册本机 SearXNG 搜索 provider。 */
export function apply(ctx, config) {
    const resolved = config;
    let parsed;
    try {
        parsed = new URL(resolved.baseURL);
    }
    catch {
        throw new Error(`web-search-searxng: baseURL is not a valid URL: ${resolved.baseURL}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`web-search-searxng: baseURL must be http(s): ${resolved.baseURL}`);
    }
    if (!Number.isFinite(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
        throw new Error(`web-search-searxng: timeoutMs must be a positive finite number ≤ ${MAX_TIMER_DELAY_MS}`);
    }
    if (!Number.isFinite(resolved.retryBudgetMs) || resolved.retryBudgetMs <= 0 || resolved.retryBudgetMs > MAX_RETRY_BUDGET_MS) {
        throw new Error(`web-search-searxng: retryBudgetMs must be a positive finite number ≤ ${MAX_RETRY_BUDGET_MS}`);
    }
    if (!Number.isInteger(resolved.maxResults) || resolved.maxResults < 1 || resolved.maxResults > 50) {
        throw new Error('web-search-searxng: maxResults must be an integer between 1 and 50');
    }
    if (!Number.isInteger(resolved.maxTotalChars) || resolved.maxTotalChars < 256 || resolved.maxTotalChars > 200_000) {
        throw new Error('web-search-searxng: maxTotalChars must be an integer between 256 and 200000');
    }
    if (![0, 1, 2].includes(resolved.safeSearch)) {
        throw new Error('web-search-searxng: safeSearch must be 0, 1, or 2');
    }
    const baseURL = parsed.toString().replace(/\/+$/, '');
    const engines = resolved.engines.length === 0 ? undefined : resolved.engines;
    if (!Number.isInteger(resolved.enrichTop) || resolved.enrichTop < 0 || resolved.enrichTop > 5) {
        throw new Error('web-search-searxng: enrichTop must be an integer between 0 and 5');
    }
    if (!Number.isFinite(resolved.enrichTimeoutMs) || resolved.enrichTimeoutMs <= 0) {
        throw new Error('web-search-searxng: enrichTimeoutMs must be a positive number');
    }
    if (!Number.isInteger(resolved.enrichChars) || resolved.enrichChars < 200 || resolved.enrichChars > 4_000) {
        throw new Error('web-search-searxng: enrichChars must be an integer between 200 and 4000');
    }
    const provider = new SearxngSearchProvider({
        baseURL,
        timeoutMs: resolved.timeoutMs,
        retryBudgetMs: resolved.retryBudgetMs,
        maxResults: resolved.maxResults,
        maxTotalChars: resolved.maxTotalChars,
        language: resolved.language,
        safeSearch: resolved.safeSearch,
        ...(engines === undefined ? {} : { engines }),
        enrich: {
            top: resolved.enrichTop,
            timeoutMs: resolved.enrichTimeoutMs,
            maxChars: resolved.enrichChars,
            budgetMs: resolved.enrichBudgetMs,
        },
        ...(resolved.distillQueries > 1
            ? {
                distill: {
                    baseURL: resolved.distillBaseURL,
                    model: resolved.distillModel,
                    timeoutMs: resolved.distillTimeoutMs,
                    maxQueries: resolved.distillQueries,
                },
            }
            : {}),
    });
    const web = ctx.web;
    web.registerSearchProvider(provider);
}
//# sourceMappingURL=index.js.map
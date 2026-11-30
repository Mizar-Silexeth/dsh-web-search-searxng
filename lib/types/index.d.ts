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
import type { Context } from 'cordis';
import z from 'schemastery';
export { SearxngSearchProvider, canonicalKey, cleanText, normalize } from './provider.js';
export { rewriteQuery, semanticTerms, mustHitTerms, compactQueryVariants } from './rewrite.js';
export type { SearchProvider, SearchRequest, SearchResult, SearchSource, SearxngOptions } from './provider.js';
/** Cordis 插件名（loader 诊断用）。 */
export declare const name = "web-search-searxng";
/** 本 provider 注册进的 web 接缝。 */
export declare const inject: string[];
/** 默认的 SearXNG 地址：只绑回环，不对外。 */
export declare const DEFAULT_BASE_URL = "http://127.0.0.1:8888";
/** 插件配置（全部有默认值）。 */
export interface Config {
    /** SearXNG 根地址（不含 `/search`）。默认 `http://127.0.0.1:8888`。 */
    baseURL?: string;
    /** 单次搜索总超时（毫秒）。本机 SearXNG 通常 1–3 秒；默认 15000。 */
    timeoutMs?: number;
    /** 单个查询所有重试的总预算（毫秒），默认 30000，上限 30000。 */
    retryBudgetMs?: number;
    /** 默认返回条数上限（`dsh-tool-web` 会再按 `maxResults` 截一次）。默认 8。 */
    maxResults?: number;
    /** 返回给模型的总字符预算（标题/URL/摘要合计），默认 12000。 */
    maxTotalChars?: number;
    /** 传给 SearXNG 的语言；`auto` = 让它自己判定。默认 `auto`。 */
    language?: string;
    /** 安全搜索：0 关 / 1 中 / 2 严。默认 0（本机自用）。 */
    safeSearch?: number;
    /** 限定引擎名；省略 = 使用内置默认集并按查询路由。 */
    engines?: string[];
    /** 正文富化：抓前 N 条结果的页面正文写进 summary；0 = 关闭。默认 2。 */
    enrichTop?: number;
    /** 单页富化抓取超时（毫秒）。默认 4000。 */
    enrichTimeoutMs?: number;
    /** 富化摘要最大字数。默认 800。 */
    enrichChars?: number;
    /** 富化总预算（毫秒）：超时即放弃，不让搜索等慢站。默认 5000。 */
    enrichBudgetMs?: number;
    /** 查询意图抽取：用可选的本地 OpenAI 兼容模型把长问句收敛成关键词组；0 = 关闭。默认 0。 */
    distillQueries?: number;
    /** 本地模型端点（OpenAI 兼容）。默认 http://127.0.0.1:18081/v1 */
    distillBaseURL?: string;
    /** 本地模型名。启用 distillQueries 后必填；也可用 DSH_SEARCH_DISTILL_MODEL 环境变量。 */
    distillModel?: string;
    /** 抽取总预算（毫秒）。默认 2500；超时用原查询，绝不让搜索等模型。 */
    distillTimeoutMs?: number;
}
export declare const Config: z<Config>;
/** 注册本机 SearXNG 搜索 provider。 */
export declare function apply(ctx: Context, config: Config): void;

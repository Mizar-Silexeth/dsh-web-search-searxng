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
import type { DistillOptions } from './distill.js';
import type { EnrichOptions } from './enrich.js';
/** 与 `@deepseek-ai/dsh-web` 的 `WebSearchSource` 结构一致（结构化类型，不引入该包）。 */
export interface SearchSource {
    readonly url: string;
    readonly title?: string;
    readonly snippet?: string;
    readonly summary?: string;
    readonly publishedAt?: string;
}
/** 与 `WebSearchRequest` 结构一致。 */
export interface SearchRequest {
    readonly query: string;
    readonly maxResults?: number;
    readonly llmProvider?: string;
}
/** 与 `WebSearchResult` 结构一致。 */
export interface SearchResult {
    readonly content?: string;
    readonly sources: readonly SearchSource[];
    readonly truncated: boolean;
}
/** 与 `WebSearchProvider` 结构一致。 */
export interface SearchProvider {
    readonly id: string;
    readonly title?: string;
    available(): boolean;
    ready?(llmProvider: string | undefined): Promise<boolean>;
    search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult>;
}
/** 完整解析后的配置。 */
export interface SearxngOptions {
    /** SearXNG 根地址，不含 `/search`。 */
    readonly baseURL: string;
    /** 单次搜索总超时（毫秒）。 */
    readonly timeoutMs: number;
    /** 单个查询所有重试的总预算（毫秒），默认 30 秒，避免超过 tool-web 的 60 秒上限。 */
    readonly retryBudgetMs?: number;
    /** 未显式要求时的结果条数上限。 */
    readonly maxResults: number;
    /** 返回给模型的总字符预算（标题/URL/摘要合计），默认 12000。 */
    readonly maxTotalChars?: number;
    /** 传给 SearXNG 的 `language`；`auto` 表示让它自行判定。 */
    readonly language: string;
    /** 0 = 不过滤，1 = 中等，2 = 严格。 */
    readonly safeSearch: number;
    /** 限定引擎名；省略 = 使用内置默认集并按查询路由。 */
    readonly engines?: readonly string[];
    /** 正文富化（抓前 N 条页面正文写进 summary）。 */
    readonly enrich: EnrichOptions;
    /** 查询意图抽取（本地小模型把长问句收敛成关键词）。 */
    readonly distill?: DistillOptions;
}
/** SearXNG `/search?format=json` 的响应体（只声明用到的字段）。 */
interface RawResponse {
    results?: unknown;
    answers?: unknown;
    suggestions?: unknown;
    unresponsive_engines?: unknown;
}
export declare function isExplicitGitHubQuery(query: string): boolean;
/** 只有显式 GitHub 或强代码标识才允许 githubhtml 优先；paper/论文/arxiv 本身不算。 */
export declare function isGitHubCandidate(query: string): boolean;
export declare function isTechnicalGitHubCandidate(query: string): boolean;
export declare function isPackageQuery(query: string): boolean;
export declare function isStrongCodePaperQuery(query: string): boolean;
/** 论文查询：显式 arxiv/paper/论文，或没有疑问词的长英文标题式查询。 */
export declare function isPaperQuery(query: string): boolean;
export declare function resetEngineHealth(): void;
export declare function getEngineHealth(): Array<[string, {
    failures: number;
    until: number;
}]>;
/**
 * 查询路由：未显式配置 engines 时使用内置默认集，再按 site/news/语言裁剪，
 * 避免把全部引擎无差别并发到每个查询。
 */
export declare function enginesForQuery(query: string, configured: readonly string[] | undefined): readonly string[] | undefined;
/** 模型最怕的两件事：整段 HTML 与超长空白。这里统一清一遍。 */
export declare function cleanText(value: unknown, limit: number): string | undefined;
/**
 * 把 URL 规整成"同一条结果"的判定键：去 fragment、去追踪参数、去掉末尾斜杠。
 * 非法 URL 或非 http(s) 协议返回 undefined（该条直接丢弃）。
 */
export declare function canonicalKey(raw: string): string | undefined;
export declare function tokenize(query: string): string[];
export declare function relevanceScore(tokens: readonly string[], title: string, text: string): number;
/** 从查询里抽出 `site:host` 限定；没有则返回空数组。 */
export declare function siteFilters(query: string): string[];
/** 提取 site:host/path 中的路径词，避免 `site:github.com/owner/repo` 被误判为空查询。 */
export declare function sitePathTerms(query: string): string[];
/** 为 site: 查询生成保留站点的短变体，提升长查询召回。 */
export declare function siteQueryVariants(query: string): string[];
/**
 * 域名可信度分。三道判据：
 * 1. 属于品牌官方域（且查询提到该品牌）→ 最高；
 * 2. 属于权威域 / .gov / .edu → 加分；
 * 3. 域名里含查询中的品牌词，但既非官方也不权威 → **降分**（SEO 仿冒站的典型特征：
 *    deepseek-harness-plugin.com、deepseekharness.best 这类）。
 */
export declare function domainTrust(url: string, query: string): number;
/**
 * 相关性闸门：至少命中一个语义项、所有必须命中词命中，并满足最小覆盖数。
 * 官方品牌域允许只命中核心实体（例如 SearXNG 官方文档根路径），但普通
 * 权威域（例如任意 GitHub 仓库）不享受这个例外，避免 ARTEX 单词沾边。
 */
export declare function isRelevantResult(query: string, url: string, title: string, text: string): boolean;
/**
 * 标题指纹：去掉站点后缀、标点与空白，取字符 3-gram 集合。
 *
 * 为什么需要：同一条新闻常被 163 / 腾讯新闻 / 搜狐 / 东方财富 各自转载，
 * 标题几乎一样。原生搜索不会把四个转载排在一起——那既浪费名额，也让模型
 * 误以为"多个来源独立印证"。
 */
export declare function titleSignature(title: string): Set<string>;
/** Jaccard 相似度：>= 0.72 视为同一篇内容的不同转载。 */
export declare function isNearDuplicate(a: Set<string>, b: Set<string>): boolean;
/** 把 SearXNG 的 JSON 响应折成 DSH 的搜索结果。纯函数，便于单测。 */
export declare function normalize(body: RawResponse, maxResults: number, query?: string, relaxed?: boolean | 'loose'): SearchResult;
/** 调本机 SearXNG 的搜索 provider。 */
export declare class SearxngSearchProvider implements SearchProvider {
    readonly id = "searxng";
    readonly title = "Local SearXNG";
    private readonly options;
    private readonly enrichOptions;
    private readonly distillOptions;
    private readonly retryBudgetMs;
    constructor(options: SearxngOptions);
    /** 只做本地判定，不发网络请求（接口约定要求）。 */
    available(): boolean;
    /** 无需凭据，永远就绪。 */
    ready(): Promise<boolean>;
    /**
     * 正文富化：只对排名前 N 条抓页面正文。失败静默跳过（保留原 snippet），
     * 但**绝不因为富化失败而让整次搜索失败**——搜索可用性优先于富化完整度。
     */
    private enrich;
    /** 发一次 SearXNG 查询，返回原始 JSON。错误信息带上下文，不静默。 */
    private fetchRaw;
    /** 发一次请求（不做重试）。空结果抛可重试错误，交给 fetchRaw 的循环。 */
    private fetchOnce;
    /** 精确 GitHub 仓库查询直接返回仓库页；API 不可用时保留诚实的最小结果。 */
    private directGitHubRepo;
    /** 执行一次搜索：确定性/模型改写 → 多路检索（带总 deadline）→ RRF 重排 → 正文富化。 */
    search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult>;
    private searchInner;
}
export {};

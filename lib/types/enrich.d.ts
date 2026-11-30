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
/** 富化参数。 */
export interface EnrichOptions {
    /** 富化前 N 条结果；0 = 关闭。 */
    readonly top: number;
    /** 单个 URL 的抓取超时（毫秒）。 */
    readonly timeoutMs: number;
    /** 写进 summary 的最大字符数。 */
    readonly maxChars: number;
    /** 全部富化的总预算（毫秒）：超时即放弃未完成的，绝不让搜索等它。 */
    readonly budgetMs: number;
}
/**
 * 默认值：抓 2 条、单页 4 秒、总预算 5 秒、最多 800 字。
 * 实测（2026-11-25）：不设总预算时，两个慢站会把一次搜索拖到 14 秒。
 */
export declare const DEFAULT_ENRICH: EnrichOptions;
export interface EnrichDiagnostics {
    attempted: number;
    succeeded: number;
    failed: number;
    skipped: number;
    blocked: number;
    oversized: number;
    redirects: number;
    cacheHits: number;
    cacheWrites: number;
    singleflightHits: number;
}
export declare function clearEnrichCache(): void;
export declare function getEnrichDiagnostics(): EnrichDiagnostics;
export declare function resetEnrichDiagnostics(): void;
/** 判断主机名/IP 字面量是否属于回环、私网、链路本地、保留或组播地址。 */
export declare function isBlockedHostname(hostname: string): boolean;
/** 校验协议、凭据、字面量地址和 DNS 解析结果；任何私有/保留地址都拒绝。 */
export declare function validateFetchURL(input: string | URL): Promise<URL>;
/** HTML → 可读纯文本（无依赖的轻量实现）。 */
export declare function extractReadableText(html: string, maxChars: number): string;
/**
 * 裁掉正文前的导航噪声。
 *
 * 典型症状：网易/门户类页面把「首页 应用 新闻 体育 …」这类菜单项抓成正文开头。
 * 判据：按句切分后，跳过开头的"短句碎片"（< 18 字且无句末标点），
 * 从第一个真正的长句开始算正文。若裁完不足 200 字，说明判断不可靠，保留原文。
 */
export declare function trimLeadingNavigation(text: string): string;
/**
 * 判定"抽出来的其实还是导航/菜单"：开头 200 字里没有句末标点，且短 token 密集。
 * 命中就当作抽取失败——宁可保留原 snippet，也不给模型一段菜单。
 */
export declare function looksLikeNavigation(text: string): boolean;
/** 带 TTL 缓存与 singleflight 的页面富化入口。 */
export declare function fetchPageSummary(url: string, options: EnrichOptions, signal?: AbortSignal): Promise<string | undefined>;
/**
 * 并行富化前 `options.top` 条结果。返回与输入等长的数组，抓不到的为 undefined。
 * 并发上限 = top（最多 5），保证不会因为富化把延迟拉爆。
 */
export declare function enrichSummaries(urls: readonly string[], options: EnrichOptions, signal?: AbortSignal): Promise<Array<string | undefined>>;

/**
 * 查询意图抽取（query distillation）。
 *
 * ## 为什么需要
 *
 * 2026-11-25 实测：把自然语言查询直接丢给关键词引擎会跑偏。
 *
 * | 查询 | 直接搜的结果 |
 * |---|---|
 * | `为什么 node fetch 在 macOS 上 DNS 解析慢` | 汉典「为 wéi、wèi」、某培训站 |
 * | `how to avoid prompt prefix cache invalidation agent` | 剑桥词典「AVOID」、若干无关 CSDN |
 *
 * 病因不是引擎不行，是**疑问句里承载语义的词被稀释**：`为什么`、`how to`、`上`、`的`
 * 这些词在字面匹配里没有信息量，却参与打分并把无关结果拉上来。
 *
 * DeepSeek 官方搜索之所以"好用"，是因为搜索发生在一次模型回合内，模型先理解再搜。
 * 我们复刻这一环：用一个**本地小模型**把长问句提炼成 2–3 组关键词，再分别检索、合并重排。
 * 模型跑在本机（127.0.0.1:18081），不联网、不计费。
 *
 * ## 设计约束
 *
 * 1. **有预算**：默认 2500ms。超时/失败/输出不合规 → 直接用原查询，**绝不拖慢搜索**；
 * 2. **只在必要时触发**：短查询、纯关键词、带 `site:` 的一律跳过（省延迟、省算力）；
 * 3. **不倒退**：原查询始终会再搜一次，抽取结果只是"加菜"，不加就退回原样；
 * 4. **可关**：配置 `distillTop: 0` 即完全停用。
 *
 * @module dsh-web-search-searxng/distill
 */
/** 抽取参数。 */
export interface DistillOptions {
    /** 本地 OpenAI 兼容端点，例如 http://127.0.0.1:18081/v1 */
    readonly baseURL: string;
    /** 模型名（本机 mlx-vlm 服务要求写绝对路径） */
    readonly model: string;
    /** 总预算（毫秒）。超时即放弃，用原查询。 */
    readonly timeoutMs: number;
    /** 最多产出几组关键词（含原查询）。 */
    readonly maxQueries: number;
}
/** 默认值：本地 OpenAI 兼容端点，2.5 秒预算，最多 3 组；模型名必须显式配置。 */
export declare const DEFAULT_DISTILL: DistillOptions;
/** 判断是否值得做意图抽取。 */
export declare function shouldDistill(query: string): boolean;
/** 清洗模型输出：只接受字符串数组，去重、限长、剔除明显是解释文字的行。 */
export declare function parseQueries(raw: string, original: string, maxQueries: number): string[];
/**
 * 用本地模型把查询提炼成若干关键词组。
 * 任何失败都返回空数组（调用方回退到原查询），不抛错。
 */
export declare function distillQueries(query: string, options: DistillOptions, signal?: AbortSignal): Promise<string[]>;

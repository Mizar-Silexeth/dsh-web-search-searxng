/**
 * 确定性查询改写与语义项提取。
 *
 * 设计边界：
 * - 只做可解释的规则清洗，不调用模型、不发网络请求；
 * - 原查询始终由 provider 保留，本模块的改写只作为额外查询；
 * - 版本号、错误码、实体名不做臆测，只删除明确的疑问/填充词。
 */
/**
 * 从查询里提取“语义项”。CJK 连续段按一个整体处理，避免 2-gram 把
 * 查询覆盖率分母吹大；拉丁词保留版本号、错误码和技术标识。
 */
export declare function semanticTerms(query: string): string[];
/**
 * 保留原始大小写的实体/标识词。用于避免 MemBench 命中 Arm-membench、
 * RULER 命中普通 ruler 词典页等子串误判。
 */
export declare function entityTerms(query: string): string[];
/** 首个 capitalized bigram 作为实体短语；排除月份、疑问词和通用技术词。 */
export declare function entityPhrases(query: string): string[];
/** 生成紧凑查询变体：优先保留版本号/标识符，再取前 3–4 个语义项。 */
export declare function compactQueryVariants(query: string, order?: 'default' | 'paper'): string[];
/** 必须命中的词：首个语义项、字母数字混合标识，以及 27.2.1 这类点分版本号。 */
export declare function mustHitTerms(query: string, terms?: readonly string[]): string[];
/**
 * 确定性改写：去掉 how/why/avoid/为什么/怎么/如何 等填充词。
 * 如果改写后为空、与原查询相同，或没有剩余语义项，则返回 undefined。
 */
export declare function rewriteQuery(query: string): string | undefined;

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
/** 默认值：本地 OpenAI 兼容端点，2.5 秒预算，最多 3 组；模型名必须显式配置。 */
export const DEFAULT_DISTILL = {
    baseURL: 'http://127.0.0.1:18081/v1',
    model: process.env.DSH_SEARCH_DISTILL_MODEL ?? '',
    timeoutMs: 2_500,
    maxQueries: 3,
};
/** 疑问/填充词：出现即视为"自然语言问句"，值得抽取。 */
const QUESTION_MARKERS = /(为什么|怎么|如何|怎样|什么|哪些|是否|能不能|可不可以|该不该|有没有|是不是|多少|几个|如何避免|why|how|what|which|when|where|should|can|could|does|is it|best way)/i;
/** 判断是否值得做意图抽取。 */
export function shouldDistill(query) {
    const trimmed = query.trim();
    if (trimmed.length === 0)
        return false;
    // 带 site:/filetype: 等操作符的查询是精确检索，改写成关键词会破坏语义
    if (/\b(site|filetype|inurl|intitle):/i.test(trimmed))
        return false;
    const latinWords = trimmed.match(/[A-Za-z][A-Za-z0-9+#._-]*/g) ?? [];
    const cjkChars = trimmed.match(/[\u4e00-\u9fff]/g) ?? [];
    // 纯中文短查询（如「腾讯混元 Hy4」）关键词本身就很准，不必抽取
    if (cjkChars.length > 0 && cjkChars.length <= 8 && latinWords.length === 0 && !QUESTION_MARKERS.test(trimmed))
        return false;
    if (QUESTION_MARKERS.test(trimmed))
        return true;
    // 长查询（> 6 个拉丁词 或 > 20 个汉字）也值得收敛
    return latinWords.length > 6 || cjkChars.length > 20;
}
/** 清洗模型输出：只接受字符串数组，去重、限长、剔除明显是解释文字的行。 */
export function parseQueries(raw, original, maxQueries) {
    const match = /\[[\s\S]*?\]/.exec(raw);
    const text = match?.[0] ?? raw;
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return [];
    }
    if (!Array.isArray(parsed))
        return [];
    const out = [];
    // 模型偶尔仍会保留疑问/filler 词（"avoid prompt prefix cache"）。
    // 这类查询会把词典站排在前面，所以宁可少一组，也不要这种。
    const FILLER = /\b(avoid|how|why|what|best|guide|tutorial|learn|should|can|could|does)\b|(怎么|如何|为什么|怎样|是否|能不能)/i;
    for (const item of parsed) {
        if (typeof item !== 'string')
            continue;
        const query = item.replace(/^[\s"'`]+|[\s"'`]+$/g, '').replace(/\s+/g, ' ').trim();
        if (query.length < 2 || query.length > 120)
            continue;
        // 模型偶尔会输出解释句；关键词不该带句号
        if (/[。！？]$/.test(query))
            continue;
        const pruned = query.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
        const words = pruned.split(/\s+/).filter(word => word.length > 0);
        if (words.length < 2 && !/[\u4e00-\u9fff]{2,}/.test(pruned))
            continue;
        if (query.toLowerCase() === original.toLowerCase())
            continue;
        if (out.some(existing => existing.toLowerCase() === pruned.toLowerCase()))
            continue;
        out.push(pruned);
        if (out.length >= Math.max(0, maxQueries - 1))
            break;
    }
    return out;
}
/** 提示词：要求严格 JSON，不要解释。用英文指令 + 中文示例，实测最稳。 */
function buildPrompt(query) {
    return [
        'Extract 2 keyword search queries from the user question below.',
        'Rules:',
        '- Keep every entity, product name, version, error code and technical term.',
        '- Drop question words and filler: avoid, how to, best way, why, what, guide, why/how/为什么/怎么/如何/是不是/为什么.',
        '- NEVER put "avoid", "how", "why", "what", "best" or their Chinese equivalents into a query.',
        '- Each query must be 2-6 words, suitable for a search engine.',
        '- Reply with a JSON array of strings only. No explanation, no markdown.',
        '',
        `Question: ${query}`,
        '',
        'JSON:',
    ].join('\n');
}
/**
 * 用本地模型把查询提炼成若干关键词组。
 * 任何失败都返回空数组（调用方回退到原查询），不抛错。
 */
export async function distillQueries(query, options, signal) {
    if (options.maxQueries <= 1 || options.model.trim() === '')
        return [];
    if (!shouldDistill(query))
        return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('distill timeout')), options.timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== undefined) {
        if (signal.aborted)
            return [];
        signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const response = await fetch(new URL('/chat/completions', options.baseURL), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                model: options.model,
                messages: [{ role: 'user', content: buildPrompt(query) }],
                temperature: 0,
                max_tokens: 160,
            }),
            signal: controller.signal,
        });
        if (!response.ok)
            return [];
        const body = (await response.json());
        const raw = body.choices?.[0]?.message?.content ?? '';
        return parseQueries(raw, query, options.maxQueries);
    }
    catch {
        // 本地模型没起、超时、返回怪东西 —— 一律静默回退（搜索本身不该因此失败）
        return [];
    }
    finally {
        clearTimeout(timer);
        if (signal !== undefined)
            signal.removeEventListener('abort', onAbort);
    }
}
//# sourceMappingURL=distill.js.map
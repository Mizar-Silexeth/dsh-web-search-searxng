/**
 * 确定性查询改写与语义项提取。
 *
 * 设计边界：
 * - 只做可解释的规则清洗，不调用模型、不发网络请求；
 * - 原查询始终由 provider 保留，本模块的改写只作为额外查询；
 * - 版本号、错误码、实体名不做臆测，只删除明确的疑问/填充词。
 */
const ENGLISH_FILLER = new Set([
    'a', 'an', 'and', 'are', 'at', 'be', 'best', 'by', 'can', 'could', 'does',
    'for', 'from', 'guide', 'how', 'in', 'is', 'it', 'learn', 'of', 'on', 'or',
    'please', 'should', 'the', 'to', 'tutorial', 'way', 'what', 'when', 'where',
    'which', 'who', 'why', 'with', 'avoid',
]);
const CHINESE_FILLER = [
    '为什么', '为何', '怎么', '如何', '怎样', '什么', '哪些', '是否', '能不能',
    '可不可以', '该不该', '有没有', '是不是', '多少', '几个', '一下', '帮我',
    '请问', '请',
];
const OPERATOR_PATTERN = /\b(?:site|filetype|inurl|intitle|intext)\s*:\s*\S+/gi;
const CHINESE_FILLER_PATTERN = new RegExp(CHINESE_FILLER.join('|'), 'g');
const SINGLE_CHINESE_FILLER_PATTERN = /(^|\s)(?:的|了|和|与|在|是|有|我|你|他|它|这|那|都|也)(?=\s|$)/g;
const COMPACT_GENERIC = new Set([
    'benchmark', 'benchmarks', 'long', 'context', 'synthetic', 'task', 'tasks',
    'paper', 'papers', '论文', 'github', 'repo', 'repository', '仓库', '源码',
    'code', 'codes', 'codebase', 'program', 'programming', 'software', 'tool',
    'tools', 'example', 'examples', 'using', 'use',
]);
const ENTITY_GENERIC = new Set([
    'github', 'python', 'net', 'llm', 'api', 'html', 'json', 'http', 'https',
    'dns', 'cpu', 'gpu', 'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december', 'what',
    'why', 'how', 'when', 'where', 'which',
]);
const ENTITY_PHRASE_GENERIC = new Set([
    'learning', 'program', 'code', 'representations', 'binary', 'diffing',
    'memory', 'long', 'term', 'open', 'source', 'release', 'notes', 'security',
    'content', 'benchmark', 'paper', 'using', 'with', 'from', 'about',
]);
function uniquePush(out, seen, value) {
    if (value === '' || seen.has(value))
        return;
    seen.add(value);
    out.push(value);
}
/**
 * 从查询里提取“语义项”。CJK 连续段按一个整体处理，避免 2-gram 把
 * 查询覆盖率分母吹大；拉丁词保留版本号、错误码和技术标识。
 */
export function semanticTerms(query) {
    const lower = query.toLowerCase().replace(OPERATOR_PATTERN, ' ');
    const out = [];
    const seen = new Set();
    for (const word of lower.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
        if (ENGLISH_FILLER.has(word))
            continue;
        uniquePush(out, seen, word);
    }
    for (const rawRun of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
        const run = rawRun.replace(CHINESE_FILLER_PATTERN, '').trim();
        if (run === '')
            continue;
        uniquePush(out, seen, run);
    }
    return out;
}
/**
 * 保留原始大小写的实体/标识词。用于避免 MemBench 命中 Arm-membench、
 * RULER 命中普通 ruler 词典页等子串误判。
 */
export function entityTerms(query) {
    const out = [];
    const seen = new Set();
    const pattern = /\b(?:[A-Z]{2,}[A-Za-z0-9._+-]*|[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+)\b/g;
    for (const match of query.replace(OPERATOR_PATTERN, ' ').matchAll(pattern)) {
        const term = match[0];
        if (term.length < 2 || ENTITY_GENERIC.has(term.toLowerCase()) || seen.has(term))
            continue;
        seen.add(term);
        out.push(term);
    }
    return out;
}
/** 首个 capitalized bigram 作为实体短语；排除月份、疑问词和通用技术词。 */
export function entityPhrases(query) {
    const pattern = /\b([A-Z][A-Za-z0-9._+-]*)\s+([A-Z][A-Za-z0-9._+-]*)\b/g;
    for (const match of query.replace(OPERATOR_PATTERN, ' ').matchAll(pattern)) {
        const first = match[1] ?? '';
        const second = match[2] ?? '';
        if (ENTITY_GENERIC.has(first.toLowerCase()) || ENTITY_GENERIC.has(second.toLowerCase()))
            continue;
        if (ENTITY_PHRASE_GENERIC.has(first.toLowerCase()) || ENTITY_PHRASE_GENERIC.has(second.toLowerCase()))
            continue;
        return [`${first} ${second}`];
    }
    return [];
}
/** 生成紧凑查询变体：优先保留版本号/标识符，再取前 3–4 个语义项。 */
export function compactQueryVariants(query, order = 'default') {
    const terms = semanticTerms(query).filter(term => !COMPACT_GENERIC.has(term));
    if (terms.length === 0)
        return [];
    const isIdentifier = (term) => (/[a-z]/i.test(term) && /[0-9]/.test(term)) || /^[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:[-+][a-z0-9.-]+)?$/i.test(term);
    const identifiers = terms.filter(isIdentifier);
    const ordered = [...identifiers, ...terms.filter(term => !isIdentifier(term))];
    const variants = [];
    const seen = new Set();
    const add = (items) => {
        const value = items.join(' ').trim();
        if (value === '' || seen.has(value))
            return;
        seen.add(value);
        variants.push(value);
    };
    if (order === 'paper') {
        add(ordered.slice(0, 2));
        add(ordered.slice(0, 1));
        add(ordered.slice(0, 4));
    }
    else {
        add(ordered.slice(0, 4));
        add(ordered.slice(0, 2));
        add(ordered.slice(0, 1));
    }
    for (const term of terms.filter(term => term.length >= 6).slice(0, 3))
        add([term]);
    return variants;
}
/** 必须命中的词：首个语义项、字母数字混合标识，以及 27.2.1 这类点分版本号。 */
export function mustHitTerms(query, terms = semanticTerms(query)) {
    const out = [];
    const seen = new Set();
    const firstEntity = terms.find(term => !/^[0-9]+$/.test(term)) ?? terms[0];
    if (firstEntity !== undefined)
        uniquePush(out, seen, firstEntity);
    for (const term of terms) {
        const hasLetter = /[a-z]/i.test(term);
        const hasDigit = /[0-9]/.test(term);
        const dottedVersion = /^[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:[-+][a-z0-9.-]+)?$/i.test(term);
        if ((hasLetter && hasDigit) || dottedVersion)
            uniquePush(out, seen, term);
    }
    return out;
}
/**
 * 确定性改写：去掉 how/why/avoid/为什么/怎么/如何 等填充词。
 * 如果改写后为空、与原查询相同，或没有剩余语义项，则返回 undefined。
 */
export function rewriteQuery(query) {
    const trimmed = query.trim();
    if (trimmed === '')
        return undefined;
    const operators = [];
    const withoutOperators = trimmed.replace(OPERATOR_PATTERN, match => {
        operators.push(match);
        return ' ';
    });
    let rewritten = withoutOperators
        .replace(/\b[a-z0-9][a-z0-9._+-]*\b/gi, word => ENGLISH_FILLER.has(word.toLowerCase()) ? ' ' : word)
        .replace(CHINESE_FILLER_PATTERN, ' ')
        .replace(SINGLE_CHINESE_FILLER_PATTERN, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (rewritten === '')
        return undefined;
    rewritten = [...operators, rewritten].join(' ').replace(/\s+/g, ' ').trim();
    if (rewritten.toLowerCase() === trimmed.toLowerCase())
        return undefined;
    if (semanticTerms(rewritten).length === 0)
        return undefined;
    return rewritten;
}
//# sourceMappingURL=rewrite.js.map
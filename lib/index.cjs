"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/index.ts
var index_exports = {};
__export(index_exports, {
  Config: () => Config,
  DEFAULT_BASE_URL: () => DEFAULT_BASE_URL,
  SearxngSearchProvider: () => SearxngSearchProvider,
  apply: () => apply,
  canonicalKey: () => canonicalKey,
  cleanText: () => cleanText,
  compactQueryVariants: () => compactQueryVariants,
  inject: () => inject,
  mustHitTerms: () => mustHitTerms,
  name: () => name,
  normalize: () => normalize,
  rewriteQuery: () => rewriteQuery,
  semanticTerms: () => semanticTerms
});
module.exports = __toCommonJS(index_exports);
var import_schemastery = __toESM(require("schemastery"), 1);

// src/distill.ts
var DEFAULT_DISTILL = {
  baseURL: "http://127.0.0.1:18081/v1",
  model: process.env.DSH_SEARCH_DISTILL_MODEL ?? "",
  timeoutMs: 2500,
  maxQueries: 3
};
var QUESTION_MARKERS = /(为什么|怎么|如何|怎样|什么|哪些|是否|能不能|可不可以|该不该|有没有|是不是|多少|几个|如何避免|why|how|what|which|when|where|should|can|could|does|is it|best way)/i;
function shouldDistill(query) {
  const trimmed = query.trim();
  if (trimmed.length === 0) return false;
  if (/\b(site|filetype|inurl|intitle):/i.test(trimmed)) return false;
  const latinWords = trimmed.match(/[A-Za-z][A-Za-z0-9+#._-]*/g) ?? [];
  const cjkChars = trimmed.match(/[\u4e00-\u9fff]/g) ?? [];
  if (cjkChars.length > 0 && cjkChars.length <= 8 && latinWords.length === 0 && !QUESTION_MARKERS.test(trimmed)) return false;
  if (QUESTION_MARKERS.test(trimmed)) return true;
  return latinWords.length > 6 || cjkChars.length > 20;
}
function parseQueries(raw, original, maxQueries) {
  const match = /\[[\s\S]*?\]/.exec(raw);
  const text = match?.[0] ?? raw;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  const FILLER = /\b(avoid|how|why|what|best|guide|tutorial|learn|should|can|could|does)\b|(怎么|如何|为什么|怎样|是否|能不能)/i;
  for (const item of parsed) {
    if (typeof item !== "string") continue;
    const query = item.replace(/^[\s"'`]+|[\s"'`]+$/g, "").replace(/\s+/g, " ").trim();
    if (query.length < 2 || query.length > 120) continue;
    if (/[。！？]$/.test(query)) continue;
    const pruned = query.replace(FILLER, " ").replace(/\s+/g, " ").trim();
    const words = pruned.split(/\s+/).filter((word) => word.length > 0);
    if (words.length < 2 && !/[\u4e00-\u9fff]{2,}/.test(pruned)) continue;
    if (query.toLowerCase() === original.toLowerCase()) continue;
    if (out.some((existing) => existing.toLowerCase() === pruned.toLowerCase())) continue;
    out.push(pruned);
    if (out.length >= Math.max(0, maxQueries - 1)) break;
  }
  return out;
}
function buildPrompt(query) {
  return [
    "Extract 2 keyword search queries from the user question below.",
    "Rules:",
    "- Keep every entity, product name, version, error code and technical term.",
    "- Drop question words and filler: avoid, how to, best way, why, what, guide, why/how/\u4E3A\u4EC0\u4E48/\u600E\u4E48/\u5982\u4F55/\u662F\u4E0D\u662F/\u4E3A\u4EC0\u4E48.",
    '- NEVER put "avoid", "how", "why", "what", "best" or their Chinese equivalents into a query.',
    "- Each query must be 2-6 words, suitable for a search engine.",
    "- Reply with a JSON array of strings only. No explanation, no markdown.",
    "",
    `Question: ${query}`,
    "",
    "JSON:"
  ].join("\n");
}
async function distillQueries(query, options, signal) {
  if (options.maxQueries <= 1 || options.model.trim() === "") return [];
  if (!shouldDistill(query)) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("distill timeout")), options.timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal !== void 0) {
    if (signal.aborted) return [];
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetch(new URL("/chat/completions", options.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        messages: [{ role: "user", content: buildPrompt(query) }],
        temperature: 0,
        max_tokens: 160
      }),
      signal: controller.signal
    });
    if (!response.ok) return [];
    const body = await response.json();
    const raw = body.choices?.[0]?.message?.content ?? "";
    return parseQueries(raw, query, options.maxQueries);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (signal !== void 0) signal.removeEventListener("abort", onAbort);
  }
}

// src/enrich.ts
var import_promises = require("node:dns/promises");
var DEFAULT_ENRICH = { top: 2, timeoutMs: 4e3, maxChars: 800, budgetMs: 5e3 };
var MAX_REDIRECTS = 5;
var MAX_RESPONSE_BYTES = 2e6;
var PAGE_CACHE_TTL_MS = 5 * 6e4;
var PAGE_CACHE_MAX_ENTRIES = 200;
var diagnostics = {
  attempted: 0,
  succeeded: 0,
  failed: 0,
  skipped: 0,
  blocked: 0,
  oversized: 0,
  redirects: 0,
  cacheHits: 0,
  cacheWrites: 0,
  singleflightHits: 0
};
var pageCache = /* @__PURE__ */ new Map();
var pageInflight = /* @__PURE__ */ new Map();
var EnrichBlockedError = class extends Error {
};
var EnrichSizeError = class extends Error {
};
function isBlockedHostname(hostname) {
  let host = hostname.toLowerCase().trim();
  while (host.endsWith(".")) host = host.slice(0, -1);
  host = host.replace(/^\[|\]$/g, "");
  if (host === "" || host.includes("%")) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (host.includes(":")) {
    if (host.startsWith("::")) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
    if (/^ff[0-9a-f]{2}:/.test(host)) return true;
    if (/^64:ff9b:/.test(host)) return true;
    return false;
  }
  return false;
}
async function validateFetchURL(input) {
  const url = input instanceof URL ? input : new URL(input);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new EnrichBlockedError(`unsupported scheme "${url.protocol}": only http and https`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new EnrichBlockedError("credentials in URLs are not allowed");
  }
  if (isBlockedHostname(url.hostname)) {
    throw new EnrichBlockedError(`refusing to fetch a private/loopback address: ${url.hostname}`);
  }
  let records;
  try {
    records = await (0, import_promises.lookup)(url.hostname, { all: true });
  } catch (error) {
    throw new EnrichBlockedError(`DNS resolution failed for ${url.hostname}: ${String(error)}`);
  }
  if (records.length === 0) throw new EnrichBlockedError(`DNS returned no address for ${url.hostname}`);
  for (const record of records) {
    if (isBlockedHostname(record.address)) {
      throw new EnrichBlockedError(`refusing to fetch ${url.hostname}: it resolves to a blocked address (${record.address})`);
    }
  }
  return url;
}
async function readResponseBytesLimited(response, maxBytes) {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => void 0);
    throw new EnrichSizeError(`response exceeds the maximum of ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  if (reader === void 0) return new Uint8Array();
  const chunks = [];
  let total = 0;
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        await reader.cancel().catch(() => void 0);
        throw new EnrichSizeError(`response exceeds the maximum of ${maxBytes} bytes`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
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
var SKIP_EXTENSION = /\.(pdf|zip|gz|tar|7z|rar|png|jpe?g|gif|webp|svg|mp4|mp3|m4a|avi|mov|exe|dmg|iso|woff2?|ttf|css|js|json|xml)$/i;
function dropBlocks(html, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
  return html.replace(re, " ");
}
function mainRegion(html) {
  for (const tag of ["article", "main"]) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
    let best = "";
    for (const match of html.matchAll(re)) {
      const body = match[1] ?? "";
      if (body.length > best.length) best = body;
    }
    if (best.length > 200) return best;
  }
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return bodyMatch?.[1] ?? html;
}
function preserveMarkdownStructure(html) {
  return html.replace(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_match, code) => `

\`\`\`
${code}
\`\`\`

`).replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level, text) => `

${"#".repeat(Number(level))} ${text}

`).replace(/<li\b[^>]*>/gi, "\n- ").replace(/<\/li>/gi, "\n").replace(/<p\b[^>]*>/gi, "\n\n").replace(/<\/p>/gi, "\n\n").replace(/<br\s*\/?\s*>/gi, "\n");
}
function extractReadableText(html, maxChars) {
  let head = preserveMarkdownStructure(html);
  for (const tag of ["script", "style", "noscript", "svg", "iframe", "nav", "header", "footer", "aside", "form"]) {
    head = dropBlocks(head, tag);
  }
  const region = mainRegion(head);
  const text = region.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#x([0-9a-f]{2,6});/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16))).replace(/&#(\d{2,6});/g, (_, code) => String.fromCodePoint(Number(code))).replace(/\s+/g, " ").trim();
  const cleaned = trimLeadingNavigation(text);
  if (cleaned.length <= maxChars) return cleaned;
  const cut = cleaned.slice(0, maxChars);
  const boundary = Math.max(cut.lastIndexOf("\u3002"), cut.lastIndexOf(". "), cut.lastIndexOf("\uFF01"), cut.lastIndexOf("\uFF1F"));
  return boundary > maxChars * 0.6 ? cut.slice(0, boundary + 1) : `${cut}\u2026`;
}
function trimLeadingNavigation(text) {
  const tokens = text.split(/\s+/).filter((token) => token !== "");
  if (tokens.length > 14 && tokens.slice(0, 12).every((token) => token.length <= 8)) {
    let start = 0;
    while (start < tokens.length && (tokens[start] ?? "").length <= 8) start += 1;
    const candidate = tokens.slice(start).join(" ");
    if (candidate.length >= 200) return candidate;
  }
  const parts = text.split(/(?<=[。！？!?])/).map((part) => part.trim()).filter((part) => part !== "");
  if (parts.length > 1) {
    let start = 0;
    while (start < parts.length - 1) {
      const part = parts[start] ?? "";
      if (part.length >= 18) break;
      start += 1;
    }
    const tail = parts.slice(start).join(" ");
    if (tail.length >= 200) return tail;
  }
  return text;
}
function looksLikeNavigation(text) {
  const head = text.slice(0, 200);
  const tokens = head.split(/\s+/).filter((token) => token !== "");
  const shortRatio = tokens.length === 0 ? 0 : tokens.filter((token) => token.length <= 8).length / tokens.length;
  if (!/[。！？!?.]/.test(head) && tokens.length >= 12 && shortRatio > 0.8) return true;
  const head150 = text.slice(0, 150);
  const spaces = (head150.match(/\s/g) ?? []).length;
  if (spaces >= 8 && !/[。！？!?.]/.test(head150)) return true;
  const sentences = (text.match(/[。！？!?.]/g) ?? []).length;
  if (sentences < 3) return true;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk < 80 && latin < 200;
}
async function fetchPageSummaryUncached(url, options, signal) {
  diagnostics.attempted += 1;
  try {
    let current = new URL(url);
    const path = current.pathname;
    if (SKIP_EXTENSION.test(path)) {
      diagnostics.skipped += 1;
      return void 0;
    }
    const host = current.host.toLowerCase();
    if (host === "search.brave.com" || host === "news.google.com") {
      diagnostics.skipped += 1;
      return void 0;
    }
    if (path === "/" || path === "") {
      diagnostics.skipped += 1;
      return void 0;
    }
    current = await validateFetchURL(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("enrich timeout")), options.timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== void 0) {
      if (signal.aborted) return void 0;
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      for (let hops = 0; ; hops += 1) {
        const response = await fetch(current, {
          method: "GET",
          redirect: "manual",
          headers: {
            accept: "text/html,application/xhtml+xml",
            "user-agent": "dsh-web-search-searxng/0.1 (+local enrichment)"
          },
          signal: controller.signal
        });
        const isRedirect = response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308;
        if (isRedirect) {
          diagnostics.redirects += 1;
          if (hops >= MAX_REDIRECTS) {
            await response.body?.cancel().catch(() => void 0);
            throw new Error(`exceeded the maximum of ${MAX_REDIRECTS} redirects`);
          }
          const location = response.headers.get("location");
          if (location === null) {
            await response.body?.cancel().catch(() => void 0);
            throw new Error(`redirect (HTTP ${response.status}) without a Location header`);
          }
          current = await validateFetchURL(new URL(location, current));
          await response.body?.cancel().catch(() => void 0);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => void 0);
          diagnostics.failed += 1;
          return void 0;
        }
        const finalPath = current.pathname;
        if (finalPath === "/" || finalPath === "") {
          await response.body?.cancel().catch(() => void 0);
          diagnostics.skipped += 1;
          return void 0;
        }
        const type = response.headers.get("content-type") ?? "";
        if (!type.includes("html") && type !== "") {
          await response.body?.cancel().catch(() => void 0);
          diagnostics.failed += 1;
          return void 0;
        }
        const bytes = await readResponseBytesLimited(response, MAX_RESPONSE_BYTES);
        const text = extractReadableText(new TextDecoder().decode(bytes), options.maxChars);
        if (text.length < 120 || looksLikeNavigation(text)) {
          diagnostics.failed += 1;
          return void 0;
        }
        diagnostics.succeeded += 1;
        return text;
      }
    } finally {
      clearTimeout(timer);
      if (signal !== void 0) signal.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    if (error instanceof EnrichBlockedError) diagnostics.blocked += 1;
    else if (error instanceof EnrichSizeError) diagnostics.oversized += 1;
    else diagnostics.failed += 1;
    return void 0;
  }
}
async function fetchPageSummary(url, options, signal) {
  const key = `${url}\0${options.maxChars}`;
  const cached = pageCache.get(key);
  if (cached !== void 0) {
    if (cached.expiresAt > Date.now()) {
      diagnostics.cacheHits += 1;
      return cached.summary;
    }
    pageCache.delete(key);
  }
  const pending = pageInflight.get(key);
  if (pending !== void 0) {
    diagnostics.singleflightHits += 1;
    return pending;
  }
  const task = fetchPageSummaryUncached(url, options, signal);
  pageInflight.set(key, task);
  try {
    const summary = await task;
    if (summary !== void 0) {
      if (pageCache.size >= PAGE_CACHE_MAX_ENTRIES) {
        const oldest = pageCache.keys().next().value;
        if (oldest !== void 0) pageCache.delete(oldest);
      }
      pageCache.set(key, { expiresAt: Date.now() + PAGE_CACHE_TTL_MS, summary });
      diagnostics.cacheWrites += 1;
    }
    return summary;
  } finally {
    pageInflight.delete(key);
  }
}
async function enrichSummaries(urls, options, signal) {
  const limit = Math.max(0, Math.min(options.top, 5, urls.length));
  if (limit === 0) return urls.map(() => void 0);
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(new Error("enrich budget exhausted")), options.budgetMs);
  const onAbort = () => budget.abort(signal?.reason);
  if (signal !== void 0) {
    if (signal.aborted) budget.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await Promise.all(
      urls.map((url, index) => index < limit ? fetchPageSummary(url, options, budget.signal) : Promise.resolve(void 0))
    );
  } finally {
    clearTimeout(timer);
    if (signal !== void 0) signal.removeEventListener("abort", onAbort);
  }
}

// src/rewrite.ts
var ENGLISH_FILLER = /* @__PURE__ */ new Set([
  "a",
  "an",
  "and",
  "are",
  "at",
  "be",
  "best",
  "by",
  "can",
  "could",
  "does",
  "for",
  "from",
  "guide",
  "how",
  "in",
  "is",
  "it",
  "learn",
  "of",
  "on",
  "or",
  "please",
  "should",
  "the",
  "to",
  "tutorial",
  "way",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "avoid"
]);
var CHINESE_FILLER = [
  "\u4E3A\u4EC0\u4E48",
  "\u4E3A\u4F55",
  "\u600E\u4E48",
  "\u5982\u4F55",
  "\u600E\u6837",
  "\u4EC0\u4E48",
  "\u54EA\u4E9B",
  "\u662F\u5426",
  "\u80FD\u4E0D\u80FD",
  "\u53EF\u4E0D\u53EF\u4EE5",
  "\u8BE5\u4E0D\u8BE5",
  "\u6709\u6CA1\u6709",
  "\u662F\u4E0D\u662F",
  "\u591A\u5C11",
  "\u51E0\u4E2A",
  "\u4E00\u4E0B",
  "\u5E2E\u6211",
  "\u8BF7\u95EE",
  "\u8BF7"
];
var OPERATOR_PATTERN = /\b(?:site|filetype|inurl|intitle|intext)\s*:\s*\S+/gi;
var CHINESE_FILLER_PATTERN = new RegExp(CHINESE_FILLER.join("|"), "g");
var SINGLE_CHINESE_FILLER_PATTERN = /(^|\s)(?:的|了|和|与|在|是|有|我|你|他|它|这|那|都|也)(?=\s|$)/g;
var COMPACT_GENERIC = /* @__PURE__ */ new Set([
  "benchmark",
  "benchmarks",
  "long",
  "context",
  "synthetic",
  "task",
  "tasks",
  "paper",
  "papers",
  "\u8BBA\u6587",
  "github",
  "repo",
  "repository",
  "\u4ED3\u5E93",
  "\u6E90\u7801",
  "code",
  "codes",
  "codebase",
  "program",
  "programming",
  "software",
  "tool",
  "tools",
  "example",
  "examples",
  "using",
  "use"
]);
var ENTITY_GENERIC = /* @__PURE__ */ new Set([
  "github",
  "python",
  "net",
  "llm",
  "api",
  "html",
  "json",
  "http",
  "https",
  "dns",
  "cpu",
  "gpu",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "what",
  "why",
  "how",
  "when",
  "where",
  "which"
]);
var ENTITY_PHRASE_GENERIC = /* @__PURE__ */ new Set([
  "learning",
  "program",
  "code",
  "representations",
  "binary",
  "diffing",
  "memory",
  "long",
  "term",
  "open",
  "source",
  "release",
  "notes",
  "security",
  "content",
  "benchmark",
  "paper",
  "using",
  "with",
  "from",
  "about"
]);
function uniquePush(out, seen, value) {
  if (value === "" || seen.has(value)) return;
  seen.add(value);
  out.push(value);
}
function semanticTerms(query) {
  const lower = query.toLowerCase().replace(OPERATOR_PATTERN, " ");
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const word of lower.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
    if (ENGLISH_FILLER.has(word)) continue;
    uniquePush(out, seen, word);
  }
  for (const rawRun of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    const run = rawRun.replace(CHINESE_FILLER_PATTERN, "").trim();
    if (run === "") continue;
    uniquePush(out, seen, run);
  }
  return out;
}
function entityTerms(query) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const pattern = /\b(?:[A-Z]{2,}[A-Za-z0-9._+-]*|[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+)\b/g;
  for (const match of query.replace(OPERATOR_PATTERN, " ").matchAll(pattern)) {
    const term = match[0];
    if (term.length < 2 || ENTITY_GENERIC.has(term.toLowerCase()) || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}
function entityPhrases(query) {
  const pattern = /\b([A-Z][A-Za-z0-9._+-]*)\s+([A-Z][A-Za-z0-9._+-]*)\b/g;
  for (const match of query.replace(OPERATOR_PATTERN, " ").matchAll(pattern)) {
    const first = match[1] ?? "";
    const second = match[2] ?? "";
    if (ENTITY_GENERIC.has(first.toLowerCase()) || ENTITY_GENERIC.has(second.toLowerCase())) continue;
    if (ENTITY_PHRASE_GENERIC.has(first.toLowerCase()) || ENTITY_PHRASE_GENERIC.has(second.toLowerCase())) continue;
    return [`${first} ${second}`];
  }
  return [];
}
function compactQueryVariants(query, order = "default") {
  const terms = semanticTerms(query).filter((term) => !COMPACT_GENERIC.has(term));
  if (terms.length === 0) return [];
  const isIdentifier = (term) => /[a-z]/i.test(term) && /[0-9]/.test(term) || /^[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:[-+][a-z0-9.-]+)?$/i.test(term);
  const identifiers = terms.filter(isIdentifier);
  const ordered = [...identifiers, ...terms.filter((term) => !isIdentifier(term))];
  const variants = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (items) => {
    const value = items.join(" ").trim();
    if (value === "" || seen.has(value)) return;
    seen.add(value);
    variants.push(value);
  };
  if (order === "paper") {
    add(ordered.slice(0, 2));
    add(ordered.slice(0, 1));
    add(ordered.slice(0, 4));
  } else {
    add(ordered.slice(0, 4));
    add(ordered.slice(0, 2));
    add(ordered.slice(0, 1));
  }
  for (const term of terms.filter((term2) => term2.length >= 6).slice(0, 3)) add([term]);
  return variants;
}
function mustHitTerms(query, terms = semanticTerms(query)) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const firstEntity = terms.find((term) => !/^[0-9]+$/.test(term)) ?? terms[0];
  if (firstEntity !== void 0) uniquePush(out, seen, firstEntity);
  for (const term of terms) {
    const hasLetter = /[a-z]/i.test(term);
    const hasDigit = /[0-9]/.test(term);
    const dottedVersion = /^[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:[-+][a-z0-9.-]+)?$/i.test(term);
    if (hasLetter && hasDigit || dottedVersion) uniquePush(out, seen, term);
  }
  return out;
}
function rewriteQuery(query) {
  const trimmed = query.trim();
  if (trimmed === "") return void 0;
  const operators = [];
  const withoutOperators = trimmed.replace(OPERATOR_PATTERN, (match) => {
    operators.push(match);
    return " ";
  });
  let rewritten = withoutOperators.replace(/\b[a-z0-9][a-z0-9._+-]*\b/gi, (word) => ENGLISH_FILLER.has(word.toLowerCase()) ? " " : word).replace(CHINESE_FILLER_PATTERN, " ").replace(SINGLE_CHINESE_FILLER_PATTERN, " ").replace(/\s+/g, " ").trim();
  if (rewritten === "") return void 0;
  rewritten = [...operators, rewritten].join(" ").replace(/\s+/g, " ").trim();
  if (rewritten.toLowerCase() === trimmed.toLowerCase()) return void 0;
  if (semanticTerms(rewritten).length === 0) return void 0;
  return rewritten;
}

// src/provider.ts
var ENGINE_WEIGHT = {
  bing: 1,
  bingrss: 1,
  baidu: 1,
  "360search": 0.9,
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
  wikidata: 1.1
};
var DEFAULT_ENGINE_WEIGHT = 0.8;
var MAX_RETRY_BUDGET_MS = 3e4;
var DEFAULT_MAX_TOTAL_CHARS = 12e3;
var SEARCH_TOTAL_TIMEOUT_MS = 3e4;
var BRAVE_REDIRECT_BASE = "https://search.brave.com";
var DEFAULT_ENGINES = ["bingrss", "brave", "braveproxy", "googlenews", "githubhtml", "githubproxy", "npmsearch", "crossref", "arxiv"];
var NEWS_QUERY = /(?:新闻|快讯|报道|发布|上线|攻击|事件|公告|最新|今日|今天|开源模型|正式版|news|latest|today|breaking|announce|release|attack|incident|blog|what happened|rollback|FLASH(?:-\d{4}-\d+)?)/i;
var PAPER_QUERY = /\b(?:arxiv|paper|papers|preprint|doi)\b|论文/i;
var PAPER_CODE_QUERY = /\b(?:binary|code|program|diffing|representation|firmware)\b/i;
var DOCUMENTATION_QUERY = /\b(?:api|sdk)\b.*\b(?:documentation|docs|reference|official)\b|\b(?:documentation|docs|reference)\b/i;
var PACKAGE_QUERY = /\b(?:npm|package)\b|包/i;
var TECH_GITHUB_QUERY = /(?:prompt\s+cache|prefix\s+cache|cache\s+invalidation|DNS|node\s+fetch|fetch\s+DNS)/i;
var PAPER_EXCLUDE = /\b(?:blog|what happened|rollback|release notes|docs?|documentation|support|tutorial|how to|vs|versus|review|comparison|compare|price|buy|deal|best|power bank|charger|charging|cable|battery|specs?|specifications?|launch|update|fix|error|issue|bug)\b/i;
var CODE_BRAND_EXCLUDE = /\b(?:macOS|iOS|iPadOS|watchOS|tvOS|JavaScript|TypeScript|OpenWrt|DeepSeek|ChatGPT|OpenAI|Python|SearXNG)\b|\.NET\b/i;
var QUESTION_QUERY = /^(?:why|how|what|which|when|where|who|should|can|could|does|is|are)\b/i;
var CODE_FORMAT_QUERY = /\b(?:cpio|odc|elf|pe|macho|zip|tar|gzip|png|jpeg|pdf|docx|xlsx|dnfile)\b|\b(?:binary|file|archive|header)\s+format\b/i;
function isExplicitGitHubQuery(query) {
  return /\b(?:github|repo|repository)\b|仓库|源码|source code|源代码/i.test(query);
}
function isGitHubCandidate(query) {
  if (DOCUMENTATION_QUERY.test(query) && !/\bsite:/i.test(query)) return false;
  if (/\b(?:github|repo|repository)\b|仓库|源码|source code|源代码/i.test(query)) return true;
  if (/\bCVE-\d{4}-\d{4,}\b/i.test(query)) return true;
  if (/\b[a-z0-9]+_[a-z0-9_]+\b/i.test(query)) return true;
  if (/\b[A-Z]{2,}[a-z]+[A-Z][a-z0-9]*\b/.test(query)) return true;
  if (/\b[a-z][a-z0-9]*-(?:dom|api|sdk|cli|lib|js|ts|py|rs|go)\b/i.test(query)) return true;
  if (/\b[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}\b/.test(query)) return true;
  if (/\b[\w-]+\.(?:py|js|ts|tsx|jsx|go|rs|c|h|cpp|hpp|java|rb|php|cs|swift|kt|scala|sh|bash|zsh|sql|json|ya?ml|toml|xml|html|css|md|txt|bin|exe|dll|so|dylib|o|a|gz|zip|tar|pdf|docx?|xlsx?|pptx?)\b/i.test(query)) return true;
  if (CODE_FORMAT_QUERY.test(query)) return true;
  if (!PAPER_QUERY.test(query) && !CODE_BRAND_EXCLUDE.test(query)) {
    const camel = query.match(/\b[A-Z]?[a-z]+(?:[A-Z][a-z0-9]*)+\b/g) ?? [];
    const codeContext = /\b(?:repo|repository|source|code|library|lib|sdk|api|plugin|package|framework|programming|implementation)\b/i.test(query);
    if (camel.some((word) => {
      const uppercase = word.match(/[A-Z]/g)?.length ?? 0;
      return word.length >= 6 && uppercase >= 4 && !/(?:Bench|Benchmark|Eval|Dataset|Net|Former|LM|GPT)$/.test(word);
    })) return true;
    if (codeContext && camel.some((word) => word.length >= 6)) return true;
  }
  return false;
}
function isTechnicalGitHubCandidate(query) {
  return TECH_GITHUB_QUERY.test(query);
}
function isPackageQuery(query) {
  return PACKAGE_QUERY.test(query) || /\b[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}\b/.test(query);
}
function isStrongCodePaperQuery(query) {
  const latinWords = query.match(/[A-Za-z][A-Za-z0-9._+-]*/g) ?? [];
  return latinWords.length >= 7 && PAPER_CODE_QUERY.test(query);
}
function isPaperQuery(query) {
  if (DOCUMENTATION_QUERY.test(query)) return false;
  if (PAPER_QUERY.test(query)) return true;
  if (isStrongCodePaperQuery(query)) return true;
  if (/\b(?:github|repo|repository)\b|仓库|源码|source code|源代码/i.test(query)) return false;
  if (/\b(?:benchmark|[a-z0-9_]*bench)\b/i.test(query)) return true;
  if (QUESTION_QUERY.test(query) || NEWS_QUERY.test(query) || isGitHubCandidate(query) || PAPER_EXCLUDE.test(query)) return false;
  const latinWords = query.match(/[A-Za-z][A-Za-z0-9._+-]*/g) ?? [];
  return latinWords.length >= 7;
}
var BRAVE_MIN_INTERVAL_MS = 1400;
var GITHUB_MIN_INTERVAL_MS = 800;
var QUERY_CACHE_TTL_MS = 5 * 6e4;
var QUERY_CACHE_MAX_ENTRIES = 200;
var ENGINE_COOLDOWN_MS = 3e4;
var queryCache = /* @__PURE__ */ new Map();
var engineHealth = /* @__PURE__ */ new Map();
var braveQueue = Promise.resolve();
var lastBraveRequestAt = 0;
var githubQueue = Promise.resolve();
var lastGitHubRequestAt = 0;
var MAX_CONCURRENT_SEARCHES = 3;
var activeSearches = 0;
var searchWaiters = [];
async function acquireSearchSlot(signal) {
  if (signal?.aborted === true) return void 0;
  if (activeSearches < MAX_CONCURRENT_SEARCHES) {
    activeSearches += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSearches -= 1;
      const next = searchWaiters.shift();
      if (next !== void 0) next();
    };
  }
  return await new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (signal === void 0) return;
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const index = searchWaiters.indexOf(waiter);
      if (index >= 0) searchWaiters.splice(index, 1);
      resolve(void 0);
    };
    const waiter = () => {
      if (settled) return;
      settled = true;
      cleanup();
      activeSearches += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeSearches -= 1;
        const next = searchWaiters.shift();
        if (next !== void 0) next();
      });
    };
    searchWaiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function isEngineCoolingDown(engine) {
  const health = engineHealth.get(engine);
  if (health === void 0) return false;
  if (health.until <= Date.now()) {
    engineHealth.delete(engine);
    return false;
  }
  return true;
}
function markEngineFailure(engine) {
  const previous = engineHealth.get(engine);
  const failures = (previous?.failures ?? 0) + 1;
  const cooldown = failures >= 2 ? ENGINE_COOLDOWN_MS : 5e3;
  engineHealth.set(engine, { failures, until: Date.now() + cooldown });
}
function markEngineSuccess(engine) {
  engineHealth.delete(engine);
}
async function withBraveSlot(run) {
  const previous = braveQueue;
  let release;
  braveQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const wait = Math.max(0, BRAVE_MIN_INTERVAL_MS - (Date.now() - lastBraveRequestAt));
    if (wait > 0) await delay(wait);
    lastBraveRequestAt = Date.now();
    return await run();
  } finally {
    release();
  }
}
async function withGitHubSlot(run) {
  const previous = githubQueue;
  let release;
  githubQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const wait = Math.max(0, GITHUB_MIN_INTERVAL_MS - (Date.now() - lastGitHubRequestAt));
    if (wait > 0) await delay(wait);
    lastGitHubRequestAt = Date.now();
    return await run();
  } finally {
    release();
  }
}
function readQueryCache(key) {
  const hit = queryCache.get(key);
  if (hit === void 0) return void 0;
  if (hit.expiresAt <= Date.now()) {
    queryCache.delete(key);
    return void 0;
  }
  return hit.body;
}
function writeQueryCache(key, body) {
  if (queryCache.size >= QUERY_CACHE_MAX_ENTRIES) {
    const oldest = queryCache.keys().next().value;
    if (oldest !== void 0) queryCache.delete(oldest);
  }
  queryCache.set(key, { expiresAt: Date.now() + QUERY_CACHE_TTL_MS, body });
}
function parseHTTPURL(raw) {
  try {
    const url = raw.startsWith("/") ? new URL(raw, BRAVE_REDIRECT_BASE) : new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
    return url;
  } catch {
    return void 0;
  }
}
function enginesForQuery(query, configured) {
  const available = configured === void 0 || configured.length === 0 ? DEFAULT_ENGINES : configured;
  if (isPackageQuery(query) && available.includes("npmsearch")) return ["npmsearch"];
  if (isTechnicalGitHubCandidate(query)) {
    const routed2 = ["githubhtml", "githubproxy"].filter((engine) => available.includes(engine));
    if (routed2.length > 0) return routed2;
  }
  if (/\bsite:github\.com(?:\s|$)/i.test(query)) {
    const routed2 = ["githubhtml", "githubproxy", "brave", "braveproxy"].filter((engine) => available.includes(engine));
    if (routed2.length > 0) return routed2;
  }
  if (/\bsite:[a-z0-9.-]+/i.test(query)) {
    const routed2 = ["bingrss", "brave", "yahoo", "mojeek", "braveproxy"].filter((engine) => available.includes(engine));
    if (routed2.length > 0) return routed2;
  }
  if (NEWS_QUERY.test(query)) {
    const routed2 = ["googlenews", "brave", "braveproxy"].filter((engine) => available.includes(engine));
    if (routed2.length > 0) return routed2;
  }
  if (isPaperQuery(query) && available.includes("arxiv")) return ["arxiv"];
  const hasCJK = /[\u4e00-\u9fff]/.test(query);
  const hasLatin = /[A-Za-z]/.test(query);
  if (hasCJK && !hasLatin && available.includes("bingrss")) return ["bingrss"];
  const routed = ["bingrss", "brave", "yahoo", "mojeek", "braveproxy"].filter((engine) => available.includes(engine));
  return routed.length > 0 ? routed : available;
}
var TRACKING_PARAM = /^(utm_|ref$|ref_src$|referrer$|spm$|from$|share_|fbclid$|gclid$|msclkid$|_hsenc$|_hsmi$|mc_cid$|mc_eid$|igshid$|si$)/i;
function cleanText(value, limit) {
  if (typeof value !== "string") return void 0;
  const text = value.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/\s+/g, " ").trim();
  if (text === "") return void 0;
  return text.length > limit ? `${text.slice(0, limit - 1)}\u2026` : text;
}
function canonicalKey(raw) {
  const url = parseHTTPURL(raw);
  if (url === void 0) return void 0;
  const kept = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (!TRACKING_PARAM.test(key)) kept.push([key, value]);
  }
  const search = new URLSearchParams(kept).toString();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return `${url.host.toLowerCase()}${path}${search === "" ? "" : `?${search}`}`;
}
function cleanURL(raw) {
  const url = parseHTTPURL(raw);
  if (url === void 0) return void 0;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
}
function engineSignal(raw) {
  const list = [];
  const push = (value) => {
    if (typeof value === "string" && value !== "" && !list.includes(value)) list.push(value);
  };
  push(raw.engine);
  if (Array.isArray(raw.engines)) for (const item of raw.engines) push(item);
  let weight = 0;
  for (const engine of list) weight += ENGINE_WEIGHT[engine] ?? DEFAULT_ENGINE_WEIGHT;
  return { engines: list, weight };
}
var STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "a",
  "an",
  "of",
  "for",
  "in",
  "on",
  "to",
  "and",
  "or",
  "is",
  "are",
  "be",
  "with",
  "how",
  "what",
  "why",
  "when",
  "where",
  "which",
  "who",
  "vs",
  "via",
  "from",
  "by",
  "at",
  "\u7684",
  "\u4E86",
  "\u548C",
  "\u4E0E",
  "\u5728",
  "\u662F",
  "\u6709",
  "\u6211",
  "\u4F60",
  "\u4ED6",
  "\u5B83",
  "\u8FD9",
  "\u90A3",
  "\u90FD",
  "\u4E5F"
]);
function tokenize(query) {
  const tokens = /* @__PURE__ */ new Set();
  const lower = query.toLowerCase().replace(/\b(?:site|filetype|inurl|intitle|intext)\s*:\s*\S+/gi, " ").replace(/\bsite\b/gi, " ");
  for (const word of lower.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
    if (word.length < 2 && !/[0-9]/.test(word)) continue;
    if (!STOPWORDS.has(word)) tokens.add(word);
  }
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
    if (run.length <= 4) tokens.add(run);
  }
  return [...tokens].slice(0, 32);
}
var LATIN_TOKEN = /^[a-z0-9][a-z0-9._+-]*$/;
function hasToken(haystack, token) {
  if (!LATIN_TOKEN.test(token)) return haystack.includes(token);
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
}
function urlPathForRelevance(url) {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return "";
  }
}
function compactSeparators(value) {
  return value.toLowerCase().replace(/[-_.\s]+/g, "");
}
function matchesEntityTerm(value, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "gi");
  const mixedCase = /[a-z]/.test(term) && /[A-Z]/.test(term);
  for (const match of value.matchAll(regex)) {
    const index = match.index ?? 0;
    const matched = match[0];
    const prefix = matched[0] ?? "";
    if (mixedCase && (prefix === "-" || prefix === "_") && /^[a-z]/.test(matched.slice(prefix.length))) continue;
    return true;
  }
  return false;
}
function matchesEntityPhrase(value, phrase) {
  return value.toLowerCase().includes(phrase.toLowerCase()) || compactSeparators(value).includes(compactSeparators(phrase));
}
function relevanceScore(tokens, title, text) {
  if (tokens.length === 0) return 1;
  const t = title.toLowerCase();
  const x = text.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (hasToken(t, token)) score += 2;
    else if (hasToken(x, token)) score += 1;
  }
  return score;
}
function siteFilters(query) {
  const out = [];
  for (const match of query.matchAll(/\bsite:([a-z0-9.-]+)/gi)) {
    const host = (match[1] ?? "").toLowerCase().replace(/^\.+|\.+$/g, "");
    if (host !== "" && !out.includes(host)) out.push(host);
  }
  return out;
}
function sitePathTerms(query) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const generic = /* @__PURE__ */ new Set(["issues", "pull", "blob", "tree", "raw", "releases", "topics", "search", "wiki", "commit", "commits"]);
  for (const match of query.matchAll(/\bsite:[a-z0-9.-]+(\/[^\s]*)?/gi)) {
    const path = match[1] ?? "";
    for (const raw of path.split("/")) {
      let term = raw;
      try {
        term = decodeURIComponent(raw);
      } catch {
      }
      term = term.replace(/[?#].*$/, "").trim();
      if (term.length < 2 || /^\d+$/.test(term) || generic.has(term.toLowerCase()) || seen.has(term.toLowerCase())) continue;
      seen.add(term.toLowerCase());
      out.push(term);
    }
  }
  return out;
}
function siteQueryVariants(query) {
  const site = query.match(/\bsite:[a-z0-9.-]+(?:\/[^\s]*)?/i)?.[0];
  if (site === void 0) return [query];
  const rest = query.replace(/\bsite:[a-z0-9.-]+(?:\/[^\s]*)?/i, " ").replace(/\s+/g, " ").trim();
  if (rest === "") return [query];
  const variants = compactQueryVariants(rest, "default").slice(0, 2);
  return variants.length > 0 ? variants.map((variant) => `${site} ${variant}`) : [query];
}
function matchesSite(url, sites) {
  if (sites.length === 0) return true;
  try {
    const host = new URL(url).host.toLowerCase();
    return sites.some((site) => host === site || host.endsWith(`.${site}`));
  } catch {
    return false;
  }
}
var AUTHORITY_HOST = /* @__PURE__ */ new Set([
  "github.com",
  "raw.githubusercontent.com",
  "gist.github.com",
  "stackoverflow.com",
  "superuser.com",
  "serverfault.com",
  "wikipedia.org",
  "arxiv.org",
  "acm.org",
  "ieee.org",
  "developer.mozilla.org",
  "docs.python.org",
  "nodejs.org",
  "golang.org",
  "rust-lang.org",
  "kernel.org",
  "nytimes.com",
  "reuters.com",
  "bbc.com",
  "apnews.com"
]);
var BRAND_HOST = {
  deepseek: ["deepseek.com", "deepseek.ai"],
  tencent: ["tencent.com", "qq.com"],
  huawei: ["huawei.com", "hicloud.com"],
  alibaba: ["alibaba.com", "aliyun.com", "taobao.com"],
  google: ["google.com", "developers.google.com"],
  microsoft: ["microsoft.com", "learn.microsoft.com"],
  apple: ["apple.com", "developer.apple.com"],
  mozilla: ["mozilla.org"],
  python: ["python.org"],
  nodejs: ["nodejs.org"],
  searxng: ["searxng.org", "github.com", "docs.searxng.org"]
};
function domainTrust(url, query) {
  let shallow = false;
  try {
    const path = new URL(url).pathname.replace(/\/+$/, "");
    shallow = path === "" || path.split("/").filter(Boolean).length <= 1;
  } catch {
    shallow = false;
  }
  const depthPenalty = shallow ? -0.7 : 0;
  let host;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return 0;
  }
  const bare = host.replace(/^www\./, "");
  const q = query.toLowerCase();
  for (const [brand, hosts] of Object.entries(BRAND_HOST)) {
    if (!q.includes(brand)) continue;
    if (hosts.some((official) => bare === official || bare.endsWith(`.${official}`))) return 0.9;
  }
  for (const authority of AUTHORITY_HOST) {
    if (bare === authority || bare.endsWith(`.${authority}`)) return 0.6;
  }
  if (/\.(gov|edu|ac\.[a-z]{2})$/.test(bare)) return 0.6 + depthPenalty;
  for (const brand of Object.keys(BRAND_HOST)) {
    if (!q.includes(brand)) continue;
    if (bare.includes(brand) && !bare.includes("github")) return -1;
  }
  const latinTokens = (q.match(/[a-z][a-z0-9]{3,}/g) ?? []).filter((token) => !["http", "https", "www"].includes(token));
  const hits = new Set(latinTokens.filter((token) => bare.includes(token))).size;
  if (hits >= 2) return -1;
  return 0;
}
function isRelevantResult(query, url, title, text) {
  const terms = semanticTerms(query);
  if (terms.length === 0) return false;
  const t = title.toLowerCase();
  const x = text.toLowerCase();
  const path = urlPathForRelevance(url).toLowerCase();
  let isGitHub = false;
  try {
    const host = new URL(url).host.toLowerCase();
    isGitHub = host === "github.com" || host.endsWith(".github.com");
  } catch {
  }
  const compactTitle = compactSeparators(t);
  const compactPath = compactSeparators(path);
  const mustHit = mustHitTerms(query, terms);
  const titleMatch = (term) => {
    if (hasToken(t, term)) return true;
    const needle = compactSeparators(term);
    return needle.length >= 3 && compactTitle.includes(needle);
  };
  const githubMatch = (term) => {
    if (titleMatch(term) || hasToken(path, term)) return true;
    const needle = compactSeparators(term);
    return needle.length >= 3 && compactPath.includes(needle);
  };
  if (isGitHub && !mustHit.some(githubMatch)) return false;
  if (!isGitHub && isExplicitGitHubQuery(query) && !mustHit.some(titleMatch)) return false;
  const entityValues = isGitHub ? [title, path] : [title, text, path];
  const entities = entityTerms(query);
  const requiredEntities = entities.slice(0, 1);
  if (!/[a-z]/.test(query)) requiredEntities.push(...entities.slice(1));
  for (const entity of requiredEntities) {
    if (!entityValues.some((value) => matchesEntityTerm(value, entity))) return false;
  }
  for (const phrase of entityPhrases(query)) {
    if (!entityValues.some((value) => matchesEntityPhrase(value, phrase))) return false;
  }
  const relevanceText = isGitHub ? `${x} ${path}` : x;
  const hits = terms.filter((term) => hasToken(t, term) || hasToken(relevanceText, term) || isGitHub && githubMatch(term)).length;
  if (hits === 0) return false;
  if (mustHit.some((term) => !hasToken(t, term) && !hasToken(relevanceText, term) && !(isGitHub && githubMatch(term)))) return false;
  const minHits = terms.length >= 3 ? 2 : 1;
  if (hits >= minHits) return true;
  return domainTrust(url, query) >= 0.9 && hits >= 1;
}
function mergeCandidate(map, raw, fallbackRank) {
  const rawURL = typeof raw.url === "string" ? raw.url : void 0;
  if (rawURL === void 0) return;
  const key = canonicalKey(rawURL);
  if (key === void 0) return;
  const url = cleanURL(rawURL);
  if (url === void 0) return;
  const title = cleanText(raw.title, 200);
  const content = cleanText(raw.content, 1200);
  const { engines, weight } = engineSignal(raw);
  const score = typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0;
  const fusionRank = typeof raw.__fusionRank === "number" && Number.isFinite(raw.__fusionRank) ? raw.__fusionRank : fallbackRank;
  const existing = map.get(key);
  if (existing === void 0) {
    map.set(key, {
      url,
      ...title === void 0 ? {} : { title },
      ...content === void 0 ? {} : {
        snippet: content.length > 320 ? `${content.slice(0, 319)}\u2026` : content,
        summary: content
      },
      ...typeof raw.publishedDate === "string" && raw.publishedDate !== "" ? { publishedAt: raw.publishedDate } : {},
      engines: new Set(engines),
      weight,
      searxngScore: score,
      fusionRanks: fusionRank === void 0 ? [] : [fusionRank],
      relevance: 0,
      trust: 0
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
  if (fusionRank !== void 0) existing.fusionRanks.push(fusionRank);
  if (existing.title === void 0 && title !== void 0) existing.title = title;
  if (content !== void 0) {
    const current = existing.summary?.length ?? 0;
    if (content.length > current) {
      existing.summary = content;
      existing.snippet = content.length > 320 ? `${content.slice(0, 319)}\u2026` : content;
    }
  }
}
function rankScore(candidate) {
  const agreement = candidate.weight + 0.5 * (candidate.engines.size - 1);
  const richness = Math.min(1, (candidate.summary?.length ?? 0) / 300) * 0.1;
  const rrf = candidate.fusionRanks.reduce((sum, rank) => sum + 1 / (60 + rank), 0) * 60;
  return candidate.relevance * 1 + agreement * 0.6 + richness + rrf * 0.25 + Math.min(1, candidate.searxngScore) * 0.05 + // 域名可信度：抵消 SEO 仿冒站（它们标题天然含全部查询词，相关性拦不住）
  candidate.trust * 2.2;
}
function fold(kept, totalRanked, body) {
  const sources = kept.map((candidate) => ({
    url: candidate.url,
    ...candidate.title === void 0 ? {} : { title: candidate.title },
    // 有富化正文时不再重复返回前 320 字 snippet；没有正文时才保留搜索摘录。
    ...candidate.summary === void 0 && candidate.snippet !== void 0 ? { snippet: candidate.snippet } : {},
    ...candidate.summary === void 0 ? {} : { summary: candidate.summary },
    ...candidate.publishedAt === void 0 ? {} : { publishedAt: candidate.publishedAt }
  }));
  const answers = Array.isArray(body.answers) ? body.answers.map((item) => cleanText(item, 600)).filter((item) => item !== void 0).slice(0, 2) : [];
  return {
    ...answers.length === 0 ? {} : { content: answers.join("\n") },
    sources,
    truncated: totalRanked > kept.length
  };
}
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
          ...source.title === void 0 ? {} : { title: source.title },
          ...source.publishedAt === void 0 ? {} : { publishedAt: source.publishedAt }
        });
        used += fixed;
      }
      truncated = true;
      break;
    }
    const text = source.summary ?? source.snippet ?? "";
    if (text.length > remaining) {
      const clipped = `${text.slice(0, Math.max(0, remaining - 1))}\u2026`;
      sources.push(source.summary === void 0 ? { ...source, snippet: clipped } : { ...source, summary: clipped });
      used += fixed + clipped.length;
      truncated = true;
      break;
    }
    sources.push(source);
    used += fixed + text.length;
  }
  if (sources.length < result.sources.length) truncated = true;
  return { ...result, sources, truncated };
}
function titleSignature(title) {
  const cleaned = title.toLowerCase().replace(/[-_|—–·].*$/, "").replace(/[\s\p{P}\p{S}]+/gu, "");
  const grams = /* @__PURE__ */ new Set();
  for (let i = 0; i + 2 < cleaned.length; i += 1) grams.add(cleaned.slice(i, i + 3));
  return grams;
}
function isNearDuplicate(a, b) {
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  const union = a.size + b.size - shared;
  return union > 0 && shared / union >= 0.72;
}
function finish(ranked, maxResults, body) {
  const signatures = [];
  const deduped = [];
  for (const candidate of ranked) {
    const signature = titleSignature(candidate.title ?? "");
    if (signature.size > 0 && signatures.some((existing) => isNearDuplicate(existing, signature))) continue;
    signatures.push(signature);
    deduped.push(candidate);
  }
  const perHost = /* @__PURE__ */ new Map();
  const kept = [];
  const overflow = [];
  for (const candidate of deduped) {
    let host = "";
    try {
      host = new URL(candidate.url).host.toLowerCase();
    } catch {
      host = candidate.url;
    }
    const used = perHost.get(host) ?? 0;
    if (used >= 2) {
      overflow.push(candidate);
      continue;
    }
    perHost.set(host, used + 1);
    kept.push(candidate);
    if (kept.length >= maxResults) break;
  }
  if (kept.length < Math.min(3, maxResults)) {
    for (const candidate of overflow) {
      if (kept.length >= Math.max(3, Math.min(maxResults, 3))) break;
      kept.push(candidate);
    }
  }
  return fold(kept, deduped.length, body);
}
function normalize(body, maxResults, query = "", relaxed = false) {
  const raw = Array.isArray(body.results) ? body.results : [];
  const map = /* @__PURE__ */ new Map();
  for (const [index, item] of raw.entries()) mergeCandidate(map, item, index + 1);
  const tokens = tokenize(query);
  for (const candidate of map.values()) {
    candidate.trust = domainTrust(candidate.url, query);
    candidate.relevance = relevanceScore(
      tokens,
      candidate.title ?? "",
      `${candidate.title ?? ""} ${candidate.snippet ?? ""} ${candidate.summary ?? ""} ${urlPathForRelevance(candidate.url)}`
    );
  }
  const all = [...map.values()];
  const relevant = all.filter((candidate) => {
    if (!relaxed) {
      return isRelevantResult(
        query,
        candidate.url,
        candidate.title ?? "",
        `${candidate.title ?? ""} ${candidate.snippet ?? ""} ${candidate.summary ?? ""}`
      );
    }
    const titlePath = `${candidate.title ?? ""} ${urlPathForRelevance(candidate.url)}`.toLowerCase();
    if (relaxed === "loose") {
      const searchable = `${titlePath} ${candidate.snippet ?? ""} ${candidate.summary ?? ""}`.toLowerCase();
      return candidate.relevance > 0 && tokens.some((term) => hasToken(searchable, term));
    }
    return candidate.relevance > 0 && tokens.some((term) => hasToken(titlePath, term));
  });
  const sites = siteFilters(query);
  if (sites.length > 0) {
    if (semanticTerms(query).length === 0) {
      throw new Error(
        `web-search-searxng: no content on ${sites.join(", ")} \u2014 add a keyword (e.g. "${sites[0]} <your topic>")`
      );
    }
    const onSite = relevant.filter((candidate) => {
      const trustedBraveRedirect = candidate.url.startsWith(BRAVE_REDIRECT_BASE) && (candidate.engines.has("brave") || candidate.engines.has("braveproxy"));
      return trustedBraveRedirect || matchesSite(candidate.url, sites);
    });
    if (onSite.length === 0) {
      throw new NoRelevantResultsError(`web-search-searxng: no relevant results on ${sites.join(", ")} for "${query}"`);
    }
    const ranked2 = onSite.sort((a, b) => rankScore(b) - rankScore(a) || a.url.localeCompare(b.url));
    return finish(ranked2, maxResults, body);
  }
  if (relevant.length === 0) {
    throw new NoRelevantResultsError(`web-search-searxng: no relevant results for "${query}"`);
  }
  const ranked = relevant.sort((a, b) => rankScore(b) - rankScore(a) || a.url.localeCompare(b.url));
  return finish(ranked, maxResults, body);
}
function mergeBodies(bodies) {
  const results = [];
  const answers = /* @__PURE__ */ new Set();
  for (const body of bodies) {
    if (Array.isArray(body.results)) {
      for (const [index, item] of body.results.entries()) {
        results.push(item !== null && typeof item === "object" && !Array.isArray(item) ? { ...item, __fusionRank: index + 1 } : item);
      }
    }
    if (Array.isArray(body.answers)) {
      for (const answer of body.answers) {
        const text = cleanText(answer, 600);
        if (text !== void 0) answers.add(text);
      }
    }
  }
  return { results, answers: [...answers], suggestions: bodies[0]?.suggestions };
}
var RetryableEmptyError = class extends Error {
};
var NoRelevantResultsError = class extends Error {
};
var NonRetryableEngineError = class extends Error {
};
var SearxngSearchProvider = class {
  id = "searxng";
  title = "Local SearXNG";
  options;
  enrichOptions;
  distillOptions;
  retryBudgetMs;
  constructor(options) {
    this.options = options;
    this.retryBudgetMs = Math.min(MAX_RETRY_BUDGET_MS, Math.max(1, options.retryBudgetMs ?? MAX_RETRY_BUDGET_MS));
    this.enrichOptions = { ...DEFAULT_ENRICH, ...options.enrich };
    this.distillOptions = options.distill === void 0 ? void 0 : { ...DEFAULT_DISTILL, ...options.distill };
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
    if (this.enrichOptions.top <= 0 || result.sources.length === 0) return result;
    const summaries = await enrichSummaries(
      result.sources.map((source) => source.url),
      this.enrichOptions,
      signal
    );
    if (!summaries.some((summary) => summary !== void 0)) return result;
    const terms = semanticTerms(query);
    return {
      ...result,
      sources: result.sources.map((source, index) => {
        const summary = summaries[index];
        if (summary === void 0) return source;
        if (terms.length > 0 && relevanceScore(terms, "", summary) === 0) return source;
        return { ...source, summary };
      })
    };
  }
  /** 发一次 SearXNG 查询，返回原始 JSON。错误信息带上下文，不静默。 */
  async fetchRaw(query, maxResults, signal, enginesOverride) {
    const engines = enginesOverride ?? enginesForQuery(query, this.options.engines);
    const effectiveMaxResults = maxResults ?? this.options.maxResults;
    const cacheKey = `${this.options.baseURL}\0${query}\0${engines?.join(",") ?? ""}\0${effectiveMaxResults}\0${this.options.language}\0${this.options.safeSearch}`;
    const cached = readQueryCache(cacheKey);
    if (cached !== void 0) return cached;
    const run = async () => {
      const deadline = Date.now() + this.retryBudgetMs;
      const attempts = 5;
      let attemptsMade = 0;
      let lastError;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        attemptsMade += 1;
        try {
          const body = await this.fetchOnce(
            query,
            maxResults,
            signal,
            Math.min(this.options.timeoutMs, remaining),
            engines
          );
          if (Array.isArray(body.results) && body.results.length > 0 && (!Array.isArray(body.unresponsive_engines) || body.unresponsive_engines.length === 0)) {
            writeQueryCache(cacheKey, body);
          }
          return body;
        } catch (error) {
          lastError = error;
          if (error instanceof NonRetryableEngineError || signal?.aborted === true) break;
          const backoff = 400 * 2 ** (attempt - 1);
          if (attempt >= attempts || Date.now() + backoff >= deadline) break;
          await delay(backoff);
        }
      }
      const message = lastError instanceof Error ? lastError.message : String(lastError ?? "retry budget exhausted");
      const attemptsLabel = attemptsMade === 0 ? "before first attempt" : `after ${attemptsMade} attempt(s)`;
      throw new Error(
        `${message.replace("web-search-searxng:", `web-search-searxng: (${attemptsLabel})`)} \u2014 retry budget ${this.retryBudgetMs}ms exhausted`
      );
    };
    const needsGitHub = engines?.some((engine) => engine === "githubhtml" || engine === "githubproxy") === true;
    const needsBrave = engines?.some((engine) => engine === "brave" || engine === "braveproxy") === true;
    if (needsGitHub && needsBrave) return withGitHubSlot(() => withBraveSlot(run));
    if (needsGitHub) return withGitHubSlot(run);
    if (needsBrave) return withBraveSlot(run);
    return run();
  }
  /** 发一次请求（不做重试）。空结果抛可重试错误，交给 fetchRaw 的循环。 */
  async fetchOnce(query, _maxResults, signal, attemptTimeoutMs = this.options.timeoutMs, engines) {
    const url = new URL("/search", this.options.baseURL);
    url.searchParams.set("format", "json");
    url.searchParams.set("safesearch", String(this.options.safeSearch));
    url.searchParams.set("language", this.options.language);
    const requestedEngines = engines ?? enginesForQuery(query, this.options.engines);
    const availableEngines = requestedEngines?.filter((engine) => !isEngineCoolingDown(engine));
    if (availableEngines !== void 0 && availableEngines.length === 0 && requestedEngines !== void 0 && requestedEngines.length === 1) {
      throw new NonRetryableEngineError(`web-search-searxng: engine is cooling down: ${requestedEngines[0]}`);
    }
    const routedEngines = availableEngines !== void 0 && availableEngines.length > 0 ? availableEngines : requestedEngines;
    const engineQuery = routedEngines?.length === 1 && routedEngines[0] === "githubhtml" ? query.replace(/\bsite:github\.com\s*/i, " ").replace(/\s+/g, " ").trim() : query;
    url.searchParams.set("q", engineQuery);
    if (routedEngines !== void 0 && routedEngines.length > 0) {
      url.searchParams.set("engines", routedEngines.join(","));
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`timeout after ${attemptTimeoutMs}ms`)),
      attemptTimeoutMs
    );
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== void 0) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      let response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: { accept: "application/json", "user-agent": "dsh-web-search-searxng/0.1 (+local)" },
          signal: controller.signal
        });
      } catch (error) {
        const reason = controller.signal.aborted ? "timed out" : String(error);
        throw new RetryableEmptyError(
          `web-search-searxng: cannot reach SearXNG at ${this.options.baseURL} (${reason})`
        );
      }
      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) {
          for (const engine of routedEngines ?? []) markEngineFailure(engine);
        }
        const detail = await response.text().catch(() => "");
        const message = `web-search-searxng: SearXNG returned HTTP ${response.status}${detail === "" ? "" : ` \u2014 ${detail.slice(0, 300)}`}`;
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          throw new NonRetryableEngineError(message);
        }
        throw new Error(message);
      }
      let body;
      try {
        body = await response.json();
      } catch (error) {
        throw new Error(`web-search-searxng: SearXNG returned non-JSON body \u2014 ${String(error)}`);
      }
      if (!Array.isArray(body.results)) {
        throw new Error(`web-search-searxng: SearXNG returned invalid results shape for "${query}"`);
      }
      if (body.results.length === 0 && Array.isArray(body.unresponsive_engines) && body.unresponsive_engines.length > 0) {
        for (const entry of body.unresponsive_engines) {
          const name2 = Array.isArray(entry) ? entry[0] : entry;
          if (typeof name2 === "string") markEngineFailure(name2);
        }
        throw new NonRetryableEngineError(
          `web-search-searxng: engines unresponsive for "${query}": ${JSON.stringify(body.unresponsive_engines).slice(0, 300)}`
        );
      }
      for (const engine of routedEngines ?? []) markEngineSuccess(engine);
      return body;
    } finally {
      clearTimeout(timer);
      if (signal !== void 0) signal.removeEventListener("abort", onAbort);
    }
  }
  /** 精确 GitHub 仓库查询直接返回仓库页；API 不可用时保留诚实的最小结果。 */
  async directGitHubRepo(owner, repo, signal) {
    const url = `https://github.com/${owner}/${repo}`;
    let source = { url, title: `${owner}/${repo}`, snippet: `GitHub repository: ${owner}/${repo}` };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("github repo timeout")), 3500);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== void 0) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const headers = { accept: "application/vnd.github+json", "user-agent": "dsh-web-search-searxng/0.2 (+local)" };
      if (process.env.GITHUB_TOKEN !== void 0 && process.env.GITHUB_TOKEN !== "") headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers, signal: controller.signal });
      if (response.ok) {
        const data = await response.json();
        source = {
          url: typeof data.html_url === "string" ? data.html_url : url,
          title: typeof data.full_name === "string" ? data.full_name : `${owner}/${repo}`,
          snippet: typeof data.description === "string" && data.description !== "" ? data.description : `GitHub repository: ${owner}/${repo}`,
          ...typeof data.updated_at === "string" ? { publishedAt: data.updated_at } : {}
        };
      }
    } catch {
    } finally {
      clearTimeout(timeout);
      if (signal !== void 0) signal.removeEventListener("abort", onAbort);
    }
    return { sources: [source], truncated: false };
  }
  /** 执行一次搜索：确定性/模型改写 → 多路检索（带总 deadline）→ RRF 重排 → 正文富化。 */
  async search(request, signal) {
    const release = await acquireSearchSlot(signal);
    if (release === void 0) {
      return { content: "Search capacity is busy; retry shortly.", sources: [], truncated: false };
    }
    try {
      return await this.searchInner(request, signal, activeSearches >= 2);
    } finally {
      release();
    }
  }
  async searchInner(request, signal, congested) {
    const rawQuery = request.query.trim();
    if (rawQuery === "") throw new Error("web-search-searxng: empty query");
    const exactRepo = rawQuery.match(/^\s*site:github\.com\/([^/\s]+)\/([^/\s?#]+)\/?\s*$/i);
    if (exactRepo !== null) {
      return await this.directGitHubRepo(exactRepo[1] ?? "", exactRepo[2] ?? "", signal);
    }
    const pathTerms = sitePathTerms(rawQuery);
    const query = semanticTerms(rawQuery).length === 0 && pathTerms.length > 0 ? `${rawQuery} ${pathTerms.join(" ")}` : rawQuery;
    const sites = siteFilters(query);
    if (sites.length > 0 && semanticTerms(query).length === 0) {
      throw new Error(
        `web-search-searxng: no content on ${sites.join(", ")} \u2014 add a keyword (e.g. "${sites[0]} <your topic>")`
      );
    }
    const timeoutSignal = AbortSignal.timeout(SEARCH_TOTAL_TIMEOUT_MS);
    const searchSignal = signal === void 0 ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    const deterministic = rewriteQuery(query);
    const distilled = !congested && this.distillOptions ? await distillQueries(query, this.distillOptions, searchSignal).catch(() => []) : [];
    const maxQueries = congested ? 1 : Math.max(2, this.distillOptions?.maxQueries ?? 1);
    const queries = [];
    const seen = /* @__PURE__ */ new Set();
    for (const candidate of [query, deterministic, ...distilled]) {
      if (candidate === void 0 || candidate.trim() === "") continue;
      const key = candidate.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      queries.push(candidate.trim());
      if (queries.length >= maxQueries) break;
    }
    const requestedMaxResults = request.maxResults ?? this.options.maxResults;
    const maxResults = congested ? Math.min(requestedMaxResults, 5) : requestedMaxResults;
    const available = this.options.engines === void 0 || this.options.engines.length === 0 ? DEFAULT_ENGINES : this.options.engines;
    const yahooFallback = available.includes("yahoo") ? ["yahoo"] : [];
    const mojeekFallback = available.includes("mojeek") ? ["mojeek"] : [];
    const bingFallback = available.includes("bingrss") ? ["bingrss"] : [];
    const braveFallback = available.includes("brave") ? ["brave"] : [];
    const proxyFallback = available.includes("braveproxy") ? ["braveproxy"] : [];
    const runJobs = async (jobs) => {
      const outcomes = await Promise.all(
        jobs.map((job) => this.fetchRaw(job.query, request.maxResults, searchSignal, job.engines).then((body) => ({ body })).catch((error) => ({ error })))
      );
      return {
        bodies: outcomes.map((outcome) => outcome.body).filter((body) => body !== void 0),
        errors: outcomes.map((outcome) => outcome.error).filter((error) => error !== void 0)
      };
    };
    const enough = (bodies, threshold) => {
      if (bodies.length === 0) return false;
      try {
        return normalize(mergeBodies(bodies), maxResults, query).sources.length >= threshold;
      } catch {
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
        if (enough(bodies, threshold)) break;
      }
      return { bodies, errors };
    };
    const runLayeredFallback = async (primaryBodies, primaryErrors, threshold, fallbackQueries2 = queries) => {
      const bodies = [...primaryBodies];
      const errors = [...primaryErrors];
      for (const layer of [bingFallback, braveFallback, yahooFallback, mojeekFallback, proxyFallback]) {
        if (layer.length === 0) continue;
        const result = await runJobs(fallbackQueries2.map((q) => ({ query: q, engines: layer })));
        bodies.push(...result.bodies);
        errors.push(...result.errors);
        if (enough(bodies, threshold)) return { bodies, errors };
      }
      return { bodies, errors };
    };
    const finalize = async (bodies, errors, normalizeQuery = query) => {
      if (bodies.length === 0) {
        const detail = searchSignal.aborted ? `search deadline after ${SEARCH_TOTAL_TIMEOUT_MS}ms` : errors[0] instanceof Error ? errors[0].message : String(errors[0] ?? "unknown error");
        throw new Error(`web-search-searxng: all queries failed within retry budget \u2014 ${detail}`);
      }
      let result;
      try {
        result = normalize(mergeBodies(bodies), maxResults, normalizeQuery);
      } catch (error) {
        if (error instanceof NoRelevantResultsError) {
          try {
            result = normalize(mergeBodies(bodies), maxResults, normalizeQuery, true);
          } catch {
          }
          if (result === void 0) {
            try {
              result = normalize(mergeBodies(bodies), maxResults, normalizeQuery, "loose");
            } catch {
            }
          }
          if (result === void 0) {
            return { content: `No relevant results found for "${query}".`, sources: [], truncated: false };
          }
        } else {
          throw error;
        }
      }
      if (result === void 0) return { content: `No relevant results found for "${query}".`, sources: [], truncated: false };
      const enriched = congested ? result : await this.enrich(result, query, searchSignal);
      if (enriched.sources.length === 0) {
        return { content: `No relevant results found for "${query}".`, sources: [], truncated: false };
      }
      return applyResultBudget(enriched, this.options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);
    };
    const compactVariants = (order = "default") => {
      const out = [];
      const seen2 = /* @__PURE__ */ new Set();
      for (const q of queries) {
        for (const variant of compactQueryVariants(q, order)) {
          if (seen2.has(variant)) continue;
          seen2.add(variant);
          out.push(variant);
        }
      }
      return congested ? out.slice(0, 1) : out;
    };
    const runGitHubPrimary = async (threshold = 2, maxVariants = Number.POSITIVE_INFINITY) => {
      const variants = compactVariants().slice(0, maxVariants);
      const primaryQueries = variants.length > 0 ? variants : queries;
      let primary = { bodies: [], errors: [] };
      if (available.includes("githubhtml")) {
        primary = await runJobsSequential(primaryQueries.map((q) => ({ query: q, engines: ["githubhtml"] })), threshold);
        if (enough(primary.bodies, threshold)) return primary;
      }
      if (available.includes("githubproxy")) {
        const proxy = await runJobsSequential(primaryQueries.map((q) => ({ query: q, engines: ["githubproxy"] })), threshold);
        primary = { bodies: [...primary.bodies, ...proxy.bodies], errors: [...primary.errors, ...proxy.errors] };
      }
      return primary;
    };
    let packagePrimary;
    if (isPackageQuery(query) && available.includes("npmsearch")) {
      packagePrimary = await runJobsSequential(queries.map((q) => ({ query: q, engines: ["npmsearch"] })), 1);
      if (enough(packagePrimary.bodies, 1)) return finalize(packagePrimary.bodies, packagePrimary.errors);
    }
    if (!isStrongCodePaperQuery(query) && (isGitHubCandidate(query) || isTechnicalGitHubCandidate(query)) && (available.includes("githubhtml") || available.includes("githubproxy"))) {
      const explicitGitHub = isExplicitGitHubQuery(query);
      const technical = isTechnicalGitHubCandidate(query);
      const threshold = explicitGitHub || technical ? 1 : 2;
      const primary = await runGitHubPrimary(threshold, technical ? 1 : Number.POSITIVE_INFINITY);
      const combined = {
        bodies: [...packagePrimary?.bodies ?? [], ...primary.bodies],
        errors: [...packagePrimary?.errors ?? [], ...primary.errors]
      };
      if (enough(combined.bodies, threshold)) return finalize(combined.bodies, combined.errors);
      const fallbackQueries2 = explicitGitHub ? queries.map((q) => siteFilters(q).length > 0 ? q : `${q} site:github.com`) : queries;
      const fallback2 = await runLayeredFallback(combined.bodies, combined.errors, threshold, fallbackQueries2);
      if (explicitGitHub) {
        const siteQuery = siteFilters(query).length > 0 ? query : `${query} site:github.com`;
        try {
          return await finalize(fallback2.bodies, fallback2.errors, siteQuery);
        } catch (error) {
          if (fallback2.bodies.length === 0 || /no relevant/i.test(String(error))) {
            throw new NoRelevantResultsError(`web-search-searxng: no relevant results on github.com for "${query}"`);
          }
          throw error;
        }
      }
      return finalize(fallback2.bodies, fallback2.errors);
    }
    let paperGitHub;
    if (isPaperQuery(query) && PAPER_CODE_QUERY.test(query) && (available.includes("githubhtml") || available.includes("githubproxy"))) {
      paperGitHub = await runGitHubPrimary(1);
      const direct = [...packagePrimary?.bodies ?? [], ...paperGitHub.bodies];
      if (enough(direct, 1)) return finalize(direct, [...packagePrimary?.errors ?? [], ...paperGitHub.errors]);
    }
    if (isPaperQuery(query)) {
      let primary = { bodies: [], errors: [] };
      if (available.includes("arxiv")) {
        const variants = compactVariants("paper").slice(0, 2);
        const primaryJobs = (variants.length > 0 ? variants : queries).map((q) => ({ query: q, engines: ["arxiv"] }));
        primary = await runJobsSequential(primaryJobs, 1);
        const arxivDirect = [...packagePrimary?.bodies ?? [], ...primary.bodies];
        if (enough(arxivDirect, 1)) return finalize(arxivDirect, [...packagePrimary?.errors ?? [], ...primary.errors]);
      }
      const githubThreshold = paperGitHub === void 0 ? 2 : 1;
      const githubPrimary = paperGitHub ?? await runGitHubPrimary(githubThreshold);
      const direct = [...packagePrimary?.bodies ?? [], ...githubPrimary.bodies];
      if (enough(direct, githubThreshold)) return finalize(direct, [...packagePrimary?.errors ?? [], ...githubPrimary.errors]);
      let crossrefPrimary = { bodies: [], errors: [] };
      if (available.includes("crossref")) {
        const variants = compactVariants("paper").slice(0, 2);
        const crossrefJobs = (variants.length > 0 ? variants : queries).map((q) => ({ query: q, engines: ["crossref"] }));
        crossrefPrimary = await runJobsSequential(crossrefJobs, 1);
        const crossrefDirect = [...packagePrimary?.bodies ?? [], ...crossrefPrimary.bodies];
        if (enough(crossrefDirect, 1)) return finalize(crossrefDirect, [...packagePrimary?.errors ?? [], ...crossrefPrimary.errors]);
      }
      const fallback2 = await runLayeredFallback(
        [...packagePrimary?.bodies ?? [], ...primary.bodies, ...githubPrimary.bodies, ...crossrefPrimary.bodies],
        [...packagePrimary?.errors ?? [], ...primary.errors, ...githubPrimary.errors, ...crossrefPrimary.errors],
        1
      );
      return finalize(fallback2.bodies, fallback2.errors);
    }
    if (NEWS_QUERY.test(query) && available.includes("googlenews")) {
      const primary = await runJobsSequential(queries.map((q) => ({ query: q, engines: ["googlenews"] })), 3);
      const combined = {
        bodies: [...packagePrimary?.bodies ?? [], ...primary.bodies],
        errors: [...packagePrimary?.errors ?? [], ...primary.errors]
      };
      if (enough(combined.bodies, 3)) return finalize(combined.bodies, combined.errors);
      const fallback2 = await runLayeredFallback(combined.bodies, combined.errors, 3);
      return finalize(fallback2.bodies, fallback2.errors);
    }
    const hasCJK = /[\u4e00-\u9fff]/.test(query);
    const hasLatin = /[A-Za-z]/.test(query);
    if (hasCJK && !hasLatin && available.includes("bingrss")) {
      const result = await runJobs(queries.map((q) => ({ query: q, engines: ["bingrss"] })));
      const combined = {
        bodies: [...packagePrimary?.bodies ?? [], ...result.bodies],
        errors: [...packagePrimary?.errors ?? [], ...result.errors]
      };
      return finalize(combined.bodies, combined.errors);
    }
    const fallbackQueries = siteFilters(query).length > 0 ? siteQueryVariants(query) : queries;
    const fallback = await runLayeredFallback(packagePrimary?.bodies ?? [], packagePrimary?.errors ?? [], 2, fallbackQueries);
    return finalize(fallback.bodies, fallback.errors);
  }
};

// src/index.ts
var name = "web-search-searxng";
var inject = ["web"];
var DEFAULT_BASE_URL = "http://127.0.0.1:8888";
var Config = import_schemastery.default.object({
  baseURL: import_schemastery.default.string().default(DEFAULT_BASE_URL),
  timeoutMs: import_schemastery.default.number().default(15e3),
  retryBudgetMs: import_schemastery.default.number().default(3e4),
  maxResults: import_schemastery.default.number().default(8),
  maxTotalChars: import_schemastery.default.number().default(12e3),
  language: import_schemastery.default.string().default("auto"),
  safeSearch: import_schemastery.default.number().default(0),
  engines: import_schemastery.default.array(import_schemastery.default.string()).default([]),
  enrichTop: import_schemastery.default.number().default(2),
  enrichTimeoutMs: import_schemastery.default.number().default(4e3),
  enrichChars: import_schemastery.default.number().default(800),
  enrichBudgetMs: import_schemastery.default.number().default(5e3),
  distillQueries: import_schemastery.default.number().default(0),
  distillBaseURL: import_schemastery.default.string().default("http://127.0.0.1:18081/v1"),
  distillModel: import_schemastery.default.string().default(""),
  distillTimeoutMs: import_schemastery.default.number().default(2500)
});
var MAX_TIMER_DELAY_MS = 2147483647;
var MAX_RETRY_BUDGET_MS2 = 3e4;
function apply(ctx, config) {
  const resolved = config;
  let parsed;
  try {
    parsed = new URL(resolved.baseURL);
  } catch {
    throw new Error(`web-search-searxng: baseURL is not a valid URL: ${resolved.baseURL}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`web-search-searxng: baseURL must be http(s): ${resolved.baseURL}`);
  }
  if (!Number.isFinite(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`web-search-searxng: timeoutMs must be a positive finite number \u2264 ${MAX_TIMER_DELAY_MS}`);
  }
  if (!Number.isFinite(resolved.retryBudgetMs) || resolved.retryBudgetMs <= 0 || resolved.retryBudgetMs > MAX_RETRY_BUDGET_MS2) {
    throw new Error(`web-search-searxng: retryBudgetMs must be a positive finite number \u2264 ${MAX_RETRY_BUDGET_MS2}`);
  }
  if (!Number.isInteger(resolved.maxResults) || resolved.maxResults < 1 || resolved.maxResults > 50) {
    throw new Error("web-search-searxng: maxResults must be an integer between 1 and 50");
  }
  if (!Number.isInteger(resolved.maxTotalChars) || resolved.maxTotalChars < 256 || resolved.maxTotalChars > 2e5) {
    throw new Error("web-search-searxng: maxTotalChars must be an integer between 256 and 200000");
  }
  if (![0, 1, 2].includes(resolved.safeSearch)) {
    throw new Error("web-search-searxng: safeSearch must be 0, 1, or 2");
  }
  const baseURL = parsed.toString().replace(/\/+$/, "");
  const engines = resolved.engines.length === 0 ? void 0 : resolved.engines;
  if (!Number.isInteger(resolved.enrichTop) || resolved.enrichTop < 0 || resolved.enrichTop > 5) {
    throw new Error("web-search-searxng: enrichTop must be an integer between 0 and 5");
  }
  if (!Number.isFinite(resolved.enrichTimeoutMs) || resolved.enrichTimeoutMs <= 0) {
    throw new Error("web-search-searxng: enrichTimeoutMs must be a positive number");
  }
  if (!Number.isInteger(resolved.enrichChars) || resolved.enrichChars < 200 || resolved.enrichChars > 4e3) {
    throw new Error("web-search-searxng: enrichChars must be an integer between 200 and 4000");
  }
  const provider = new SearxngSearchProvider({
    baseURL,
    timeoutMs: resolved.timeoutMs,
    retryBudgetMs: resolved.retryBudgetMs,
    maxResults: resolved.maxResults,
    maxTotalChars: resolved.maxTotalChars,
    language: resolved.language,
    safeSearch: resolved.safeSearch,
    ...engines === void 0 ? {} : { engines },
    enrich: {
      top: resolved.enrichTop,
      timeoutMs: resolved.enrichTimeoutMs,
      maxChars: resolved.enrichChars,
      budgetMs: resolved.enrichBudgetMs
    },
    ...resolved.distillQueries > 1 ? {
      distill: {
        baseURL: resolved.distillBaseURL,
        model: resolved.distillModel,
        timeoutMs: resolved.distillTimeoutMs,
        maxQueries: resolved.distillQueries
      }
    } : {}
  });
  const web = ctx.web;
  web.registerSearchProvider(provider);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  Config,
  DEFAULT_BASE_URL,
  SearxngSearchProvider,
  apply,
  canonicalKey,
  cleanText,
  compactQueryVariants,
  inject,
  mustHitTerms,
  name,
  normalize,
  rewriteQuery,
  semanticTerms
});
//# sourceMappingURL=index.cjs.map

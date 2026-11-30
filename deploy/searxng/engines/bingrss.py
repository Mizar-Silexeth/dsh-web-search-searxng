# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bing（RSS 通道）—— 本机自建引擎，2026-11-25。

## 为什么要它

SearXNG 自带的 `bing` 引擎解析 HTML 结果页（`//ol[@id="b_results"]/li[@class~="b_algo"]`）。
2026-11-25 在本机实测：

* 直连：Bing 对非浏览器 UA 返回**只含壳的页面**（约 106KB，`b_algo` 只剩 1 处模板痕迹）→ 解析出 0 条；
* 经代理（Clash 7897）：解析出的是**页脚/推荐位**，表现为"同一站点刷 8–10 条无关结果"
  （例如查 `deepseek harness plugin` 得到 8 条 `forum.lowyat.net`，查 `BM25 retrieval filtering`
  得到摄影教程）——比没有结果更糟。

而同一个 Bing 的 **RSS 输出**（`?format=rss`）在直连下返回的是**服务端生成的干净结果**：
查 `searxng json api` 得到 docs.searxng.org / 知乎精讲，查 `BM25 retrieval filtering`
得到知乎与 CSDN 的 BM25 专文。RSS 是 XML，不依赖 JS，也不经过页脚。

因此本引擎只做一件事：走 RSS，把 `<item>` 映射成 SearXNG 结果。

## 已知限制

* RSS 不支持 `site:` 操作符（实测：`site:github.com deepseek` 返回的是 deepseek.com 等站外结果）
  → 由上层 provider 的 `site:` 本地强制兜住，无结果时如实报错；
* 不支持分页（`paging = False`），一次最多取 `count` 条；
* `pubDate` 为 RFC-822 字符串，原样透传，由上层解析/展示。
"""

from urllib.parse import urlencode

import logging

from dateutil import parser as date_parser
from lxml import etree

logger = logging.getLogger(__name__)

about = {
    "website": "https://www.bing.com",
    "wikidata_id": "Q182496",
    "official_api_documentation": None,
    "use_official_api": False,
    "require_api_key": False,
    "results": "XML (RSS 2.0)",
}

# 每个引擎必须有唯一 shortcut，否则 register_engine 判 ambiguous 并 sys.exit(1)
shortcut = "!br"

categories = ["general"]
paging = False
time_range_support = False
safesearch = False
# 本机实测：RSS 直连稳定在 1–2 秒内返回
timeout = 8.0

# cn.bing.com 直连时是服务端渲染的完整结果页（实测 b_algo 19 个）；
# www.bing.com 对非浏览器客户端常只回壳。RSS 通道两者都可用，优先中文站以拿中文结果。
base_url = "https://cn.bing.com"
search_url = base_url + "/search"


def request(query, params):
    """组装 RSS 请求。"""
    args = {
        "q": query,
        "format": "rss",
        "count": 30,
    }
    params["url"] = f"{search_url}?{urlencode(args)}"
    # Bing 的 RSS 入口会先 302（http→https / 区域跳转）；不跟随就只拿到 190 字节 HTML。
    params["allow_redirects"] = True
    # 关键：SearXNG 默认 max_redirects=0（硬上限），而 Bing 会 302 到 cn.bing.com，
    # 于是每一次成功请求都被记成 "1 redirects, maximum: 0" 的软错误（日志刷屏且可能被判失败）。
    # 显式抬高硬上限，与 soft 上限对齐。
    params["max_redirects"] = 5
    # cn.bing.com 会间歇性返回 HTTP 200 + 0 字节（实测连续 2 次），
    # 交给 SearXNG 的网络层重试：一次空壳不该让整次搜索空手。
    params["raise_for_httperror"] = False
    params["headers"] = {
        "Accept": "application/rss+xml, application/xml;q=0.9, */*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    return params


def parse_html_results(body):
    """解析 cn.bing.com 的 HTML 结果页（服务端渲染，含完整标题与摘要）。"""
    results = []
    try:
        dom = etree.HTML(body)
    except Exception:  # noqa: BLE001
        return results
    if dom is None:
        return results
    for block in dom.xpath('//li[contains(@class, "b_algo")]'):
        link = block.xpath('.//h2//a/@href')
        if not link:
            continue
        url = link[0].strip()
        if not url.startswith('http'):
            continue
        title = " ".join(t.strip() for t in block.xpath('.//h2//text()') if t.strip())
        summary = " ".join(t.strip() for t in block.xpath('.//p//text()') if t.strip())
        if summary == "":
            summary = " ".join(t.strip() for t in block.xpath('./div//text()') if t.strip())
        results.append({
            "url": url,
            "title": title[:200],
            "content": summary[:600],
        })
    return results


def response(resp):
    """解析 RSS：`<item>` 的 title / link / description / pubDate。"""
    results = []
    body = getattr(resp, "content", None)
    # cn.bing.com 的 HTML 是服务端渲染的完整结果页（结果准确）；
    # 代价是它会间歇性返回 200 + 0 字节，由 provider 层做空响应重试兜住。
    if body:
        html_results = parse_html_results(body)
        if html_results:
            return html_results
    if body is None:
        logger.error("bingrss: response has no .content (attrs=%s)", [a for a in dir(resp) if not a.startswith("_")][:12])
        return results
    try:
        root = etree.fromstring(body)
    except Exception as error:  # noqa: BLE001
        logger.error(
            "bingrss: parse failed (%s) ct=%s len=%s head=%r",
            error, getattr(resp, "headers", {}).get("content-type"), len(body), body[:120],
        )
        return results

    for item in root.iter("item"):
        link = (item.findtext("link") or "").strip()
        if not link:
            continue
        title = (item.findtext("title") or "").strip()
        description = (item.findtext("description") or "").strip()
        entry = {"url": link, "title": title, "content": description}
        published = item.findtext("pubDate")
        if published:
            # SearXNG 要求 publishedDate 是 datetime 对象，传字符串会在结果汇总时抛
            # "'str' object has no attribute 'strftime'"
            try:
                entry["publishedDate"] = date_parser.parse(published)
            except (ValueError, OverflowError):
                pass
        results.append(entry)
    return results

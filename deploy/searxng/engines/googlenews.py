# SPDX-License-Identifier: AGPL-3.0-or-later
"""Google News RSS search.

This engine uses Google News' public RSS output instead of the HTML result page.
The module-level ``proxies`` value makes the engine use the local Clash proxy on
port 7897; a ``proxies`` value in the engine's YAML entry overrides it.
"""

from html import unescape
import logging
import re
import typing as t
from urllib.parse import urlencode

from dateutil import parser as date_parser
from lxml import etree

from searx.network import raise_for_httperror
from searx.result_types import EngineResults

if t.TYPE_CHECKING:
    from searx.extended_types import SXNG_Response
    from searx.search.processors import OnlineParams

logger = logging.getLogger(__name__)

about = {
    "website": "https://news.google.com/",
    "wikidata_id": "Q12020",
    "official_api_documentation": "https://news.google.com/rss",
    "use_official_api": False,
    "require_api_key": False,
    "results": "XML (RSS 2.0)",
}

shortcut = "gnrss"
categories = ["general", "news"]
paging = False
time_range_support = False
safesearch = False
timeout = 15.0

# Engine-level proxy.  SearXNG's network initializer reads this attribute and
# builds a dedicated Network for this engine.  YAML can override it per engine.
proxies = {"https": "http://127.0.0.1:7897"}

search_url = "https://news.google.com/rss/search"


def _locale_params(query: str, locale: str) -> dict[str, str]:
    """Return Google News hl/gl/ceid values for Chinese or English queries."""
    locale = (locale or "").lower()
    if locale.startswith("zh") or re.search(r"[\u3400-\u9fff]", query):
        if "tw" in locale or "hk" in locale:
            return {"hl": "zh-TW", "gl": "TW", "ceid": "TW:zh-Hant"}
        return {"hl": "zh-CN", "gl": "CN", "ceid": "CN:zh-Hans"}
    return {"hl": "en-US", "gl": "US", "ceid": "US:en"}


def _clean_text(value: str | None) -> str:
    value = unescape(re.sub(r"<[^>]+>", " ", value or ""))
    return re.sub(r"\s+", " ", value).strip()


def request(query: str, params: "OnlineParams") -> None:
    args = {"q": query, **_locale_params(query, params.get("searxng_locale", "auto"))}
    params["url"] = f"{search_url}?{urlencode(args)}"
    params["headers"]["Accept"] = "application/rss+xml, application/xml;q=0.9, */*;q=0.8"
    params["allow_redirects"] = True
    params["max_redirects"] = 5
    params["raise_for_httperror"] = True


def response(resp: "SXNG_Response") -> EngineResults:
    raise_for_httperror(resp)

    body = getattr(resp, "content", None)
    if not body:
        raise RuntimeError(
            f"Google News RSS returned an empty body (status={resp.status_code}, url={resp.url})"
        )

    try:
        root = etree.fromstring(body)
    except etree.XMLSyntaxError as exc:
        raise RuntimeError(
            "Google News RSS returned invalid XML "
            f"(status={resp.status_code}, content-type={resp.headers.get('content-type')!r}, "
            f"head={body[:160]!r})"
        ) from exc

    if etree.QName(root).localname != "rss":
        raise RuntimeError(
            "Google News RSS returned an unexpected document root "
            f"{etree.QName(root).localname!r} (status={resp.status_code}, url={resp.url})"
        )

    results = EngineResults()
    malformed = 0
    for item in root.findall(".//item"):
        link = (item.findtext("link") or "").strip()
        title = _clean_text(item.findtext("title"))
        if not link or not title:
            malformed += 1
            logger.warning("Google News RSS item missing link/title: %s", etree.tostring(item)[:200])
            continue

        published_date = None
        published_raw = (item.findtext("pubDate") or "").strip()
        if published_raw:
            try:
                published_date = date_parser.parse(published_raw)
            except (TypeError, ValueError, OverflowError) as exc:
                logger.warning("Google News RSS has invalid pubDate %r: %s", published_raw, exc)

        source_node = item.find("source")
        source = _clean_text(source_node.text if source_node is not None else None)
        content = _clean_text(item.findtext("description"))
        if source and source not in content:
            content = f"{content} — {source}" if content else source
        results.add(
            results.types.MainResult(
                url=link,
                title=title,
                content=content,
                publishedDate=published_date,
                metadata=source,
            )
        )

    if malformed and not results:
        raise RuntimeError(f"Google News RSS contained {malformed} malformed items and no usable results")
    return results

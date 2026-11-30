# SPDX-License-Identifier: AGPL-3.0-or-later
"""GitHub repository search through GitHub's HTML result page.

The HTML endpoint is used deliberately: it does not require an API token and it
returns repository descriptions, languages, topics and star counts in one page.
"""

import logging
import re
import typing as t
from urllib.parse import urlencode, urljoin, urlparse

from lxml import html

from searx.network import raise_for_httperror
from searx.result_types import EngineResults

if t.TYPE_CHECKING:
    from searx.extended_types import SXNG_Response
    from searx.search.processors import OnlineParams

logger = logging.getLogger(__name__)

about = {
    "website": "https://github.com/",
    "wikidata_id": "Q364",
    "official_api_documentation": "https://docs.github.com/en/search-github/searching-on-github/searching-for-repositories",
    "use_official_api": False,
    "require_api_key": False,
    "results": "HTML",
}

shortcut = "ghhtml"
categories = ["general", "it", "repos"]
paging = True
max_page = 100
time_range_support = False
safesearch = False
timeout = 15.0

search_url = "https://github.com/search"


def _text(node) -> str:
    if node is None:
        return ""
    return re.sub(r"\s+", " ", "".join(node.itertext())).strip()


def _star_count(link) -> int | None:
    if link is None:
        return None
    label = link.get("aria-label", "")
    match = re.search(r"([\d,]+)\s+stars?", label, re.I)
    if match:
        return int(match.group(1).replace(",", ""))
    text = _text(link).lower().replace(",", "")
    match = re.match(r"([\d.]+)\s*([km]?)", text)
    if not match:
        return None
    value = float(match.group(1))
    suffix = match.group(2)
    if suffix == "k":
        value *= 1_000
    elif suffix == "m":
        value *= 1_000_000
    return int(value)


def request(query: str, params: "OnlineParams") -> None:
    args = {"q": query, "type": "repositories", "p": params["pageno"]}
    params["url"] = f"{search_url}?{urlencode(args)}"
    params["headers"]["Accept"] = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"
    params["allow_redirects"] = True
    params["max_redirects"] = 5
    params["raise_for_httperror"] = True


def response(resp: "SXNG_Response") -> EngineResults:
    raise_for_httperror(resp)

    body = getattr(resp, "content", None)
    if not body:
        raise RuntimeError(
            f"GitHub repository search returned an empty body (status={resp.status_code}, url={resp.url})"
        )

    try:
        doc = html.fromstring(body)
    except (ValueError, TypeError) as exc:
        raise RuntimeError(
            f"GitHub repository search returned unparsable HTML (status={resp.status_code}, head={body[:160]!r})"
        ) from exc

    containers = doc.xpath('//div[@data-testid="results-list"]')
    if not containers:
        raise RuntimeError(
            "GitHub repository search markup changed or the page was blocked: "
            f"no results-list (status={resp.status_code}, url={resp.url}, bytes={len(body)})"
        )

    results = EngineResults()
    result_nodes = containers[0].xpath("./div")
    for node in result_nodes:
        links = node.xpath('.//h3//a[@href]')
        if not links:
            continue
        link = links[0]
        url = urljoin("https://github.com", link.get("href", ""))
        parsed = urlparse(url)
        if parsed.hostname != "github.com" or len([part for part in parsed.path.split("/") if part]) < 2:
            logger.warning("GitHub repository search returned a non-repository link: %s", url)
            continue

        title = _text(link)
        if not title:
            continue

        description_nodes = node.xpath("./div//h3/following-sibling::div[1]")
        description = _text(description_nodes[0]) if description_nodes else ""

        language_nodes = node.xpath('.//span[contains(@aria-label," language")]')
        language = _text(language_nodes[0]) if language_nodes else ""

        star_links = node.xpath('.//a[contains(@href,"/stargazers")]')
        stars = _star_count(star_links[0]) if star_links else None

        topic_nodes = node.xpath('.//a[contains(@href,"/topics/")]')
        topics = [_text(topic) for topic in topic_nodes]
        topics = [topic for topic in topics if topic]

        avatars = node.xpath('.//img[@data-testid="github-avatar"]/@src')
        metadata = []
        if language:
            metadata.append(language)
        if stars is not None:
            metadata.append(f"{stars:,} stars")
        if topics:
            metadata.append("topics: " + ", ".join(topics[:6]))

        results.add(
            results.types.MainResult(
                url=url,
                title=title,
                content=description,
                thumbnail=avatars[0] if avatars else "",
                metadata=" · ".join(metadata),
            )
        )

    if result_nodes and not results:
        raise RuntimeError(
            "GitHub repository search parsed result containers but no repository links "
            f"(status={resp.status_code}, url={resp.url}, containers={len(result_nodes)})"
        )
    return results

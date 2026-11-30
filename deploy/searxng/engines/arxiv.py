# SPDX-License-Identifier: AGPL-3.0-or-later
"""arXiv is a free distribution service for scholarly articles.

The engine uses the `arXiv API`_ and returns canonical ``arxiv.org/abs/...``
links.  A module-level proxy keeps this engine on the same local Clash exit as
the other custom engines; YAML can override ``proxies`` per engine.

.. _arXiv API: https://info.arxiv.org/help/api/user-manual.html
"""

import logging
import re
import typing as t
from datetime import datetime
from urllib.parse import urlencode, urlparse

from lxml import etree
from lxml.etree import XPath

from searx.network import raise_for_httperror
from searx.result_types import EngineResults
from searx.utils import eval_xpath, eval_xpath_getindex, eval_xpath_list

if t.TYPE_CHECKING:
    from searx.extended_types import SXNG_Response
    from searx.search.processors import OnlineParams

logger = logging.getLogger(__name__)

about = {
    "website": "https://arxiv.org",
    "wikidata_id": "Q118398",
    "official_api_documentation": "https://info.arxiv.org/help/api/user-manual.html",
    "use_official_api": True,
    "require_api_key": False,
    "results": "XML (Atom)",
}

shortcut = "arxiv"
categories = ["general", "science", "scientific publications"]
paging = True
max_page = 100
timeout = 20.0

# Engine-level proxy.  SearXNG builds a dedicated Network from this attribute.
proxies = {"https": "http://127.0.0.1:7897"}

arxiv_max_results = 5
arxiv_search_prefix = "all"

base_url = "https://export.arxiv.org/api/query"

arxiv_namespaces = {
    "atom": "http://www.w3.org/2005/Atom",
    "arxiv": "http://arxiv.org/schemas/atom",
}
xpath_entry = XPath("//atom:entry", namespaces=arxiv_namespaces)
xpath_title = XPath(".//atom:title", namespaces=arxiv_namespaces)
xpath_id = XPath(".//atom:id", namespaces=arxiv_namespaces)
xpath_summary = XPath(".//atom:summary", namespaces=arxiv_namespaces)
xpath_author_name = XPath(".//atom:author/atom:name", namespaces=arxiv_namespaces)
xpath_doi = XPath(".//arxiv:doi", namespaces=arxiv_namespaces)
xpath_pdf = XPath(".//atom:link[@title='pdf']", namespaces=arxiv_namespaces)
xpath_published = XPath(".//atom:published", namespaces=arxiv_namespaces)
xpath_journal = XPath(".//arxiv:journal_ref", namespaces=arxiv_namespaces)
xpath_category = XPath(".//atom:category/@term", namespaces=arxiv_namespaces)
xpath_comment = XPath("./arxiv:comment", namespaces=arxiv_namespaces)


def _clean_text(value: str | None) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def _required_text(entry, xpath: XPath, field: str) -> str:
    nodes = eval_xpath(entry, xpath)
    if not nodes:
        return ""
    return _clean_text(nodes[0].text)


def _canonical_arxiv_url(raw: str | None) -> str | None:
    raw = _clean_text(raw)
    if raw == "":
        return None
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https") or parsed.hostname not in ("arxiv.org", "www.arxiv.org"):
        return None
    if not parsed.path.startswith("/abs/"):
        return None
    identifier = parsed.path[len("/abs/"):].strip("/")
    identifier = re.sub(r"v\d+$", "", identifier, flags=re.I)
    if identifier == "":
        return None
    return f"https://arxiv.org/abs/{identifier}"


def request(query: str, params: "OnlineParams") -> None:
    phrase = query.replace('"', ' ').strip()
    search_query = f'{arxiv_search_prefix}:"{phrase}"' if len(phrase.split()) > 1 else f"{arxiv_search_prefix}:{phrase}"
    args = {
        "search_query": search_query,
        "start": (params["pageno"] - 1) * arxiv_max_results,
        "max_results": arxiv_max_results,
        "sortBy": "relevance",
        "sortOrder": "descending",
    }
    params["url"] = f"{base_url}?{urlencode(args)}"
    params["headers"]["Accept"] = "application/atom+xml, application/xml;q=0.9, */*;q=0.8"
    params["allow_redirects"] = True
    params["max_redirects"] = 5
    params["raise_for_httperror"] = True


def response(resp: "SXNG_Response") -> EngineResults:
    raise_for_httperror(resp)

    body = getattr(resp, "content", None)
    if not body:
        raise RuntimeError(
            f"arXiv API returned an empty body (status={resp.status_code}, url={resp.url})"
        )

    try:
        dom = etree.fromstring(body)
    except etree.XMLSyntaxError as exc:
        raise RuntimeError(
            "arXiv API returned invalid Atom XML "
            f"(status={resp.status_code}, content-type={resp.headers.get('content-type')!r}, "
            f"head={body[:160]!r})"
        ) from exc

    if etree.QName(dom).localname != "feed":
        raise RuntimeError(
            "arXiv API returned an unexpected document root "
            f"{etree.QName(dom).localname!r} (status={resp.status_code}, url={resp.url})"
        )

    results = EngineResults()
    entries = eval_xpath_list(dom, xpath_entry)
    malformed = 0
    for entry in entries:
        title = _required_text(entry, xpath_title, "title")
        url = _canonical_arxiv_url(_required_text(entry, xpath_id, "id"))
        abstract = _required_text(entry, xpath_summary, "summary")
        published_raw = _required_text(entry, xpath_published, "published")

        if not title or url is None or not abstract or not published_raw:
            malformed += 1
            logger.warning(
                "arXiv entry missing required title/id/summary/published: title=%r id=%r summary_len=%d published=%r",
                title,
                _required_text(entry, xpath_id, "id"),
                len(abstract),
                published_raw,
            )
            continue

        try:
            published_date = datetime.fromisoformat(published_raw.replace("Z", "+00:00"))
        except ValueError as exc:
            malformed += 1
            logger.warning("arXiv entry has invalid published timestamp %r: %s", published_raw, exc)
            continue

        authors = [
            name
            for name in (_clean_text(author.text) for author in eval_xpath_list(entry, xpath_author_name))
            if name
        ]
        if not authors:
            logger.warning("arXiv entry %s has no authors", url)

        doi_element = eval_xpath_getindex(entry, xpath_doi, 0, default=None)
        doi = _clean_text(doi_element.text) if doi_element is not None else ""

        pdf_element = eval_xpath_getindex(entry, xpath_pdf, 0, default=None)
        pdf_url = pdf_element.attrib.get("href", "") if pdf_element is not None else ""

        journal_element = eval_xpath_getindex(entry, xpath_journal, 0, default=None)
        journal = _clean_text(journal_element.text) if journal_element is not None else ""

        comments_element = eval_xpath_getindex(entry, xpath_comment, 0, default=None)
        comments = _clean_text(comments_element.text) if comments_element is not None else ""

        tags = [_clean_text(str(tag)) for tag in eval_xpath(entry, xpath_category)]
        tags = [tag for tag in tags if tag]

        results.add(
            results.types.Paper(
                url=url,
                html_url=url,
                title=title,
                publishedDate=published_date,
                content=abstract,
                doi=doi,
                authors=authors,
                journal=journal,
                tags=tags,
                comments=comments,
                pdf_url=pdf_url,
            )
        )

    if entries and not results and malformed:
        raise RuntimeError(f"arXiv API returned {malformed} malformed entries and no usable papers")
    return results

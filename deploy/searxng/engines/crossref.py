# SPDX-License-Identifier: AGPL-3.0-or-later
"""Crossref_ is the sustainable source of community-owned scholarly metadata.

This engine queries the Crossref Works API by title and prefers a canonical
``doi.org`` resolver URL for each work.

.. _Crossref: https://www.crossref.org/documentation/retrieve-metadata/
"""

import json
import logging
import re
import typing as t
from datetime import datetime
from urllib.parse import urlencode

from searx.network import raise_for_httperror
from searx.result_types import EngineResults
from searx.utils import html_to_text

if t.TYPE_CHECKING:
    from searx.extended_types import SXNG_Response
    from searx.search.processors import OnlineParams

logger = logging.getLogger(__name__)

about = {
    "website": "https://www.crossref.org/",
    "wikidata_id": "Q5188229",
    "official_api_documentation": "https://api.crossref.org/swagger-ui/",
    "use_official_api": True,
    "require_api_key": False,
    "results": "JSON",
}

shortcut = "xref"
categories = ["general", "science", "scientific publications"]
paging = True
max_page = 100
timeout = 12.0
rows = 5

search_url = "https://api.crossref.org/works"


def _clean_text(value: object) -> str:
    return re.sub(r"\s+", " ", value).strip() if isinstance(value, str) else ""


def _first_text(value: object) -> str:
    if isinstance(value, list):
        return _clean_text(value[0]) if value else ""
    return _clean_text(value)


def _doi_url(record: dict) -> str | None:
    doi = _clean_text(record.get("DOI"))
    if doi:
        doi = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", doi, flags=re.I)
        if doi:
            return f"https://doi.org/{doi}"
    resource = record.get("resource")
    if isinstance(resource, dict):
        primary = resource.get("primary")
        if isinstance(primary, dict):
            url = _clean_text(primary.get("URL"))
            if url:
                return url
    url = _clean_text(record.get("URL"))
    return url or None


def _published_date(record: dict) -> datetime | None:
    published = record.get("published")
    if not isinstance(published, dict):
        return None
    parts = published.get("date-parts")
    if not isinstance(parts, list) or not parts or not isinstance(parts[0], list):
        return None
    values = parts[0]
    if not values or not isinstance(values[0], int):
        return None
    year = values[0]
    month = values[1] if len(values) > 1 and isinstance(values[1], int) else 1
    day = values[2] if len(values) > 2 and isinstance(values[2], int) else 1
    try:
        return datetime(year, month, day)
    except ValueError as exc:
        logger.warning("Crossref work has invalid published date %r: %s", values, exc)
        return None


def _authors(record: dict) -> list[str]:
    authors = []
    raw_authors = record.get("author")
    if not isinstance(raw_authors, list):
        return authors
    for author in raw_authors:
        if not isinstance(author, dict):
            continue
        name = " ".join(
            part for part in (_clean_text(author.get("given")), _clean_text(author.get("family"))) if part
        ).strip()
        if name == "":
            name = _clean_text(author.get("name"))
        if name:
            authors.append(name)
    return authors


def request(query: str, params: "OnlineParams") -> None:
    args = {
        "query.title": query,
        "rows": rows,
        "offset": (params["pageno"] - 1) * rows,
    }
    params["url"] = f"{search_url}?{urlencode(args)}"
    params["headers"]["Accept"] = "application/json"
    params["headers"]["User-Agent"] = "SearXNG-local-crossref/1.0"
    params["allow_redirects"] = True
    params["max_redirects"] = 5
    params["raise_for_httperror"] = True


def response(resp: "SXNG_Response") -> EngineResults:
    raise_for_httperror(resp)

    body = getattr(resp, "content", None)
    if not body:
        raise RuntimeError(
            f"Crossref Works API returned an empty body (status={resp.status_code}, url={resp.url})"
        )

    try:
        payload = json.loads(body)
    except (json.JSONDecodeError, UnicodeDecodeError, TypeError) as exc:
        raise RuntimeError(
            "Crossref Works API returned invalid JSON "
            f"(status={resp.status_code}, content-type={resp.headers.get('content-type')!r}, "
            f"head={body[:160]!r})"
        ) from exc

    message = payload.get("message") if isinstance(payload, dict) else None
    if not isinstance(message, dict) or not isinstance(message.get("items"), list):
        raise RuntimeError(
            "Crossref Works API returned an unexpected JSON shape "
            f"(status={resp.status_code}, keys={list(payload)[:10] if isinstance(payload, dict) else type(payload).__name__})"
        )

    results = EngineResults()
    malformed = 0
    for record in message["items"]:
        if not isinstance(record, dict):
            malformed += 1
            logger.warning("Crossref returned a malformed work: %r", record)
            continue
        if record.get("type") == "component":
            continue

        title = _first_text(record.get("title"))
        if title == "":
            title = _first_text(record.get("container-title"))
        url = _doi_url(record)
        if not title or url is None:
            malformed += 1
            logger.warning("Crossref work missing title or DOI/URL: %r", record)
            continue

        journal = _first_text(record.get("container-title"))
        abstract = html_to_text(_clean_text(record.get("abstract")))
        item = results.types.Paper(
            title=title,
            journal=journal,
            content=abstract,
            doi=_clean_text(record.get("DOI")),
            pages=_clean_text(record.get("page")),
            publisher=_clean_text(record.get("publisher")),
            tags=record.get("subject") if isinstance(record.get("subject"), list) else [],
            type=_clean_text(record.get("type")),
            url=url,
            volume=_clean_text(record.get("volume")),
            publishedDate=_published_date(record),
            authors=_authors(record),
            isbn=record.get("isbn") if isinstance(record.get("isbn"), list) else [],
        )
        results.add(item)

    if message["items"] and not results and malformed:
        raise RuntimeError(
            f"Crossref Works API returned {malformed} malformed works and no usable papers"
        )
    return results

# SPDX-License-Identifier: AGPL-3.0-or-later
"""npm package search through the public npm Registry Search API.

No API key is required.  Results always point at the canonical npmjs.com package
page rather than an aggregator or a registry-internal URL.
"""

import json
import logging
import re
import typing as t
from urllib.parse import quote, urlencode

from searx.network import raise_for_httperror
from searx.result_types import EngineResults

if t.TYPE_CHECKING:
    from searx.extended_types import SXNG_Response
    from searx.search.processors import OnlineParams

logger = logging.getLogger(__name__)

about = {
    "website": "https://www.npmjs.com/",
    "wikidata_id": "Q7067518",
    "official_api_documentation": "https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md",
    "use_official_api": True,
    "require_api_key": False,
    "results": "JSON",
}

shortcut = "npms"
categories = ["general", "it", "packages"]
paging = True
max_page = 100
timeout = 10.0

page_size = 10
search_url = "https://registry.npmjs.org/-/v1/search"


def _clean_text(value: object) -> str:
    return re.sub(r"\s+", " ", value).strip() if isinstance(value, str) else ""


def request(query: str, params: "OnlineParams") -> None:
    args = {
        "text": query,
        "size": page_size,
        "from": (params["pageno"] - 1) * page_size,
    }
    params["url"] = f"{search_url}?{urlencode(args)}"
    params["headers"]["Accept"] = "application/json"
    params["allow_redirects"] = True
    params["max_redirects"] = 5
    params["raise_for_httperror"] = True


def response(resp: "SXNG_Response") -> EngineResults:
    raise_for_httperror(resp)

    body = getattr(resp, "content", None)
    if not body:
        raise RuntimeError(
            f"npm Registry Search returned an empty body (status={resp.status_code}, url={resp.url})"
        )

    try:
        payload = json.loads(body)
    except (json.JSONDecodeError, UnicodeDecodeError, TypeError) as exc:
        raise RuntimeError(
            "npm Registry Search returned invalid JSON "
            f"(status={resp.status_code}, content-type={resp.headers.get('content-type')!r}, "
            f"head={body[:160]!r})"
        ) from exc

    if not isinstance(payload, dict) or not isinstance(payload.get("objects"), list):
        raise RuntimeError(
            "npm Registry Search returned an unexpected JSON shape "
            f"(status={resp.status_code}, keys={list(payload)[:10] if isinstance(payload, dict) else type(payload).__name__})"
        )

    results = EngineResults()
    malformed = 0
    for entry in payload["objects"]:
        if not isinstance(entry, dict) or not isinstance(entry.get("package"), dict):
            malformed += 1
            logger.warning("npm Registry Search returned a malformed entry: %r", entry)
            continue

        package = entry["package"]
        name = _clean_text(package.get("name"))
        if name == "":
            malformed += 1
            logger.warning("npm Registry Search package has no name: %r", package)
            continue

        version = _clean_text(package.get("version"))
        description = _clean_text(package.get("description"))
        links = package.get("links") if isinstance(package.get("links"), dict) else {}
        homepage = _clean_text(links.get("homepage"))
        repository = _clean_text(links.get("repository"))

        metadata = []
        if version:
            metadata.append(f"v{version}")
        if homepage:
            metadata.append(homepage)
        if repository:
            metadata.append(repository)

        results.add(
            results.types.MainResult(
                url=f"https://www.npmjs.com/package/{quote(name, safe='@/')}",
                title=name,
                content=description,
                metadata=" · ".join(metadata),
            )
        )

    if payload["objects"] and not results and malformed:
        raise RuntimeError(
            f"npm Registry Search returned {malformed} malformed packages and no usable results"
        )
    return results

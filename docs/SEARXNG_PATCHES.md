# SearXNG compatibility patches

The plugin works with stock SearXNG for most engines. Two small compatibility patches are recommended for the full Brave setup.

## `network-impersonate.patch`

SearXNG's `Network` class does not accept an `impersonate` constructor argument in some versions. The patch adds the argument and uses it when creating the HTTP client, allowing per-engine TLS fingerprints such as `safari`.

Apply from the SearXNG repository root:

```bash
patch -p1 < /path/to/dsh-web-search-searxng/deploy/searxng/patches/network-impersonate.patch
```

## `brave-absolute-url.patch`

Brave HTML results may contain relative `/go/v1/...` URLs. The patch resolves them against `https://search.brave.com` so SearXNG does not emit malformed `http:///go/v1/...` links.

```bash
patch -p1 < /path/to/dsh-web-search-searxng/deploy/searxng/patches/brave-absolute-url.patch
```

## Verification

After applying the patches and configuring `settings.yml`:

```bash
python -m py_compile searx/network/network.py searx/engines/brave.py
curl 'http://127.0.0.1:8888/search?q=test&format=json&engines=brave'
```

The response should contain absolute `https://search.brave.com/go/v1/...` URLs.

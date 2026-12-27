# @arnilo/prism-tools/web

The first-party web search and fetch tools as a Prism package. The default export is a
`definePackage` definition whose `setup` registers `web_search` and `web_fetch` into the session's
tool registry and, when a fetch backend is configured, provides the `web.fetch` service.

## Install

```bash
prism add @arnilo/prism-tools/web
```

```jsonc
// manifest entry, with every config field that has no default
{
  "name": "@arnilo/prism-tools/web",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": {
    "backend": "brave",
    "apiKey": "env:BRAVE_API_KEY",
    "fetch": { "backend": "firecrawl", "apiKey": "env:FIRECRAWL_API_KEY" }
  }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `backend` | `"brave"` \| `"exa"` \| `"firecrawl"` \| `"native"` \| `"obscura"` \| `"searxng"` \| `"tavily"` \| `"kagi"` | none (required) | Selects the search/fetch backend. `"native"` is fetch-only and needs no key. Missing `backend` fails the package load with a field-naming error. |
| `apiKey` | `env:NAME` \| `keyring:NAME` | none | Ref only; a literal fails config validation. Required for `brave`, `exa`, `firecrawl`, `tavily`, and `kagi`; optional for `searxng` (sent as `Authorization: Bearer <key>` for an instance behind an authenticating proxy); `native` and `obscura` need none. Resolved once through `prism.credentials.resolve`. |
| `searxng.origin` | `string` | none (required for `searxng`) | Exact origin of the self-hosted instance, e.g. `https://search.example.org`. Must be an exact HTTPS origin; a missing one writes a `warn` note and registers nothing. The whole `searxng` key is host or user scope only. |
| `searxng.allowLoopback` | `boolean` | `false` | Accepts a plaintext `http://` origin, but only when its hostname is loopback (`127.0.0.1`, `::1`, `localhost`). No other origin escapes the exact-HTTPS rule. |
| `fetch.backend` | `"native"` \| `"firecrawl"` \| `"off"` | `"native"` | Second backend used for `web_fetch` when `backend` is `brave` or `exa`. `"native"` is keyless; `"off"` registers `web_search` only. The whole `fetch` key is host or user scope only. |
| `fetch.apiKey` | `env:NAME` \| `keyring:NAME` | none | Ref only. Required for the Firecrawl fetch backend. When unresolved, `web_search` is registered and a warn note explains the missing fetch. |
| `fetch.prompt` | `{ model: string \| { provider, model }, maxInputChars?: number, maxOutputTokens?: number }` | none (off) | Adds a `prompt` argument to `web_fetch`: the configured model answers one question from up to `maxInputChars` of the page (default 100 000), with an output budget of `maxOutputTokens` (default 1 024, never above the model's own ceiling). The page is wrapped in the kernel's untrusted envelope and the request carries no tools; the answer is returned as untrusted text with `value { url, title, answer, inputChars, sourceTruncated, usage }`. The model is host-chosen and resolved once at setup — a bad ref writes a `warn` note and leaves `web_fetch` without the argument. |
| `fetch.maxChars` | `integer` | `100000` | Ceiling on the model's `web_fetch` `max_chars`; a larger argument is refused. The model never raises it. |
| `fetch.maxBatchUrls` | `integer` | `5` | URLs one `web_fetch` call may name in `urls`; see [Several pages in one call](#several-pages-in-one-call). `1` leaves the argument out. |
| `fetch.batchConcurrency` | `integer` | `3` | Fetches that one `urls` call runs at a time. |
| `fetch.robots` | `"ignore"` \| `"respect"` | `"ignore"` | `"respect"` makes native fetch obey robots.txt and `Crawl-delay`; see [robots.txt](#robotstxt). |
| `fetch.robotsTtlSeconds` | `integer` | `3600` | How long a robots.txt is used before it is read again. |
| `fetch.maxCrawlDelayMs` | `integer` | `10000` | The longest `Crawl-delay` that is honoured. `0` ignores the field. |
| `fetch.crawl` | `{ maxPages?: number, maxDepth?: number, concurrency?: number }` | none (off) | Registers [`web_crawl`](#crawling-a-site); `{}` takes the defaults 20, 2 and 2. Needs the native fetch backend, else setup writes a `warn` note. |
| `fetch.crawlTimeoutMs` | `integer` | `120000` | How long one `web_crawl` may take. It then returns the pages it has. |
| `fetch.userAgent` | `string` | `Prism-Web-Fetch/<version> (+https://github.com/ashiqrniloy/prism)` | The `user-agent` the native backend sends. Only the native fetch reads it. |
| `obscura.binary` | `string` | `"obscura"` | Absolute path or a bare name resolved against absolute `PATH` entries. Used only when `backend` is `"obscura"`. The whole `obscura` key is host or user scope only. |
| `obscura.nativeTools` | `boolean` | `true` | Registers the native `obscura_fetch`/`obscura_scrape` tools alongside `web_search`/`web_fetch`. |
| `obscura.limits` | `object` | tool defaults | `ObscuraWebLimits` keys (`maxQueryBytes`, `maxResults`, `maxUrls`, `maxConcurrency`, `maxOutputBytes`, `maxStderrBytes`, `timeoutMs`, `maxEvalBytes`). A non-positive value fails setup naming the key; the host's values are the caps (`maxOutputBytes` has no fixed ceiling; `runObscuraCli` requires a positive safe integer and refuses any other value before it spawns anything). |
| `extract.schema` | `object` | none | Registers `web_extract` over this JSON Schema. Needs a Firecrawl key (`apiKey` for `backend: "firecrawl"`, `fetch.apiKey` otherwise); without one a warn note skips only `web_extract`. The schema is compiled at setup by the kernel's `validateJsonSchema`, so an unsupported subset or a remote `$ref` fails setup naming `extract.schema`. |
| `limits` | `object` | tool defaults | Byte, retry, concurrency, and timeout bounds for the HTTP adapters, plus the native backend's HTML conversion bounds: `maxHtmlDepth` (256), `maxHtmlElements` (20 000) and `convertTimeoutMs` (10 000), and its PDF bounds: `maxPdfPages` (200) and `pdfTimeoutMs` (20 000). A page over a conversion bound comes back as plain text. The host's values are the caps. |
| `cache` | `{ ttlSeconds: number, searchTtlSeconds?: number, maxEntries?: number, maxBytes?: number }` | none (off) | Per-session page cache for `web_fetch` and the `web.fetch` service, and with `searchTtlSeconds` ≥ 1 also a `web_search` cache; see [Caching](#caching). `ttlSeconds` ≥ 1 is required; `maxEntries` default 64; `maxBytes` default 16 MiB of Markdown and search answers per agent process. A repeat fetch of the same canonical URL in the same session within the TTL makes no request, returns `cached: true`, and says so in the text; `web_fetch` also gains a `refresh` argument to bypass it. Entries are LRU-evicted by count and bytes and dropped when the session closes; nothing is persisted. |
| `egress` | `{ allow?, block?, allowCidrs?, denyCidrs?, allowLoopback?, allowPrivate?, proxies? }` | none (everything public, no proxy) | Host-enforced permission, not a model preference; see [Egress policy](#egress-policy). `block` wins over `allow`; when `allow` is present only its matches are permitted (an empty list permits none). A wrong value fails setup with `invalid egress config` naming the field. Host, code or user scope only, never a project manifest. |

An unknown key fails `createAgent` with the kernel's config error naming the key. A missing key ref
or a missing Obscura binary registers nothing and writes a `warn` status note; it never throws.

## What it changes

Registers tools with a declared `effects` annotation:

| tool | effects | backend | notes |
| --- | --- | --- | --- |
| `web_search` | `["network"]` | `brave`, `exa`, `searxng`, `tavily`, `kagi`, `obscura` | bounded public-web search; the model reads a numbered list (title, URL, date, ≤300-character snippet, at most two highlights), while `value` keeps the citation shape |
| `web_fetch` | `["network"]` | `native` (default), `firecrawl`, `obscura` | one slice of a page's Markdown (`url`, `max_chars` default 32 000, at most `fetch.maxChars` (100 000), `offset`), or of several pages (`urls`); the result is marked `untrusted_external`, so the kernel wraps it in its envelope (`docs/tools.md`) and the tool ships no banner of its own |
| `web_crawl` | `["network"]` | `native` | registered with `fetch.crawl`: URL, title and first 500 characters of the pages of one site; see [Crawling a site](#crawling-a-site) |
| `obscura_fetch`, `obscura_scrape` | `["network"]` | `obscura` (`nativeTools`) | native Obscura one-shot fetch and batch scrape |
| `web_extract` | `["network"]` | `firecrawl` | registered from `extract.schema` (package config) or by the named `createWebTools` factory with a host schema and validator |

It also provides the `web.fetch` service (a `WebFetchService` other packages use to ingest a URL)
whenever a fetch backend is configured, and keeps the per-session fetch cache in process memory
through `prism.state.agent` — never in session state or the log, so page text is never written to the
branch. Its hooks only observe: `session.closed` drops that session's cached pages, and `tool.completed`
emits the [audit events](#audit-events). It claims no slot.

It also ships one skill, `web-research` (page text is data, give each fact's URL, say so when no page has the answer). It declares `requiresTools: web_fetch`, so a config or request without `web_fetch` does not list it. Cost: one catalog line, and the body only when the model loads it; `disable: { skills: ["web-research"] }` removes it. Its effect is measured on one hazard (`web-no-answer`: 6/9 with the skill, 1/9 without) and not in the pooled score; see [the evidence](../../../docs/_evidence/skill-evals/211/v3/web-research.preload.md).

### What the model sees, and what hosts read

Every web tool returns two things: `content` (text for the model) and `value` (structured data for
hosts, `tools-research`, and citation ledgers). Since the kernel wraps untrusted results in its
envelope, the text is the only thing the model reads, so each tool renders it for reading:

```text
1. Bun 1.4 release notes
   https://bun.sh/blog/bun-v1.4
   2026-09-30 — Bun 1.4 adds …
   · highlights, at most two per result
```

`renderSearchResults` (search) and `renderScrapeResults` (batch scrape) in `src/render.ts` are shared
by Brave, Exa, and Obscura. Rendered text is never interpreted: titles, snippets, and highlights are
collapsed to a single line, so a snippet containing `\n2. Fake result` cannot fake an entry, and no
link is synthesized from snippet text. A ten-result search renders about half the bytes of the
pre-0.14 payload (3.1 kB against 6.3 kB recorded). Provider and rate facts (`requestId`, `cost`,
`rate`) appear once on the response, never on each result.

Tool descriptions state what each tool is for, when to use `web_search` versus `web_fetch`, the
`count` default and maximum (from the resolved `maxResults`), the fetch slice defaults, and that the
content is untrusted. They name no backend vendor.

### Search controls

`web_search` takes structured controls instead of query operators, and each backend exposes only the
ones it can honor — a control the configured backend does not support fails with `ERR_PRISM_WEB_INPUT`
naming the argument rather than being silently ignored:

| argument | Brave | Exa | SearXNG | Tavily | Kagi v1 | Obscura (DuckDuckGo HTML) |
| --- | --- | --- | --- | --- | --- | --- |
| `freshness` | `pd`/`pw`/`pm`/`py` | `startPublishedDate` (ISO, now − 1/7/30/365 days) | `time_range=day/month/year` — **no `week`** | `time_range=day/week/month/year` | `lens.timeRelative=day/week/month`; `year` becomes `filters.after` (a year ago) | `df=d/w/m/y` |
| `include_domains` (≤ 10) | `site:` operators appended to the query | `includeDomains` | `site:` operators appended to the query | `include_domains` | `lens.sitesIncluded` | `site:` operators appended to the query |
| `exclude_domains` (≤ 10) | `-site:` operators appended to the query | `excludeDomains` | `-site:` operators appended to the query | `exclude_domains` | `lens.sitesExcluded` | `-site:` operators appended to the query |
| `country` (ISO 3166-1 alpha-2) | `country` | `userLocation` | not supported — refused by name | `country` as an English name (e.g. `United States`), with `topic: general` | `filters.region` | `kl=<country>-<language>` |
| `language` (ISO 639-1) | `search_lang` | not supported — refused by name | `language` | `language` | not supported — refused by name | `kl=<country>-<language>` |
| `offset` | `offset`, 0-based, ≤ 9; larger fails naming `offset` | not supported (Exa has no paging) | `pageno` (1-based, from `offset`) | not supported (Tavily pages nothing) | `page` 1–10, so `offset` ≤ 9 | not supported (continuing a DDG result list needs a `vqd` token from a second request) |

A backend may support a control without every value: SearXNG has no `week` window, so the tool schema
offers only `day`/`month`/`year` there and a `week` request fails naming `freshness`. The narrowed
values live in each adapter's `controlValues`, which the tool builder reads.

Domain values are validated as bare hostnames before they reach a query string or a JSON body: a
scheme, path, wildcard, space, or operator syntax (`example.com OR site:evil.test`) is rejected. The
`site:`/`-site:` operators are appended to the search query, so they count toward every query limit
the provider enforces — Brave's 400-character and 50-word caps included. One search is still exactly
one provider request.

The matrix lives in one place per adapter: `supports: ReadonlySet<SearchControl>` (and, for a control
with a narrower value set, `controlValues`), which the tool builder reads to build the schema (and the
description's filter list) and the adapter reads to validate its own calls.

### Backend cost and failure behavior

| backend | what one search costs | notes |
| --- | --- | --- |
| Brave, Exa | per-query plan | keyed; a 429 is retried only because it was refused |
| SearXNG | free (self-hosted) | no key; requests are GETs, so connection failures and 429/5xx retry |
| Tavily | per credit/plan | `POST /search`, retried only on a 429 (`safe-post`); `max_results` 0–20 and no paging |
| Kagi | per-query price (see `kagi.com/api/pricing`) | API v1 `POST https://kagi.com/api/v1/search` with `Authorization: Bot <token>`; the deprecated v0 GET is not implemented |
| Firecrawl | per page/scrape | fetch/extract only |
| Obscura | free (local binary) | fetch/search through a local headless browser |

A result row whose URL is missing, invalid, not HTTP(S), or carries credentials is skipped, never
returned, and counted in `value.skipped` (absent when no row was skipped); the other rows are kept.
A response whose every row was skipped fails as "no results" (`ERR_PRISM_WEB_RESPONSE`, or
`ERR_OBSCURA_SEARCH_EMPTY` on Obscura), and an empty provider list is still an empty answer.

### Paging a page

`web_fetch` returns characters `offset` to `offset + max_chars` of the page, not the whole page: a
megabyte result exceeds most context windows before compaction can run. Its text content is

```text
Showing characters 0–32000 of 100000.
Call web_fetch again with offset=32000 for more.

# Example Domain …            (32 000 characters)
```

and its `value` is the document's citation fields plus `{ markdown, offset, totalChars, truncated,
nextOffset?, sourceTruncated }`. A slice ends on a paragraph break, else a line break, when one falls
in the last tenth of the window, and never splits a surrogate pair.

The native `obscura_fetch` pages the same way: it takes `offset` and `max_chars` (same default and
`fetch.maxChars` ceiling), its text starts with the same header naming `obscura_fetch`, and its
`value` is `{ url, dump, selector?, content, offset, end, totalChars, nextOffset?, truncated }`, where
`content` is the slice and `truncated` means the dump hit Obscura's output cap. It has no cache, so
each page runs Obscura again.

The page is kept in a session-scoped cache, so paging a page costs one fetch; see [Caching](#caching).
A page over the fetch limit is no longer an error: the head is kept and `sourceTruncated: true` says
the tail is missing. Only a response over the transport's `maxResponseBytes` read cap fails.

With the `native` backend (the default) the page is read directly by this package, without a key:
`pinnedFetch`'s DNS pinning and SSRF check are applied to every hop, redirects are followed by hand
(up to 5, hard 10), and no cookies are stored or sent. HTML is reduced to its article body with
Readability and converted to Markdown (headings, fenced code, absolute links). Other text and PDF are
read too: see [What native fetch reads](#what-native-fetch-reads). Anything else fails with
`ERR_PRISM_WEB_CONTENT_TYPE` before its body is downloaded. The citation URL is the final URL and `value.redirects` lists the
hops. A final answer that is not 2xx is an error, not a page: `ERR_PRISM_WEB_HTTP_STATUS` with a
message naming only the status and origin (the error page is never read), so a RAG source or any
other `web.fetch` consumer fails instead of ingesting a 404 page; a returned page carries
`value.status`. Requests send `accept-encoding: gzip, deflate, br`, and a body in one of those
encodings is decoded as a stream with `limits.maxResponseBytes` applied to the decoded bytes (a
decompression bomb fails with `ERR_PRISM_WEB_LIMIT` at the cap). Any other `content-encoding`, a
stacked one such as `gzip, br`, or a body that does not decode fails with
`ERR_PRISM_WEB_CONTENT_ENCODING`. Conversion runs in a worker thread (at most two per agent, started on the first HTML page and
stopped after 30 s idle), so `linkedom`, `@mozilla/readability`, and `turndown` never load on the
caller's thread and a JSON-only host pays nothing for them. A page nested deeper than
`limits.maxHtmlDepth` or holding more than `limits.maxHtmlElements` tags skips the parser, and one
that runs past `limits.convertTimeoutMs` has its worker stopped: either way the page comes back as
plain text (tags removed, block tags as line breaks, entities decoded) with `value.conversion:
"text"` and `value.conversionReason` (`"depth"`, `"elements"`, `"timeout"` or `"worker_error"`).
Every converted page carries `conversion: "markdown"` or `"text"`.

### Several pages in one call

`web_fetch` takes `urls` instead of `url`, for example `{ "urls": ["https://a.example/x", "https://b.example/y"],
"max_chars": 20000 }`. A call names one of the two, and up to `fetch.maxBatchUrls` pages.

- `max_chars` is the total and is split evenly, so the call above returns at most 10 000 characters of each page. Without it
  the default for one page is split. It must allow at least 2 characters per URL. Headings, titles and error lines come on top.
- Every page starts at its beginning. `prompt`, and an `offset` other than 0, are refused. To read on in one page, call again
  with its `url` and its `nextOffset`.
- URLs of the same page share one fetch. `refresh: true` applies to all of them.
- A page that fails is an item with an `error`, and the others are still returned. The call fails when no page could be read,
  and when it is aborted. An `egress` refusal is such an item error, and nothing is requested for it.

The `value` has one item per URL, in the order they were given:

```ts
{ items: [
  { url, finalUrl?, title?, slice: { markdown, offset, end, totalChars, truncated }, nextOffset?, sourceTruncated?,
    cached?, cachedAgeMs?, revalidated? },
  { url, error: { code, message } },
] }
```

`url` is the URL as it was asked for; `finalUrl` is there when the page came from another one. An error has this package's
own code and message; any other error is only reported as failed. In the text each item starts with a line
`=== web_fetch item 1 of 2: <url> ===`, all inside the one untrusted envelope. A page cannot write such a line itself:
"web_fetch item" in page text is shown as "web-fetch item". `value` keeps the page as it is.

| Knob | Raising it |
| --- | --- |
| `fetch.maxBatchUrls` (5) | One call can make more requests, and each page gets a smaller share of `max_chars`. The text returned does not grow. Above 8, also set `cache`: without it only 8 pages are kept, so reading on in an earlier one fetches it again. |
| `fetch.batchConcurrency` (3) | A batch finishes sooner, with more connections open at once, possibly to one site. With Obscura each fetch is a browser process of its own. It limits one call: several calls at the same time add up. |

### Caching

Pages are kept per session, tenant and canonical URL, in process memory only, and are dropped when the session closes. One
session never reads another session's page. Without `cache` there is a small memo for paging: at most 8 pages, reused for 10
minutes, and the model does not see it. With `cache: { ttlSeconds }` a repeated fetch within that time makes no request,
returns `cached: true`, and says so in the text; `refresh: true` asks the site again.

**Revalidation (native backend).** When a page came with an `ETag` or `Last-Modified` header, a stale copy is not simply
fetched again. The next fetch sends the value back (`If-None-Match`, `If-Modified-Since`), and a `304` answer makes the kept
copy fresh again without a download. The result then has `cached: true, cachedAgeMs: 0, revalidated: true`. A changed page
replaces the copy. `refresh: true` also checks this way, so it costs a download only when the page changed. The memo does the
same, without the flags.

- The values go only to the exact URL that sent them. If the page now redirects elsewhere, it is fetched in full. Values over
  256 characters, or with anything but printable ASCII, are ignored.
- A page that is plain text only because its conversion took too long or failed (`conversionReason` `timeout` or
  `worker_error`) is downloaded and converted again, so `refresh: true` can repair it.
- When the check fails (network error, 5xx), the fetch fails. The stale copy is not returned in its place.
- To allow this, a stale copy with such a header stays in memory until `maxEntries` or `maxBytes` pushes it out or the session
  closes. A stale copy without one is dropped when it is asked for again.
- The other backends give no such values, so their stale pages are fetched in full.

**Searches.** With `cache.searchTtlSeconds` a repeated `web_search` in one session is answered from memory: `value.cached` is
`true` and the text ends with the age of the results. The same query (spacing aside), filters, `count`, backend and tenant
count as a repeat. The `egress` policy filters every answer, cached or not. Failed searches are not kept. The model has no
`refresh` argument here, so it cannot get newer results before the time is up.

| Knob | Raising it |
| --- | --- |
| `cache.ttlSeconds` | Fewer requests, and pages that may be out of date for longer. |
| `cache.searchTtlSeconds` | Fewer paid searches, and results that may be out of date for longer. Unset, every search is a request. |
| `cache.maxEntries` (64), `cache.maxBytes` (16 MiB) | Pages and searches share both. More memory for the agent process, and fewer repeated requests. The entry that was used least recently goes first. |

A `FetchCache` of your own may leave out `readAny`, `readSearch` and `writeSearch`. It then works as before: stale pages are
fetched in full and searches are not cached.

### robots.txt

By default `web_fetch` does not read robots.txt: it reads a page that a person asked about. With `fetch.robots: "respect"` the
native backend reads `<origin>/robots.txt` before the first request to an origin and obeys it (RFC 9309). This covers
`web_fetch`, also with `urls`, the `web.fetch` service, checks of cached pages, and every redirect hop. A page still in the
session cache is served without a check. The other fetch backends do not support it; setup then writes a `warn` note.

- **Name.** Rules for `Prism-Web-Fetch` count, else those for `Prism`, else those for `*`. With `fetch.userAgent` it is the
  first word of your value (`MyBot` for `MyBot/1.0 (+https://…)`), else `*`. Upper and lower case are the same.
- **Match.** The longest matching rule wins, and `Allow` wins a tie. `*` and a final `$` work. The query is part of the path.
- **Refusal.** A disallowed page fails with `ERR_PRISM_WEB_ROBOTS` and `robots.txt disallows <path>` before it is requested.
- **No file.** A 4xx answer allows everything. A 5xx, a network error, a timeout (10 s, or half of `limits.timeoutMs` when that
  is less), more than 2 redirects, or a redirect to another host refuses the whole origin until `robotsTtlSeconds` have passed.
  Only `www.` may differ in a redirect.
- **`Crawl-delay`.** Requests to one origin start at least that many seconds apart, for all sessions of the agent together. A
  page that would have to wait longer than its remaining time fails at once with `crawl delay exceeds the request timeout`.
- **Bounds.** The first 512 KiB and 10,000 rules of a file count, and files of 100 origins are kept in memory. A URL that needs
  more than about 10 ms of matching is refused, which takes thousands of rules with `*` together with a very long path.

The robots.txt request has the same address and `egress` checks as a page. The file is shared by all sessions, except where a
tenant's requests go through a proxy: each such tenant reads its own copy, so that one tenant's proxy or credential never
decides for another. `Crawl-delay` turns are always shared, because the site counts requests and not tenants.

| Knob | Raising it |
| --- | --- |
| `fetch.robots: "respect"` | One more request per origin and `robotsTtlSeconds`, and waits where a site sets `Crawl-delay`. Some pages are refused. |
| `fetch.robotsTtlSeconds` (3600) | Fewer robots.txt requests. A changed file is noticed later, and an origin whose file could not be read stays refused for longer. |
| `fetch.maxCrawlDelayMs` (10 000) | More polite to slow sites, and slower. A `urls` call to one such site can run into `limits.timeoutMs`. |

### Crawling a site

`web_crawl` tells the model which pages a site has. It is registered with `fetch.crawl` and the native fetch backend:

```jsonc
{ "backend": "native", "fetch": { "crawl": { "maxPages": 20, "maxDepth": 2, "concurrency": 2 } } }
```

| Argument | Default | Meaning |
| --- | --- | --- |
| `url` | required | The page to start at. It is always read first. |
| `maxPages` | the configured one | Pages to request, at most the configured number. |
| `pathPrefix` | `/` | Only this path and what is below it. `/guide` and `/guide/` mean the same: `/guide` and `/guide/x`, never `/guidebook`. `url` must be inside it. |
| `useSitemap` | `true` | `false` follows links even when there is a sitemap. |

The other pages come from the sitemap: the same-origin `Sitemap:` lines of robots.txt, else `/sitemap.xml`. Without a usable one, the
crawl follows links from page to page, breadth first, up to `maxDepth` links from the start. The `value` is

```ts
{ url, pages: [{ url, finalUrl?, title?, excerpt }], visited, skipped: [{ url, reason }], skippedMore?, truncated, stopped? }
```

- `excerpt` is the first 500 characters of the page. To read a page in full, the model calls `web_fetch` with its `url`. That
  makes no request, because crawled pages are in the session cache. Without `cache` config the memo grows by `maxPages` pages
  for this and still keeps them for 10 minutes. With `cache`, set `maxEntries` to at least `maxPages`.
- `visited` counts the pages that were asked for, also failed and cached ones.
- `truncated: true` means that the site can have more pages. `stopped` says why: `pages` (`maxPages`), `timeout`
  (`crawlTimeoutMs`), or `size` (more URLs, links or sitemaps than are kept). Pages deeper than `maxDepth` do not count.
- An abort fails the call, like any tool. When the time is up, the open requests are stopped and the result has what was read.

**What it never does.** It obeys robots.txt and `Crawl-delay` whatever `fetch.robots` says, also for pages in the cache and
for every redirect that led to them. It does not follow `rel="nofollow"` links, or any link of a page with
`<meta name="robots" content="nofollow">` (the `X-Robots-Tag` header is not read). It stays on the exact origin of `url`: a link elsewhere is ignored, and a page that
redirects elsewhere or out of `pathPrefix` is skipped before the target is requested.

**Bounds.** At most 1,000 URLs wait (or ten per page of `maxPages`, when that is more), 1,000 links per page (of the first
10,000), 50 skipped URLs (`skippedMore` counts the rest), and 4 sitemap files of 4 MiB each. An index is followed one level down. A sitemap with a
DOCTYPE or its own entities is refused, and gzip files (`.xml.gz`) are not read. A sitemap that is not used is in `skipped`,
unless it just does not exist.

**Time.** All sitemap files together get at most half of `crawlTimeoutMs`; after that the crawl goes on with what they gave, or with links,
and `stopped` has `timeout`. Links are read in the HTML worker under `limits.convertTimeoutMs`. When that fails, the links of the
page are not known and `stopped` has `size`.

| Knob | Raising it |
| --- | --- |
| `fetch.crawl.maxPages` (20) | More requests per call, plus robots.txt and up to 4 sitemap files, and a longer result: up to about 700 characters and a URL per page. |
| `fetch.crawl.maxDepth` (2) | Reaches pages further from the start, which `maxPages` often cuts off first. |
| `fetch.crawl.concurrency` (2) | Faster, with more load on one site. It changes nothing where a site sets `Crawl-delay`. |
| `fetch.crawlTimeoutMs` (120 000) | More pages from slow sites, while the model waits longer. |

### What native fetch reads

| `content-type` | Result |
| --- | --- |
| `text/html`, `application/xhtml+xml` | Markdown of the article body. |
| `application/json`, `text/json`, any `+json` | A fenced `json` block, pretty-printed up to 1 MiB. |
| `application/xml`, `text/xml`, any `application/*+xml` | A fenced `xml` block. |
| `application/javascript`, `application/ecmascript`, `application/x-ndjson`, `application/yaml`, `application/x-yaml`, `application/toml`, `application/sql`, `application/graphql`, and the same names under `text/`; `text/css`, `text/x-*` | A fenced block with the language as its tag. |
| Any other `text/*`, such as `text/plain`, `text/markdown` and `text/csv` | The text as it is. |
| `application/pdf` | The text of each page under `## Page N`, with the optional `pdf-parse` peer. |
| No type at all | PDF when the body starts with `%PDF-`; text when its first 8 KiB are valid UTF-8 without a NUL byte; otherwise refused. |
| Anything else, such as images, archives and `application/octet-stream` | `ERR_PRISM_WEB_CONTENT_TYPE`. |

Text is decoded with the charset of the `content-type` header, else as UTF-8; an unknown charset is
read as UTF-8. Only HTML may also declare a charset in a `<meta>` tag. The fence is longer than any run
of backticks in the text, so the text cannot close it, and it is still closed when
`maxMarkdownBytes` cuts the text. A long block is paged like any page, so a later slice starts
inside the fence. `web.fetch` consumers get the same Markdown, fences included. The RAG loader indexes
it as Markdown, and so does wiki `url` ingest.

**PDF.** Install the optional peer to read PDF: `bun add pdf-parse` (version 2). Without it a PDF fails
with "install pdf-parse to read PDF", and setup writes one `info` note when the native backend is in
use. The peer loads on the first PDF, in a worker thread that stops after 30 s idle. `title` comes from
the PDF's own metadata.

Only the text layer is read: there is no OCR, and no script in the PDF runs. The fetch fails with
`ERR_PRISM_WEB_CONTENT_TYPE` and the reason when the PDF needs a password, is damaged, has no text on any
page that was read (a scan), or takes too long.

| Limit | Default | Raising it |
| --- | --- | --- |
| `limits.maxResponseBytes` | 2 MiB | A larger PDF fails with `ERR_PRISM_WEB_LIMIT`, so raise this to read big reports. It applies to every native fetch and costs memory for each one that is running. |
| `limits.maxPdfPages` | 200 | Reads further into a long PDF, for more parse time. Pages past it are left out and `sourceTruncated: true` is set. |
| `limits.pdfTimeoutMs` | 20 000 | Gives a slow PDF more time, and a hostile one more memory (see [Security](#security)). It counts parsing only, inside `limits.timeoutMs` (60 000), which covers the whole fetch. |
| `limits.maxMarkdownBytes` | 1 MiB | Keeps more text. Reading stops there and `sourceTruncated: true` is set. |

One PDF is read at a time per agent; others wait, within their own `limits.timeoutMs`.

The Obscura backend's `web_fetch` reads one `markdown` dump through the configured binary: the
pre-check resolves and validates the requested URL, then Obscura fetches it, and **the citation is the
requested URL** — `obscura fetch --dump` cannot report where it redirected (only its worker protocol
does), so a redirecting page is read at its final content under the original URL. Obscura's own
client re-validates every redirect hop for private addresses from 0.1.8, but the host `egress` policy is
checked on the requested URL only (see [Egress policy](#egress-policy)); on an older or unverified binary the package
registers no Obscura page path and `web_fetch` comes from the native backend instead (below).

Its `web_search` uses one replaceable HTML profile: `https://html.duckduckgo.com/html/?q=…` (the host
`duckduckgo.com/html/` only redirects there), where the profile's constant extraction expression
decodes each `result__a` through the `uddg` parameter of DuckDuckGo's `/l/` redirect and returns the
raw `href` for anything else, skipping `.result--ad` sponsored rows. A blocked page or a query with
no rows fails `web_search` with `ERR_OBSCURA_SEARCH_EMPTY` ("search returned no results; the search
page may have blocked automated access") instead of returning a silent empty list; rows whose decoded
target is not `http(s)` are dropped host-side by `citation()`. A custom `searchProfile` may return a
bare row array instead of `{ blocked, results }`; it is treated as unblocked.

When a fetch backend is configured the package also provides the `web.fetch` service:

```ts
interface WebFetchService {
  fetch(url: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<WebDocument>;
}
```

`maxBytes` lowers the Markdown kept and sets `sourceTruncated`; it is clamped to `maxMarkdownBytes`,
so the service bound is the only one a consumer (the wiki and RAG loaders) can tighten.


**Live-account status (0.17.0).** `web_crawl` was run once against public `https://example.com/` (1 page) and once against public `https://www.iana.org/` (3 pages, `robots.txt` read, truncated at `maxPages: 3`).

## Egress policy

`egress` is the policy object of `@arnilo/prism/net`. The fields and the order of the checks are described in
[host security](../../../docs/host-security.md#egress-policy). It is not the object that `createEgressPolicy` in
`@arnilo/prism-tools/coding` makes: that one holds the sandbox proxy's rules and has another shape.

```jsonc
{
  "backend": "native",
  "egress": {
    "allow": ["*.corp.example", "https://api.vendor.example"],
    "block": ["ads.corp.example"],
    "denyCidrs": ["93.184.216.0/24"],
    "proxies": {
      "default": { "url": "http://egress.corp:3128" },
      "byTenant": { "acme": { "url": "http://acme-egress.corp:3128", "auth": "keyring:acme-proxy" } }
    }
  }
}
```

Only the native backend opens the connection to the page itself. The others hand the URL to a service or a process:

| backend | hosts (`allow`, `block`) | address ranges | proxies |
| --- | --- | --- | --- |
| `native` | the requested URL and every redirect hop | every resolved address, and the connection is pinned to it | yes |
| `firecrawl` | the requested URL, then the final URL Firecrawl reports (`metadata.url`, or `sourceURL` when it reports none). `web_extract` asks for the source URLs under a policy and checks each one; a job that reports none fails closed | IP-literal URLs only, because Firecrawl resolves the name | no |
| `obscura` | the requested URL only. Obscura follows redirects in its own process and cannot say where it landed, so a permitted page that redirects to a blocked host is read. The `web_fetch` and `obscura_fetch` descriptions say so | `denyCidrs` on the requested host's resolved addresses. Private and loopback addresses stay closed, whatever `allowPrivate`, `allowCidrs` or `allowLoopback` say | no |

Use `native` when the policy matters. The API requests of the search backends and Firecrawl are not checked against
`allow` and use no proxy, because you chose those origins with `backend`. `fetch.prompt` sends page text to the model
provider, which the policy does not cover either.

**Loopback and private pages.** With `allowLoopback` the native backend reads `http:` and `https:` pages on loopback. Any
page can then also redirect there, so use it for development only. A private address needs `allowPrivate` or an
`allowCidrs` range, and `https:`.

**Proxies.** `egress.proxies` applies to native page fetches. The proxy is chosen by the session's
`ownership.tenantId`: the tenant's entry, else `default`, else no proxy. Set `default` if nothing may leave directly. All
hops of one fetch use the same proxy. `auth` is an `env:` or `keyring:` ref whose value is `user:password`; a ref that does
not resolve fails the fetch. The `web.fetch` service (RAG and wiki ingestion) has no session, so it uses `default`. When
`proxies` is set with a backend that does not use them, setup writes a `warn` status note that names the backend. Cached
pages are kept per tenant.

## Audit events

Every page that a tool call asks a backend for leaves one entry, also when the fetch failed or was stopped. The package emits it as a
`web.fetch` package event when the call settles, so the run ledger records it with the session's tenant and user. A
successful call has the same entries in its result's `metadata.webEgress`, which the model does not read.

```json
{ "type": "package.event", "package": "@arnilo/prism-tools/web", "name": "web.fetch",
  "data": { "backend": "native", "url": "https://docs.example/a", "finalUrl": "https://docs.example/a/",
            "redirects": ["https://docs.example/a/"], "status": 200, "bytes": 18234, "contentType": "text/html",
            "sha256": "…", "cached": false, "at": "2026-12-24T10:00:00.000Z" } }
```

| Field | Meaning |
| --- | --- |
| `url` | The URL the tool was asked for. |
| `finalUrl` | The last URL that was requested. Absent for Obscura and `web_extract`, which cannot say. |
| `redirects` | Redirect targets in order (native only). When a hop was refused, it is the last one here and was not requested. |
| `status` | The last HTTP status (native only). `304` for a page that was checked and had not changed. |
| `bytes`, `sha256` | Size and hash of the body. Native: the bytes read, after content decoding. Hosted backends: the returned text. `obscura_scrape`: the page's row as JSON. `web_extract` has neither, because one answer covers all pages. After a `304` they are those of the kept page, since no body was sent. |
| `contentType` | The type of the body (native only). |
| `cached` | True when this call sent no request of its own: the page came from the session cache, from the paging memo, or from a fetch that another call had started. |
| `revalidated` | True when the site confirmed that the cached page has not changed. A request was sent, so `cached` is false. |
| `error` | The error code of a failed fetch. No answer was read if there is no `status`; the address may also have been refused before anything was sent. |

- `web_search` leaves no entry, since it opens no result page. A URL that `egress` refuses before a backend sees it leaves
  none either: the failed tool call is the record. In a `urls` call the other pages can succeed, so there the refusal is an entry
  with `error: "ERR_PRISM_WEB_DOMAIN"`. A `urls` call has one entry per page.
- With `fetch.robots: "respect"` the call that reads a robots.txt has an entry for it, and a page that it refuses has one with
  `error: "ERR_PRISM_WEB_ROBOTS"`. `web_crawl` has one entry per page it asked for, per sitemap, and for robots.txt (`cached`
  when the agent had it). A page it left out because of robots.txt is in the result's `skipped` only.
- Fetches through the `web.fetch` service have no tool call, so they are not in the ledger.
- Recorded URLs have no user info and no fragment, and lose query parameters with a credential-like name (`token`, `key`,
  `sig`, `code`, `password`, `X-Amz-Signature` and similar). A secret in the path or under another name stays. URLs are
  cut at 2,048 characters. No page content is recorded.

## Capabilities

`credentials` — setup resolves the configured `apiKey` (and `fetch.apiKey`) through the credentials
slot. A resolved secret joins the agent's secret set, so it is redacted from events, notes, logs,
errors, and `inspect()` from then on. The `auth` ref of a proxy is resolved for each fetch instead, with the
tool call as the caller, so a credentials slot sees the session and principal it is for.

`models` — declared always because capabilities are static, but `prism.models.client` is only called
when `fetch.prompt` is configured. That call runs with no session or run identity, so its usage is
**outside the run's budget**: it is reported on the tool value (`value.usage`) and in neither the
run's totals nor `RunResult`. Each `prompt` use is exactly one model call; without `fetch.prompt`
the package makes none.

## Cost, security, and failure behavior

- Provider credentials never enter tool schemas, results, prompts, telemetry, URLs, or errors. Only
  refs are accepted in config; a literal fails validation.
- The `prompt` path is a trust boundary: the page is untrusted input to a host-chosen model, the
  request has no tools, and the answer is still marked untrusted because page text can shape it.
  Page instructions cannot add a tool or a permission; at most they can mislead the answer.
- Firecrawl fetches are SSRF-checked with `assertSsrfAllowedUrl` before the request. The 0.12
  pinned-fetch and SSRF limits are unchanged.
- **`egress` is the host's permission, independent of model arguments.** `web_search` rows whose URL is
  not permitted are dropped before rendering and counted in `value.filtered` (the description says results
  are limited when `allow` is set, without listing the hosts). `web_fetch`, `web_extract`, `obscura_fetch`,
  `obscura_scrape` and the `web.fetch` service refuse such a URL with `ERR_PRISM_WEB_DOMAIN`, which names the
  host and the rule. What is covered depends on the backend: see [Egress policy](#egress-policy).
- Native fetches use the kernel's DNS-pinned request on every hop: one resolve, every candidate
  private-checked, and the socket pinned to the validated address, so a redirect cannot re-resolve
  into a private network. Plaintext `http:` is refused, except for a loopback host with
  `egress.allowLoopback`. Response bodies are bounded by `maxResponseBytes`, and scripts never run. Fetched HTML is never written to
  disk.
- **A hostile page cannot stall the process.** HTML-to-Markdown conversion is superlinear in
  nesting (Readability) and slow on long flat pages (turndown): 1,000 nested `<div>`s once took 37 s
  on the event loop. A linear pre-scan sends deep or huge pages straight to the plain-text fallback,
  and every other page converts in a worker with a `convertTimeoutMs` deadline, so a page costs at
  most that much of one worker thread. The caller's abort stops the worker and rejects. The fallback
  runs no scripts, drops `<script>`/`<style>` bodies, and keeps no link targets. Workers get an empty
  environment, and no page text crosses back in an error.
- **A hostile PDF cannot stall the process either.** PDF is parsed only in a worker, which is terminated at
  `pdfTimeoutMs`, on abort and when the agent is disposed. Memory has no fixed bound: a few KiB of PDF can
  inflate to gigabytes and Bun does not limit a worker's memory, so the deadline is what stops the growth
  (about 1.2 GB in 12 s was measured). One PDF is parsed at a time, so several cannot add up. On a small
  host, lower `pdfTimeoutMs`, or leave the peer out to read no PDF at all.
- Obscura search rows are untrusted: the decoded `uddg` target is re-validated host-side, so a link
  to `javascript:` or another scheme is dropped rather than rendered or fetched.
- Obscura fetches and scrapes pre-resolve the target hostname through the kernel's `defaultResolver`
  and reject any private, loopback, link-local, or metadata address via `assertSsrfAllowedUrl` on each
  address (`ERR_OBSCURA_SSRF`). This adds exactly one DNS resolution per fetch operation — and it
  covers only the **first** URL: the rest happens inside the Obscura process.
- **Redirects and private addresses.** Obscura follows redirects itself and, from **0.1.8**, every
  `Location` is validated and re-resolved through its own `SsrfGuardResolver`, so a redirect to a
  public-looking name that resolves to a private or metadata address is refused by the binary. Prism
  therefore probes `obscura --version` once at setup: a parsed version of at least 0.1.8 keeps the
  browser-backed `web_fetch` and the native `obscura_fetch`/`obscura_scrape`; an older version, a
  source build (`0.2.5-dev+<sha>`), an unparseable output, or a failing probe registers `web_search`
  only, serves `web_fetch` and the `web.fetch` service from the native backend (which re-checks every
  hop), and writes one `warn` status note naming the probed version. Prism never passes
  `--allow-private-network`, and the child env is only `PATH` plus the configured values, so
  `OBSCURA_ALLOW_PRIVATE_NETWORK` and `OBSCURA_PROXY` from the host are not inherited.
- **Obscura processes.** `runObscuraCli` validates its limits and argv before it spawns, runs the
  binary in its own process group on POSIX, and kills the whole group on timeout or abort, so
  Obscura's workers do not outlive the call. The URL handed to the binary is the parsed, normalised
  `href` that was checked. `obscura_fetch` passes `--selector=<value>` and `obscura_scrape`
  `--eval=<value>` in the joined form, so a value starting with `-` is never read as a flag.
  `connectObscuraCdp` validates its endpoint (explicit, or derived from `--host`/`--port`) before
  spawning `obscura serve`; a refused endpoint spawns nothing, and a failure after the spawn stops the
  owned server. IPv6 loopback works: `ws://[::1]:9222` is accepted and `--host ::1` derives that
  endpoint. A spawn failure during startup is reported as `ERR_OBSCURA_SPAWN` at once, not as a start
  timeout.
- Subresource loads made by the Obscura browser are **not** restricted by Prism; Obscura's own client
  resolves and validates them, and the binary is never told to allow the private network. For full
  network isolation in enterprise deployments, put the binary behind an egress proxy or in an
  isolated network container — the contained-proxy pattern `@arnilo/prism-tools/browser` requires.
- Registration performs no network request. Importing the package loads neither `playwright-core`
  nor `@arnilo/prism-extensions/mcp`; the Obscura MCP bridge is imported dynamically only when its surface is
  used.
- Missing key/binary is a status note and an inert package, never a throw.
- **Parallel calls wait, they do not fail.** `maxConcurrency` (default 4, hard 16) caps requests in
  flight; further calls queue up to `maxQueued` (default 64, hard 256) and then fail with
  `ERR_PRISM_WEB_LIMIT` `Web operation queue is full`. A waiting call is still bounded by
  `timeoutMs` and by the caller's signal — an aborted waiter leaves the queue, takes no slot, and
  makes no request.
- **Retries follow billing, not the HTTP verb.** Each request names a retry mode: `idempotent` (GETs
  — retry a connection failure and any 429/5xx), `safe-post` (Exa search, Firecrawl `/v2/scrape` —
  retry a connection failure and a 429, never a 5xx, since the provider may already have done the
  work) or `never` (Firecrawl `/v2/extract` job creation — a paid job is never submitted twice).
  Backoff is exponential, and a `Retry-After` header — delay-seconds or an HTTP date — is honored,
  with a date in the past meaning "retry now"; every delay stays capped by `maxRateLimitDelayMs`.

## Example

```ts
import { createAgent } from "@arnilo/prism";
import toolsWeb from "@arnilo/prism-tools/web";

const agent = await createAgent({
  model,
  packages: [
    toolsWeb({
      backend: "brave",
      apiKey: "env:BRAVE_API_KEY",
      fetch: { backend: "firecrawl", apiKey: "env:FIRECRAWL_API_KEY" },
    }),
  ],
});
```

The 0.12 factory names (`createBraveSearch`, `createExaSearch`, `createFirecrawlFetch`,
`createFirecrawlExtractor`, `createWebTools`, `createObscuraWebTools`, `connectObscuraCdp`,
`createObscuraMcpTools`, and the limits/normalize helpers) stay exported for hosts that build tool
lists by hand.

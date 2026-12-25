# Phase 22 Part J — web and browser: keyboard and history actions, a remote CDP browser, PDF and text fetch, batch fetch, revalidation, and a polite crawl

## Objectives

- Give `browser_act` the actions a model needs to finish ordinary forms and flows: `press` (a key or chord on a target or the page), `hover`, `back`, `forward` and `close_page`. Today the action set (`packages/tools/browser/src/tools.ts:42-60`) has none of them, so a form with no submit button cannot be submitted.
- Let the browser package attach to a remote browser over CDP from package config instead of always launching local Chromium (`browser/src/index.ts:82-102` calls `chromium.launch`); `connectObscuraCdp` (`packages/tools/web/src/obscura/cdp.ts`) shows the pattern.
- Let screenshots be JPEG and smaller: capture is PNG only (`browser/src/screenshot.ts:65-70`) with a 10 MB default cap (`browser/src/limits.ts:32`), above common provider image limits.
- Read more of the web with native fetch: `text/*`, `+json`, `+xml`, `application/javascript` and similar types are refused today (`web/src/native/fetch.ts:25-26`, `:69-79`), and so is PDF.
- Fetch several URLs in one `web_fetch` call with bounded parallelism; one URL per call today (`web/src/tools.ts:65-110`).
- Revalidate a stale cached page with `ETag`/`Last-Modified` instead of fetching it again, and cache search results per session (`web/src/cache.ts` caches fetched pages only, by TTL).
- Add an opt-in robots.txt and crawl-delay policy for native fetch, and a bounded `web_crawl` tool over a sitemap or same-site links on top of it.

## Expected Outcome

- `browser_act { action: "press", key: "Enter", target? }`, `{ action: "hover", target }`, `{ action: "back" }`, `{ action: "forward" }` and `{ action: "close_page", pageId? }` work under the same queue, budgets, egress checks and side-effect hook as the existing actions.
- `toolsBrowser({ remote: { endpoint: "wss://browser.vendor.example/…", headers: { Authorization: { ref: "env:BROWSER_TOKEN" } } } })` connects with `chromium.connectOverCDP` and launches nothing; a dropped connection is reconnected on the next `browser_open`.
- `browser_act { action: "screenshot", format: "jpeg", quality: 70, maxWidth: 1280 }` returns a JPEG scaled to at most 1,280 CSS pixels wide, and an over-cap capture is retried smaller before it is refused.
- Native fetch reads any `text/*`, `application/*+json`, `application/*+xml`, `application/javascript`, `application/x-ndjson`, `application/yaml`, and PDF (text extracted through the optional `pdf-parse` peer, off the event loop).
- `web_fetch { urls: [...] }` fetches up to `fetch.maxBatchUrls` (default 5) URLs, `fetch.batchConcurrency` (default 3) at a time, and returns one item per URL with its own slice or error.
- A cached page past its TTL that has an `ETag` or `Last-Modified` is revalidated with a conditional request; a `304` refreshes the entry without a body download. With `cache.searchTtlSeconds`, a repeated `web_search` in one session is answered from the cache.
- `fetch.robots: "respect"` makes native fetch read and honour `robots.txt` (`Disallow`/`Allow` for its user agent or `*`, and `Crawl-delay`); the default stays `"ignore"`. `web_crawl` (registered only with `fetch.crawl` config) always respects robots.txt and visits at most `maxPages` same-site pages.

This plan implements roadmap **Phase 22 Part J** (entry written by plan 268 Task 2; Phase 22 is not in `roadmap.md` until that task lands). Released after 0.15.0; no version bump or publish. It changes the `@arnilo/prism-tools/browser` and `@arnilo/prism-tools/web` subpaths (actions, config fields, a tool argument, a new tool, adapter options) and adds no kernel contract and creates or moves no package, so **there is no phase review task**. It runs after plans 250 and 264 and builds on them: plan 250 Task 3 (every redirect hop and the final URL checked), Task 5 (errored untrusted results stay in the envelope), Task 6 (contexts keyed by session; `closeSession`/`BrowserSession`; `idleSessionTtlMs`), Task 7 (`withDeadline` on the action queue), Task 8 (`directEgress`), Task 9 (HTML conversion in a worker); plan 264 Task 4 (relaunch a crashed browser; abort on `wait` and navigation), Task 7 (native fetch fails non-2xx with `ERR_PRISM_WEB_HTTP_STATUS` and decodes gzip/deflate/br), Task 10 (fetch-cache in-flight dedupe and `maxBytes` in the key), Task 11 (`browser_act` per-action field table, `ACTION_FIELDS`), Task 12 (manager split into session registry, action queue, page registry), Task 13 (one `web_fetch` for every backend). Plan 274 Task 15 replaces web `domains` and browser `allowOrigins` with one `egress` policy and Task 17 adds audit metadata per fetch and navigation; tasks here call "the egress check" and add the new paths (batch items, `back`/`forward`, crawl pages) to Task 17's metadata, whichever of 274 or 277 lands second updating the other's paths. Each task names the lines it expects those plans to have moved. The tools-web feature bullet "One egress policy object", "Audit capture" and "Session-scoped browser with host `storageState`" are plan 274's.

Not planned here: idle TTL on session contexts (REPORT §7.3 browser row) — plan 250 Task 6 adds `idleSessionTtlMs` (default 30 minutes), so the brief's "if 250 did not add it" condition is not met; proxy-free local mode is plan 250 Task 8 (`directEgress`).

Owner decisions this plan needs: (1) Task 4's default for `fetch.robots` (`"ignore"` proposed: `web_fetch` acts on a person's request; `web_crawl` always respects); (2) Task 6's batch defaults (`maxBatchUrls` 5, `batchConcurrency` 3); (3) Task 2's rule that a remote CDP endpoint outside loopback needs `wss:`/`https:` and an explicit `remote.allowRemote: true`, mirroring `validateObscuraEndpoint`.

Cost knobs: Task 6 adds up to `maxBatchUrls` requests per call (default 5, at most 3 at once) and the result size grows with the URL count; the per-item slice is `max_chars ÷ count`, so one batch call returns no more text than one fetch. Task 7's revalidation makes one conditional request per stale page instead of a full one; `cache.searchTtlSeconds` (off by default) keeps search results per session in memory. Task 8's `robots: "respect"` adds one `robots.txt` request per origin per `robotsTtlSeconds` (default 3,600) and may wait `Crawl-delay` seconds between requests to one origin (capped by `maxCrawlDelayMs`, default 10,000). Task 9's `web_crawl` makes up to `maxPages` requests per call (default 20). Task 3's JPEG and downscale reduce image tokens; the retry on an over-cap capture costs at most two extra captures. Each knob's trade-off goes in the web or browser README.

## Tasks

- [x] Task 1: `browser_act` gains `press`, `hover`, `back`, `forward` and `close_page`
  - Notes (executed 2026-12-24): `press`, `hover`, `back`, `forward` and `close_page` are rows of `ACTION_FIELDS`. New internal modules: `press-keys.ts` (key check and clipboard rule), `held-keys.ts`, `history.ts` (reads the history over CDP). `navigate`, `back` and `forward` share one `load()` in `manager.ts`.
    - `back`/`forward` check the destination before the page moves (CDP), ask the host hook, and check the final URL again. They wait for "commit" and then for the document, because a page from a remote Chromium's back/forward cache never fires `domcontentloaded`.
    - The review found, and a fix with a test followed for: a chord that timed out kept its modifier held, so a later `v` pasted; a key was sent although the call was aborted while the host hook decided. The abort check now covers every action.
    - Changed for all actions: a closed page takes its dialog with it, and the page used last becomes active (before: the oldest).
    - Tests: `keys-history-pages.test.ts` (new) and live cases. The bundled skill does not list actions, so it is unchanged.
  - Acceptance Criteria:
    - Functional:
      - `press { key, target? }`: `key` is a Playwright key or chord (`Enter`, `Tab`, `Escape`, `ArrowDown`, `Control+A`, `Shift+Tab`), at most 64 characters, each `+`-separated part a known key name or one printable ASCII character (Playwright's layout has no key for others); chords that copy, cut or paste are refused with `ERR_PRISM_BROWSER_POLICY`, because all contexts of a browser share one clipboard; with `target` it calls `locator.press(key)`, without it `page.keyboard.press(key)` on the active page. An invalid key fails with `ERR_PRISM_BROWSER_INPUT` before queueing.
      - `hover { target }`: `locator.hover()`.
      - `back` and `forward`: `page.goBack()`/`page.goForward()` with the navigation timeout; when there is no history entry the result says `no history entry` and nothing changes. The resulting URL goes through the egress check (plan 250 Task 3's final-URL check) like a navigation, and a denied destination returns an error and no page content.
      - `close_page { pageId? }`: closes the named page (default the active one); the last open page of a session cannot be closed (use `browser_close`); the active page moves to the most recently used remaining page.
      - `press` (any key), `back` and `forward` count as possibly navigating actions: they charge the action budget, pass the side-effect hook (`maybeSideEffect`, as `navigate` does in `actions/navigate.ts:18-20`) with `{ key }` or `{ direction }`, and return the new URL and page list like `click` (which returns no snapshot). `hover` and `close_page` charge the budget and are not side effects.
      - Each action is a row in plan 264 Task 11's `ACTION_FIELDS` table (required and optional fields), so the tool description and pre-queue validation pick them up.
      - The structural Playwright types gain `PlaywrightLocator.press`, `PlaywrightLocator.hover`, `PlaywrightPage.keyboard.press`, `PlaywrightPage.goBack`, `PlaywrightPage.goForward` (`browser/src/types.ts:113-200`), and the fake Playwright (`browser/src/__tests__/fake-playwright.ts`) implements them.
    - Performance: Each action is one Playwright call under the action queue's deadline (plan 250 Task 7).
    - Code Quality: New handlers in `actions/locator.ts` (press, hover), `actions/navigate.ts` (back, forward) and `actions/select_page.ts` (close_page); no new dispatch path.
    - Security: `back`/`forward` cannot reach a URL the egress policy denies; `press` cannot type secrets (plan 274 Task 18's vault fill is the only secret path).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/tools.ts:40-300` (action names, schema, coercion), `actions/{index,locator,navigate,select_page}.ts`, `types.ts:113-200`, `__tests__/fake-playwright.ts`
      - Playwright 1.63 `Locator.press` (supported key names), `Locator.hover`, `Page.goBack`/`goForward` (return `null` when there is no entry), `Keyboard.press` (via `npx ctx7@latest docs /microsoft/playwright/v1.63.0`, 2026-12-05)
      - plans 250 (Tasks 3, 7) and 264 (Task 11)
    - Options Considered:
      - Submit forms with `browser_evaluate("form.submit()")` — rejected: `browser_evaluate` needs CDP and the `execute` effect, and skips the page's submit handlers.
      - Free-form `keys` strings with modifiers in any syntax — rejected: Playwright's chord syntax is exact and checkable before queueing.
    - Chosen Approach:
      - Five actions as table rows over the existing queue and checks.
    - API Notes and Examples:
      ```ts
      // browser_act { action: "fill", target: "#search", text: "quarterly report" }
      // browser_act { action: "press", target: "#search", key: "Enter" }
      // browser_act { action: "back" } -> URL and page list, or "no history entry"
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/{tools,types}.ts`, `packages/tools/browser/src/actions/{index,locator,navigate,select_page,types}.ts` (or the modules plan 264 Task 12 creates)
      - `packages/tools/browser/src/__tests__/fake-playwright.ts`, `browser.test.ts` (new cases), `live.test.ts` (a form-without-submit page under `PRISM_TEST_PLAYWRIGHT=1`)
      - `packages/tools/browser/skills/*/SKILL.md` (tentative: if the browser skill lists actions)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-browser.txt` (`bun scripts/release.mjs gate --update-baseline`; additive)
      - `packages/hosts/host-builder/data/api.json` (regenerate)
      - `packages/tools/browser/README.md`, `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 browser row ("`press`, `hover` and `back` actions (a form with no submit button cannot be submitted today)"); tools-web feature "Keyboard and navigation actions (`press`, `hover`, `back`, `close_page`)"
  - Test Cases to Write:
    - `press_enter_submits_a_form_without_a_button` (live, and a fake twin that records `press("Enter")`). Fails today: `press` is not an action.
    - `invalid_key_is_refused_before_queueing`.
    - `hover_calls_locator_hover`.
    - `back_to_a_denied_origin_returns_no_content`: history holds an allowed page then a page whose `back` target the egress policy now denies (fake: policy changed between steps).
    - `back_without_history_says_so`.
    - `close_page_moves_the_active_page_and_keeps_the_last_one`.
    - `press_and_back_pass_the_side_effect_hook`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — five actions
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: action table
      - `packages/tools/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 2: A remote CDP browser from package config
  - Notes (executed 2026-12-24): `remote.ts` (new) holds the endpoint rule, the ref resolving and the connection; `index.ts` has one `acquireBrowser`. New type `ToolsBrowserRemoteConfig`. `headless` lost its schema default (still `true` in code), so that a conflict with `remote` can be seen.
    - For `http(s):` endpoints the package reads `/json/version` itself, without redirects and only on the endpoint's own host. Playwright 1.63 follows redirects there and sends `Authorization` along (seen live).
    - `quarantine` is refused with an endpoint outside loopback, because the browser writes downloads to its own disk.
    - Tested against a Chromium that the live test starts itself. No vendor's hosted browser was tested. Owner decision 3 was implemented as proposed.
  - Acceptance Criteria:
    - Functional:
      - `ToolsBrowserConfig` gains `remote?: { endpoint: string; headers?: Record<string, { ref: string; prefix?: string }>; timeoutMs?: number; allowRemote?: boolean }`. With `remote`, setup imports `playwright-core` and calls `chromium.connectOverCDP(endpoint, { headers, timeout })` instead of `chromium.launch` (`browser/src/index.ts:82-102`); `headless`, `executablePath` and `channel` with `remote` fail setup with `config_invalid` naming the conflict. A first connection that fails writes a `warn` note and registers no tools, like a failed launch.
      - Endpoint validation follows `validateObscuraEndpoint` (`web/src/obscura/cdp.ts`): `ws:`, `wss:`, `http:`, `https:` only, no userinfo; a non-loopback endpoint needs `allowRemote: true` and `wss:` or `https:`. The browser subpath copies the rule (it cannot import the web subpath at runtime) into `browser/src/remote.ts`; the two are compared by a shared test table.
      - Header values are refs resolved through `prism.credentials` at connect; the package declares `credentials` only when `remote.headers` is set or `remote.endpoint` is a ref (`capabilitiesFor`).
      - Contexts are created with `browser.newContext(...)` on the connected browser as today (plan 250 Task 6), never the remote's default context, so sessions stay isolated. Egress checks (route handler, plan 250 Tasks 3–4) apply as for a local browser; the contained-proxy attestation or `directEgress` rule is unchanged, and the README says the remote vendor's network is the browser's network.
      - On `disconnected`, the manager marks the browser gone; the next `browser_open` reconnects once (plan 264 Task 4's relaunch path), and a failed reconnect returns `ERR_PRISM_BROWSER` "remote browser unavailable" without the endpoint's query string.
      - `prism.onDispose` closes the Playwright connection (`browser.close()`), which does not stop a remote browser the package did not start.
    - Performance: One connect at setup; reconnect only after a drop.
    - Code Quality: Launch and connect share one `acquireBrowser(config)` in `index.ts`; the manager is unchanged.
    - Security: Auth headers are refs and redacted; a remote endpoint is opt-in and encrypted; a literal endpoint with a query string is refused, because `agent.inspect()` shows the config; `endpoint` may be an `env:`/`keyring:` ref to the whole URL, which is masked everywhere.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/{index,config,manager}.ts`; `packages/tools/web/src/obscura/cdp.ts` (endpoint validation, `connectOverCDP`)
      - Playwright 1.63 `BrowserType.connectOverCDP(endpointURL, { headers, timeout, isLocal })` and `browser.contexts()` (ctx7, 2026-12-05)
      - plan 264 Task 4 (relaunch), plan 250 Tasks 3–4, 6, 8
    - Options Considered:
      - `chromium.connect` (Playwright protocol) — rejected for this task: hosted browsers commonly expose CDP; `connect` needs a Playwright server of the same version. A later option if asked.
      - Use the remote's default context — rejected: it is shared across sessions and may carry another user's state.
    - Chosen Approach:
      - Config-driven `connectOverCDP`, fresh context per session, ref-only headers.
    - API Notes and Examples:
      ```jsonc
      { "package": "@arnilo/prism-tools/browser", "config": { "remote": { "endpoint": "wss://browser.vendor.example/cdp", "allowRemote": true,
          "headers": { "Authorization": { "ref": "env:BROWSER_TOKEN", "prefix": "Bearer " } } }, "directEgress": true } }
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/{index,config}.ts`, `packages/tools/browser/src/remote.ts` (new), `manager.ts` (or plan 264 Task 12's `session-registry.ts`: the `disconnected` listener)
      - `packages/tools/browser/src/__tests__/remote.test.ts` (new; fake `connectOverCDP`), `live.test.ts` (connect to a locally launched Chromium's CDP port under `PRISM_TEST_PLAYWRIGHT=1`)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-browser.txt` (additive)
      - `packages/tools/browser/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 browser row ("a remote CDP backend in package config"); tools-web feature "Remote browser backend in package config (`cdpEndpoint` / `connectOverCDP`)"
  - Test Cases to Write:
    - `remote_config_connects_and_never_launches`: the fake `chromium.launch` is never called.
    - `remote_headers_are_resolved_refs_and_redacted`.
    - `non_loopback_endpoint_needs_allow_remote_and_tls`.
    - `remote_with_headless_fails_validation`.
    - `dropped_remote_reconnects_on_next_open`.
    - `sessions_get_fresh_contexts_not_the_default_one`.
    - `endpoint_validation_matches_obscura_table`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, a capability
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: Configuration (`remote`), Capabilities (`credentials` with headers), security note on the remote network
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: JPEG screenshots, a width limit, and a smaller retry before refusal
  - Notes (executed 2026-12-24): `screenshot.ts` rewritten, `image-size.ts` (new) reads PNG and JPEG sizes. New type `BrowserScreenshotOptions`, config `screenshot`.
    - The scale factor cannot be computed from the viewport: whether the device scale applies depends on the CDP session that set it. So a 4-pixel strip is captured and measured first; it does not count toward `maxScreenshots`.
    - The quality 60 step is skipped when the request was already a JPEG of 60 or lower. Every capture that returned bytes counts toward `maxScreenshots`, also one refused for its size.
  - Acceptance Criteria:
    - Functional:
      - The `screenshot` action takes `format?: "png" | "jpeg"`, `quality?: 1..100` (JPEG only) and `maxWidth?` (CSS pixels); config gains `screenshot: { format?, quality?, maxWidth? }` defaults (`"png"`, 80, none) and `limits.maxScreenshotBytes` keeps its role as the cap.
      - With `maxWidth` and CDP available (`cdp` mode `auto`/`on`, Chromium), capture uses CDP `Page.captureScreenshot` with a `clip.scale` (≤ 1) computed from the measured width of a 4-pixel strip, so the browser renders the smaller image and the result is at most `maxWidth` image pixels wide on a high-density screen too; without CDP it uses Playwright `scale: "css"` and reports that `maxWidth` could not be applied in `metadata.downscaled: false`.
      - When a capture exceeds `maxScreenshotBytes`, it is retried once as JPEG at quality 60 and once more at half the width (CDP) before `ERR_PRISM_BROWSER_LIMIT` is raised; each retry counts toward `maxScreenshots`.
      - The JPEG path reads width and height from the SOF marker for the megapixel check, as the PNG path reads IHDR (`screenshot.ts:85-95`).
      - `ImageContent.mimeType` is `image/jpeg` for JPEG.
    - Performance: Smaller images; at most two extra captures on an over-cap page.
    - Code Quality: One capture function with a format switch; the dimension reader handles both formats.
    - Security: Caps unchanged and still enforced on the final bytes.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/screenshot.ts` (whole), `limits.ts:25-40`, `cdp.ts`, `actions/screenshot.ts`, `types.ts:164-175`
      - Playwright 1.63 `page.screenshot({ type, quality, scale })`; Chrome DevTools Protocol `Page.captureScreenshot` (`format`, `quality`, `clip.scale`)
    - Options Considered:
      - Resize with an image library — rejected: a native dependency; the browser can render smaller.
      - Lower the default cap — rejected: the host value is the cap (plan 239); the defaults for format and width are what change per call.
    - Chosen Approach:
      - Format and width controls, CDP scaling where available, a bounded smaller retry.
    - API Notes and Examples:
      ```ts
      // browser_act { action: "screenshot", format: "jpeg", quality: 70, maxWidth: 1280 }
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/{screenshot,config,types,cdp}.ts`, `actions/screenshot.ts`, `tools.ts` (field table row)
      - `packages/tools/browser/src/__tests__/screenshot.test.ts` (new or existing screenshot cases)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-browser.txt` (additive)
      - `scripts/limits-inventory.json`, `docs/limits.md` (only if a new limit key is added; tentative)
      - `packages/tools/browser/README.md`, `CHANGELOG.md`
    - References:
      - tools-web feature "Screenshot JPEG and downscale options: PNG only, 10 MB default cap (limits.ts:32), above common provider image limits"
  - Test Cases to Write:
    - `jpeg_screenshot_has_jpeg_mime_and_dimensions`.
    - `max_width_uses_cdp_clip_scale` (fake CDP session records the call).
    - `over_cap_capture_retries_smaller_then_refuses`.
    - `without_cdp_max_width_is_reported_not_applied`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — action fields, config defaults
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: screenshots (format, width, retry, cost)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 4: Native fetch reads every text type
  - Notes (executed 2026-12-24): `native/content-type.ts` (new) classifies, sniffs and fences. An unreadable type is refused before its body is downloaded. `application/x-ndjson`, `text/xml`, `application/xml` and the `text/` forms of the listed types are fenced too. Only HTML honours a `<meta charset>` now.
    - `native_fetch_passes_json_and_text_through` was changed to expect fenced JSON.
    - Consumer fix: wiki `url` ingest staged this Markdown under the URL's `.json` name. `filenameFromUrl` (`packages/knowledge/wiki/src/extension.ts`) now appends `.md` unless the URL ends in md, txt, html, htm or csv, so `.pdf`, `.js` and `.yaml` URLs work as well.
  - Acceptance Criteria:
    - Functional:
      - The content-type rule (`web/src/native/fetch.ts:25-26, 69-79`) becomes: HTML (`text/html`, `application/xhtml+xml`) → conversion (plan 250 Task 9's worker); any `text/*`, `application/json`, `application/*+json`, `application/xml`, `application/*+xml`, `application/javascript`, `application/ecmascript`, `application/x-ndjson`, `application/yaml`, `application/x-yaml`, `application/toml`, `application/sql`, `application/graphql` → text, decoded with the declared charset (default UTF-8); JSON and `+json` pretty-printed under `JSON_PRETTY_BYTES` as today. Anything else is refused as today with `ERR_PRISM_WEB_CONTENT_TYPE`.
      - A missing `content-type` is sniffed: valid UTF-8 without NUL bytes in the first 8 KiB is text; otherwise refused.
      - Text that is not Markdown is fenced when it is code-like (`application/javascript`, `application/json`, `+json`, `+xml`, `yaml`, `toml`, `sql`, `graphql`, `text/css`, `text/x-*`): the Markdown is a fenced block with the matching language tag, so slicing keeps code readable.
      - The `accept` header lists the new types after HTML and Markdown.
    - Performance: Text paths do no conversion; bounded by `maxResponseBytes` as today.
    - Code Quality: One `classifyContentType(type)` returning `"html" | "text" | "pdf" | "refused"` (PDF is Task 5).
    - Security: Fetched text stays untrusted; binary types stay refused.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/native/fetch.ts:20-100`, `native/convert.ts` (`decodeBody`); plan 264 Task 7 (status, encodings)
      - IANA media types structured syntax suffixes (`+json`, `+xml`, RFC 6839)
    - Options Considered:
      - Accept every type and decode as text — rejected: binary bodies become garbage tokens.
    - Chosen Approach:
      - A wider, explicit text allow-list plus a UTF-8 sniff for an absent type.
    - API Notes and Examples:
      ```ts
      // web_fetch { url: "https://registry.example/pkg/package.json" }  (application/vnd.pkg+json) -> fenced json
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/native/fetch.ts`
      - `packages/tools/web/src/__tests__/native-fetch.test.ts` (new cases)
      - `packages/tools/web/README.md` (native backend: what it reads), `packages/tools/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 web fetch row ("`text/*`, `+json`, `application/javascript` are refused today", `native/fetch.ts:25-26`); tools-web feature "PDF and broader text types in native fetch" (text part)
  - Test Cases to Write:
    - `text_css_and_javascript_are_read_as_fenced_code`. Fails today (`ERR_PRISM_WEB_CONTENT_TYPE`).
    - `plus_json_is_pretty_printed`.
    - `missing_type_utf8_is_text_binary_is_refused`.
    - `image_png_is_still_refused`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — more content types accepted
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: native fetch content types
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: Native fetch reads PDF through the optional `pdf-parse` peer
  - Notes (executed 2026-12-24): `native/pdf.ts`, `native/pdf-worker.ts` and `native/worker-pool.ts` (new; the pool was taken out of `convert.ts` and serves HTML and PDF). pdf-parse 2.4.5. New limits `maxPdfPages` 200 and `pdfTimeoutMs` 20,000.
    - The plan's premise that pdf-parse runs in a worker was wrong (text corrected above).
    - A PDF over 2 MiB fails with the default `maxResponseBytes`: an arXiv paper of 2.2 MB was read in 2.4 s only after raising it. Bun ignores worker `resourceLimits`, so parser memory has no fixed cap; one 5 KB file grew the process by about 1.2 GB in 12 s.
  - Acceptance Criteria:
    - Functional:
      - `application/pdf` (or a `%PDF-` body with no type) is parsed with `pdf-parse` v2 (`PDFParse`, already an optional peer of `@arnilo/prism-tools`, `packages/tools/package.json:118, 151`), imported lazily only on the first PDF. The text becomes Markdown with one `## Page N` heading per page; `title` comes from the PDF info dictionary when present.
      - Limits: `limits.maxPdfPages` (default 200) and the existing `maxResponseBytes` on the download and `maxMarkdownBytes` on the text; a PDF over the page limit returns the first pages with `sourceTruncated: true`. Parsing has a deadline `limits.pdfTimeoutMs` (default 20,000); on expiry the worker is terminated (our own worker thread: pdf.js turns its worker off when it detects Node, which includes Bun, so pdf-parse alone runs on the event loop; the comment in `packages/tools/work/src/document-reader/parsers.ts` that says otherwise is wrong) and the fetch fails with `ERR_PRISM_WEB_CONTENT_TYPE` "PDF could not be read in time".
      - Without the peer, a PDF fails with `ERR_PRISM_WEB_CONTENT_TYPE` "install pdf-parse to read PDF", and setup notes `info` once if the peer is missing.
      - Encrypted or image-only PDFs return an error naming the reason (no text layer); no OCR.
    - Performance: Off the event loop (our own worker, one PDF at a time); bounded pages and time.
    - Code Quality: The web package does not import the work subpath; it uses the same peer through a small `native/pdf.ts` loader that mirrors the work reader's version check.
    - Security: PDF text is untrusted; JavaScript in the PDF is never run (pdf.js text extraction only).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/work/src/document-reader/parsers.ts:55-100` (pdf-parse v2 loader, worker, transfer), `packages/tools/package.json:110-170` (optional peers)
      - `packages/knowledge/rag/src/parsers.ts:30-60` (an uncompressed-only PDF parser: rejected as too narrow, "compressed PDFs require a host parser")
      - pdf-parse 2.4 `PDFParse` API (read at execution with ctx7; version recorded in the task note)
    - Options Considered:
      - Reuse the RAG library's PDF parser — rejected: it refuses compressed streams, which most PDFs use.
      - Import the work package's reader — rejected: no cross-subpath runtime imports inside `packages/tools`.
    - Chosen Approach:
      - The bundle's existing optional peer, lazily loaded, bounded by pages and time.
    - API Notes and Examples:
      ```ts
      // web_fetch { url: "https://example.org/report.pdf" } -> "## Page 1\n…", title from PDF info
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/native/{fetch,pdf}.ts` (`pdf.ts` new), `packages/tools/web/src/{types,limits,index}.ts` (limits, setup note)
      - `packages/tools/web/src/__tests__/native-fetch-pdf.test.ts` (new; fixture PDFs: plain, compressed, encrypted, 300 pages)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-web-tools.txt` (additive limits)
      - `scripts/limits-inventory.json`, `docs/limits.md` (`bun scripts/limits-inventory.mjs --update --emit-docs`)
      - `packages/tools/web/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 web fetch row ("PDF"); tools-web feature "PDF and broader text types in native fetch … M for PDF"
  - Test Cases to Write:
    - `compressed_pdf_is_read_per_page`. Fails today.
    - `page_limit_truncates_and_flags`.
    - `parse_deadline_terminates_the_worker`.
    - `missing_peer_names_the_package`.
    - `encrypted_pdf_says_why`.
    - `pdf_peer_not_loaded_until_a_pdf_is_fetched` (load-cost probe).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — PDF accepted; two limits
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: PDF reading, optional peer, limits
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: `web_fetch` takes several URLs with bounded parallelism
  - Notes (executed 2026-12-24): `fetch-batch.ts` (new); `url` and `urls` take the same path, for every backend. Owner decision 2 was implemented as proposed (5 and 3); `maxBatchUrls: 1` removes `urls` from the schema.
    - A refused URL of a batch gets its own audit entry. Duplicate URLs share one fetch.
    - Consumer fix: the research ledger now records the items of a batch, so those pages can be cited (`packages/tools/research/src/ledger.ts`).
    - The Obscura golden `web-fetch-golden.json` was regenerated; only the tool definition changed.
  - Acceptance Criteria:
    - Functional:
      - `web_fetch` accepts `urls: string[]` (1..`fetch.maxBatchUrls`, default 5) as an alternative to `url`; exactly one of the two. `prompt` and an `offset` other than 0 are refused with `urls` (`ERR_PRISM_WEB_INPUT`); `max_chars` is the total, split evenly per URL.
      - URLs are fetched through the same cached, deduped adapter (plan 264 Tasks 10 and 13) at most `fetch.batchConcurrency` (default 3) at a time, each with the call's signal. Each URL gets the egress check before its request.
      - The result value is `{ items: [{ url, finalUrl?, title?, slice, nextOffset?, cached?, revalidated? } | { url, error: { code, message } }] }` in input order; the text content lists each item with its URL as a heading. One failing URL does not fail the call; the call errors only when every URL failed.
      - Each item adds its entry to plan 274 Task 17's `metadata.webEgress`.
    - Performance: Wall time about `ceil(n / concurrency)` fetches; output bounded by `max_chars`.
    - Code Quality: The single-URL path is the batch path with one item; no second fetch loop.
    - Security: Per-URL egress checks and per-item untrusted text inside one envelope.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/tools.ts:55-170` (`web_fetch`, slice helpers, schema), `cache.ts:124-149`; plan 264 Tasks 10, 13
    - Options Considered:
      - A separate `web_fetch_many` tool — rejected: one more tool in every request; the argument is a small extension of one tool.
      - Unbounded parallelism — rejected: one call could open dozens of connections to one origin.
    - Chosen Approach:
      - `urls` on `web_fetch`, a small concurrency limiter, per-item results.
    - API Notes and Examples:
      ```ts
      // web_fetch { urls: ["https://a.example/x", "https://b.example/y"], max_chars: 20000 } -> items[0..1], 10,000 chars each
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/{tools,config,index}.ts` (`fetch.maxBatchUrls`, `fetch.batchConcurrency`)
      - `packages/tools/web/src/__tests__/web-tools.test.ts` (batch cases)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-web-tools.txt` (additive config)
      - `packages/tools/web/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 web fetch row ("batch fetch with bounded parallelism"); tools-web feature "Batch `web_fetch` with bounded parallelism: one URL per call today"
  - Test Cases to Write:
    - `batch_returns_items_in_input_order`.
    - `concurrency_never_exceeds_the_limit` (a counting adapter).
    - `one_failed_url_is_an_item_error`.
    - `denied_url_is_refused_without_a_request`.
    - `prompt_with_urls_is_refused`.
    - `batch_text_stays_within_max_chars`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a tool argument, two config fields
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: `web_fetch` arguments, Cost (requests per call)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 7: Conditional revalidation of cached pages, and a per-session search cache
  - Notes (executed 2026-12-24): `native/validators.ts` and `search-cache.ts` (new); one store in `cache.ts` for pages and searches. `FetchCache` gained the optional `readAny`, `readSearch` and `writeSearch`.
    - The review found that `refresh` kept a page whose conversion had failed, because a 304 confirmed it. Such pages are now kept without validators.
    - The 304 path was tested over a socket against a local server, not a public site. `apps/prism-agent/prism-agent.schema.json` was regenerated (`cache.searchTtlSeconds`).
  - Acceptance Criteria:
    - Functional:
      - `WebDocument` gains `validators?: { url: string; etag?: string; lastModified?: string }` (`url` is the one that sent them, so they never go elsewhere); native fetch sets them from the final response (values at most 256 characters, weak ETags kept as sent).
      - `WebFetchAdapter` gains optional `revalidate(url, validators, options) → Promise<"not_modified" | WebDocument>`; native fetch implements it by sending `If-None-Match` and/or `If-Modified-Since` through the same pinned, redirect-checked path, and answers `"not_modified"` on `304` (handled before plan 264 Task 7's non-2xx rule).
      - `withFetchCache` (`web/src/cache.ts:128-148`): on a read past the TTL whose entry has validators and whose adapter has `revalidate`, it revalidates instead of fetching; `"not_modified"` re-stamps the entry (`at = now`) and returns it with `revalidated: true`; a document replaces the entry. `refresh: true` also revalidates when validators exist. Expired entries with validators are kept until evicted by size or count; one without validators cannot be revalidated and is dropped when it is next read.
      - `ToolsWebCacheConfig` gains `searchTtlSeconds?` (off by default): `web_search` results are cached per session keyed by the normalized query and controls, and a hit is marked `cached: true`. The search cache shares `maxEntries`/`maxBytes` accounting with the page cache and is dropped with the session (`dropSession`).
    - Performance: A `304` costs headers only; repeated searches in a session cost nothing within the TTL.
    - Code Quality: One cache with two key prefixes; no second store.
    - Security: Keys stay scoped by session; validators come from the origin and are sent only back to it.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/cache.ts` (whole), `types.ts:41-137`, `native/fetch.ts:55-142`, `tools.ts:25-60` (`web_search`)
      - RFC 9110 §13.1 (conditional requests), §15.4.5 (`304`); RFC 9111 (validators)
      - plans 264 Tasks 7, 10
    - Options Considered:
      - Revalidate on every hit — rejected: an extra request per paged slice; within the TTL the cached page is used as today.
      - Persist the cache across processes — rejected: the cache is in-memory by design (`cache.ts:1-10`).
    - Chosen Approach:
      - Validators on the document, an optional adapter method, revalidation only for stale entries; a search cache in the same structure.
    - API Notes and Examples:
      ```ts
      // second web_fetch after the TTL: GET with If-None-Match: "abc" -> 304 -> cached page, revalidated: true
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/{cache,types,config,tools}.ts`, `native/fetch.ts`
      - `packages/tools/web/src/__tests__/cache.test.ts`, `native-fetch.test.ts`, `web-tools.test.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-web-tools.txt` (additive)
      - `packages/tools/web/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 web fetch row ("ETag revalidation on the session cache"); tools-web feature "Conditional revalidation (ETag / Last-Modified) on the existing session cache, and a search-result cache"
  - Test Cases to Write:
    - `stale_entry_with_etag_is_revalidated_and_304_reuses_it`.
    - `changed_page_replaces_the_entry`.
    - `refresh_with_validators_revalidates`.
    - `entry_without_validators_is_refetched_after_ttl`.
    - `search_cache_hits_within_ttl_and_drops_with_session`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — result and adapter fields, a cache option
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: cache (revalidation, `searchTtlSeconds`, cost)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 8: An opt-in robots.txt and crawl-delay policy for native fetch
  - Notes (executed 2026-12-24): `robots.ts` (new); `follow()` in `native/fetch.ts` asks before the first URL and every redirect, so batch items and revalidation are covered. New error `ERR_PRISM_WEB_ROBOTS`. Owner decision 1 was implemented as proposed (`"ignore"`).
    - The review found that wildcard rules could block the event loop. Matching now has a budget of 1,000,000 characters per URL; a URL over it is refused.
    - Package config only: `createNativeFetch` has no robots option.
  - Acceptance Criteria:
    - Functional:
      - `fetch.robots: "ignore" | "respect"` (default `"ignore"`, owner decision 1). With `"respect"`, before the first request to an origin, native fetch reads `<origin>/robots.txt` through the same pinned path (at most 512 KiB, 2 redirects within the same site, a 4xx means allow all, a 5xx or timeout means disallow that origin for `robotsTtlSeconds`, per RFC 9309).
      - Matching follows RFC 9309: the group for the package's user agent token (`fetch.userAgent` product token, else `Prism-Web-Fetch`, then `Prism`) or `*`; longest match between `Allow` and `Disallow` wins; `*` and `$` patterns supported. A disallowed URL fails with `ERR_PRISM_WEB_ROBOTS` "robots.txt disallows <path>" before any request. Each redirect hop is checked too.
      - `Crawl-delay` (non-standard, honoured when present) spaces requests to one origin; the wait is capped by `fetch.maxCrawlDelayMs` (default 10,000), and a call whose wait would exceed its remaining timeout fails with `ERR_PRISM_WEB_ROBOTS` "crawl delay exceeds the request timeout".
      - Parsed robots files are cached per origin for `robotsTtlSeconds` (default 3,600) in agent memory, shared across sessions; callers whose requests go through a tenant's proxy get their own copy per tenant.
    - Performance: One extra request per origin per TTL; waits only with `Crawl-delay`.
    - Code Quality: A parser and matcher in `web/src/robots.ts`, used by native fetch and Task 9.
    - Security: The robots request is SSRF- and egress-checked like any fetch.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/native/fetch.ts:44-142`, `config.ts:11-23`
      - RFC 9309 (Robots Exclusion Protocol: groups, longest match, 500 KiB minimum parse limit, 4xx/5xx handling)
    - Options Considered:
      - Respect by default — rejected as the default: `web_fetch` reads a page a person asked about; a crawler is the automated case (Task 9 always respects). Owner decision.
    - Chosen Approach:
      - Opt-in RFC 9309 matching with a per-origin cache and a capped crawl delay.
    - API Notes and Examples:
      ```jsonc
      { "fetch": { "robots": "respect", "robotsTtlSeconds": 3600, "maxCrawlDelayMs": 5000 } }
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/robots.ts` (new), `native/fetch.ts`, `config.ts`, `index.ts`
      - `packages/tools/web/src/__tests__/robots.test.ts` (new; RFC 9309 examples)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-web-tools.txt` (additive)
      - `packages/tools/web/README.md`, `CHANGELOG.md`
    - References:
      - tools-web feature "robots.txt and crawl-delay option, then a sitemap/crawl tool on top: nothing exists" (robots part)
  - Test Cases to Write:
    - `disallowed_path_is_refused_before_request`.
    - `longest_match_allow_wins`.
    - `robots_5xx_disallows_the_origin_for_the_ttl`.
    - `crawl_delay_spaces_requests_and_is_capped`.
    - `ignore_mode_makes_no_robots_request`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config fields, an error code
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: robots policy, cost
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 9: A bounded `web_crawl` tool over a sitemap or same-site links
  - Notes (executed 2026-12-24): `crawl.ts`, `sitemap.ts` and `native/links.ts` (new). A failed page is an entry in `skipped`; only bad input, an egress refusal of the start URL and an abort fail the call.
    - The review found, and a fix with a test followed for: a hostile robots.txt with a large sitemap blocked the process for minutes; link reading was quadratic on the main thread (now in the worker); a slow sitemap left no pages (sitemaps get at most half of `crawlTimeoutMs`); a cached redirect to a disallowed page was returned.
    - Consumer fixes: the Claude name `WebFetch` in `hooks-json` also matches `web_crawl`, so a hook that denies `WebFetch` cannot be bypassed; the research ledger records crawled pages like search results (`requireFetched` still needs a `web_fetch`).
    - The reference host's list of tools allowed without asking (`apps/prism-agent/src/host/research.ts`) does not name `web_crawl`: one call can make about 25 requests. No public site was crawled in a test.
  - Acceptance Criteria:
    - Functional:
      - Registered only when `fetch.crawl` is configured (`{ maxPages?: number (default 20), maxDepth?: number (default 2), concurrency?: number (default 2) }`) and the fetch backend is native.
      - `web_crawl { url, maxPages?, pathPrefix?, useSitemap? }` (model values capped by the config): starts at `url`; always reads the start page first; with `useSitemap` (default true) then reads the same-origin `Sitemap:` lines of robots.txt, else `<origin>/sitemap.xml`, and sitemap indexes (at most 4 files, 4 MiB each, XML parsed with entities and DOCTYPE refused) for same-origin URLs under `pathPrefix`; otherwise follows links from fetched HTML in breadth-first order up to `maxDepth`. Only same-origin `http(s)` URLs, each through the egress check and Task 8's robots rules in `"respect"` mode regardless of `fetch.robots`.
      - Returns `{ url, pages: [{ url, finalUrl?, title?, excerpt }], visited, skipped: [{ url, reason }], skippedMore?, truncated, stopped? }`, where `excerpt` is the first 500 characters; pages are written to the session cache so a later `web_fetch` of one is free.
      - Stops at `maxPages`, at the call's abort, or at the tool timeout (`fetch.crawlTimeoutMs`, default 120,000), returning what it has with `truncated: true`.
    - Performance: At most `maxPages` requests at `concurrency` per origin, spaced by `Crawl-delay`.
    - Code Quality: Uses the cached native adapter, `robots.ts` and the HTML link extraction from the conversion worker (a second job in the same worker, `native/links.ts`).
    - Security: Same-origin only, robots always respected, every URL egress-checked; sitemap XML refuses entities.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/{tools,cache}.ts`, `native/{fetch,convert}.ts`; plan 250 Task 9 (worker output)
      - sitemaps.org protocol 0.9 (urlset, sitemapindex, 50,000 URLs and 50 MB per file); RFC 9309
    - Options Considered:
      - A multi-origin crawler — rejected: unbounded scope; the bullet asks for a site tool.
      - Return full page text — rejected: the model fetches the pages it wants with `web_fetch`, which pages them.
    - Chosen Approach:
      - Same-origin, robots-respecting, bounded discovery that fills the cache.
    - API Notes and Examples:
      ```ts
      // web_crawl { url: "https://docs.example/guide/", pathPrefix: "/guide/", maxPages: 15 } -> pages[15], truncated: true
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/crawl.ts` (new), `tools.ts`, `config.ts`, `index.ts`, `native/convert.ts` (links output, tentative)
      - `packages/tools/web/src/__tests__/crawl.test.ts` (new; fake site with sitemap and links)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`, `arnilo__prism-web-tools.txt` (additive)
      - `packages/tools/web/README.md`, `CHANGELOG.md`
    - References:
      - tools-web feature "robots.txt and crawl-delay option, then a sitemap/crawl tool on top: nothing exists" (crawl part)
  - Test Cases to Write:
    - `crawl_uses_sitemap_within_prefix`.
    - `crawl_follows_links_breadth_first_to_max_depth`.
    - `crawl_never_leaves_the_origin`.
    - `crawl_respects_robots_even_when_fetch_ignores_it`.
    - `crawl_stops_at_max_pages_and_marks_truncated`.
    - `sitemap_with_entities_is_refused`.
    - `crawled_pages_are_cached_for_web_fetch`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new tool and config
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: `web_crawl`, Cost (requests per call)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `env PRISM_TEST_PLAYWRIGHT=1 bun test --timeout=0 packages/tools/browser/src/__tests__/` (needs Chromium)
- `bun run --filter @arnilo/prism-knowledge test` (the RAG web loader uses `web.fetch`)
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/limits-inventory.mjs` (no findings)
- `bun scripts/host-builder-index.mjs --check` (regenerate if stale)
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

### Results (2026-12-24)

No failure comes from this plan. The tree was already red from earlier uncommitted work, so several listed commands cannot pass yet. The machine was busy (load about 29), and time-limited tests are named below.

- Passed: `@arnilo/prism-tools` typecheck; browser (313) and web (381) tests; research, openapi, computer-use and work (760); wiki and RAG package tests (28); host-builder tests (102); `host-builder-index --check`; the config-key check. Live Chromium: `live.test.ts` 34, `live-sessions` 11, `live-egress` 2.
- Coding tools: 1,073 pass, 1 fail (`hard_deny_decision_budget`, a time limit; its file passes alone).
- Knowledge: 1 fail, `retired_wiki_names_absent_repo_wide`, older than this plan.
- `@arnilo/prism-agent`: the config schema was regenerated. `host_eval_report_bytes_unchanged` was pinned again: with the old and the new tools package the report differs only in token counts (216 more input tokens per research call, from the longer tool definitions). Both test files pass.
- Hosts: 1,931 pass, 1 fail (a 10 s time limit). Extensions: 2,448 pass, 2 fail (`guardrail-packs` time limits, code unchanged here).
- Kernel suite: 3,365 pass, 11 fail. None names a file of this plan. Two are time limits that pass alone; `examples_demos_run_to_completion_and_emit_no_secret` stops at old type errors.
- `bun run build:core` and `bun run typecheck`: red as before. The kernel build has the same 10 `store-sqlite` errors and extensions the same 19.
- `bun scripts/limits-inventory.mjs`: 128 findings, the same list as before the plan. This plan's constants are listed and reviewed.
- `scripts/` gates: the budgets, lint (six files of other plans), hashing ledger, dead exports, version literals, host-builder tarball size and eval lock were red for reasons outside this plan. Two findings were this plan's and are fixed: the `pdf-parse` row of `docs/peer-dependencies.md` and the package map.
- `bun run test` was run suite by suite, not as one command. `test:postgres` was not run; no store code changed.
- `bun scripts/release.mjs gate` is blocked before its checks by missing evidence, as before. The API diff was run on its own. `arnilo__prism-tools.txt` holds only rows of this plan: 8 new types (`BrowserScreenshotOptions`, `ToolsBrowserRemoteConfig`, `CachedSearch`, `PdfReader`, `PdfText`, `ToolsWebCrawlConfig`, `WebPageLinks`, `WebValidators`), changed shapes, and no removal. The gate no longer writes `arnilo__prism-browser.txt` and `arnilo__prism-web-tools.txt`, so they are unchanged.
- Retired-name sweep: the same 2 hits as before, none here.

## Compromises Made

- **Refuse redirects of the remote browser's WebSocket handshake** (P2): Playwright 1.63 follows one redirect of the handshake to any address, also a plaintext one. It drops `Authorization` but sends the other headers, and has no public switch. A token in another header, such as `X-Api-Key`, can reach a host the config does not name. The README advises `Authorization`.
- **Notice a dead remote browser connection sooner** (P2): `browser_open` has no deadline around creating a context. A connection that died without being closed can hold `browser_open` for minutes.
- **Cap the memory of PDF parsing** (P2): Bun ignores worker `resourceLimits`; only `pdfTimeoutMs` and one PDF at a time limit the parser. A small hostile PDF can use more than 1 GB for a few seconds.
- **Read PDFs over 2 MiB by default** (P2): The default `maxResponseBytes` of 2 MiB also holds for PDF. Many papers fail with `ERR_PRISM_WEB_LIMIT` until the host raises the limit for all pages. An owner can set a separate PDF limit.
- **Check back and forward before the move without CDP** (P3): On Firefox and WebKit the destination is checked only after the page has moved, and a move between two entries with the same URL is reported as no history entry. A denied page can load for a moment before it is closed; its requests are still checked.
- **Keep pages from writing the shared clipboard** (P3): `press` refuses to copy, cut and paste, but a page's own copy button still writes the clipboard that all sessions share. `Control+Y` (redo) is refused too. No action can paste the text, but a person at a headed browser can.
- **Read more robots and sitemap signals** (P3): `X-Robots-Tag` and `.xml.gz` sitemaps are not supported, a 429 for robots.txt allows everything (as RFC 9309 says for 4xx), and rules past 512 KiB or 10,000 are not seen. A crawl can follow links a site marked only in a header, or miss pages of a site with compressed sitemaps.
- **Share the unused characters and running searches of a call** (P3): A short or failed page of a batch does not give its share of `max_chars` to the others, and two identical searches at the same moment both go to the provider. A batch can return less text than allowed, and parallel searches can cost twice.
- **Spend maxPages only on readable pages** (P3): `web_crawl` requests links to images and archives and then skips them for their type. Such links use up `maxPages`.
- **Rebaseline the prism-tools export and assertion budgets** (P2): Plan 277 added types and tool fields to budgets that were already over their ceilings; `scripts/budgets.json` was not raised. The export measure of `@arnilo/prism-tools` went from 2,235 to 2,355 (ceiling 1,875), and non-null assertions in the browser tests from 110 to 128 (recorded 92). The gate cannot show new growth until an owner sets new ceilings.

Recorded in plans/backlog.md.

## Further Actions

- **Correct the PDF worker claim in the document reader** (P2): `packages/tools/work/src/document-reader/parsers.ts` says that pdf-parse works in a worker. It does not under Bun. Fix the comment, and run the parser in a worker as native fetch does. A large PDF read with the work tools can block the event loop.
- **Check the final URL after click and type** (P2): `press` checks the page's URL afterwards. `click` and `type` rely on request routing and the redirect guard only. One rule for all actions that can navigate.
- **Test PDFs with CJK character maps** (P3): No `cMapUrl` is passed to pdf.js. Try PDFs with predefined CJK maps. Their text may be missing without a message.
- **Test a hosted remote browser and a public crawl** (P2): Run `remote` against one vendor, and `web_crawl` and a 304 against public sites. Plan 277 tested them only against a local Chromium and local servers.
- **Mask config values that a package marks as secret** (P3): Let `agent.inspect()` mask the query of URLs in config, or let a package mark a value. A token in the path of a literal `remote.endpoint` is shown today.
- **Add web_crawl to the injection evals** (P3): `packages/hosts/evals/src/injection-attacks.ts` and the reference dataset carry attacks only through `web_fetch`. `web_crawl` is another way for untrusted text to reach the model.
- **Offer robots.txt in createNativeFetch** (P3): Add a robots option to the public factory if a host that builds its tools by hand asks for it. It exists only in the package config.
- **Let the smaller screenshot retry cover the megapixel limit** (P3): An image over `maxScreenshotMegapixels` is refused at once. The retry at half the width would often pass.

Recorded in plans/backlog.md.

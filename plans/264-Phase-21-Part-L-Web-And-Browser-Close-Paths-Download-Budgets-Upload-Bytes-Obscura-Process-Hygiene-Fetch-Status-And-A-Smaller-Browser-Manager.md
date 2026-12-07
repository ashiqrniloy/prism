# Phase 21 Part L — web and browser: close paths, download budgets, upload bytes, Obscura process hygiene, fetch status, and a smaller browser manager

## Objectives

- Make `closeGraceMs` bound a context close, and stop a close during an in-flight `open()` from leaking the context (tools-web D4, D5).
- Reserve download count and bytes before a download streams, so concurrent downloads cannot pass `maxDownloads` or the aggregate byte cap (tools-web D6), and let a quarantined download be released through the kernel's ask path and seen by the model (tools-web D11).
- Validate Obscura inputs before spawning anything, so a bad limit or endpoint leaves no orphan process (tools-web D7, D8), and harden the Obscura process calls (tools-web S7).
- Return native fetch's 4xx/5xx answers as failures, not as pages (tools-web D9), and decode or refuse an unrequested `content-encoding` (the gzip item of tools-web D12).
- Close the browser package's smaller gaps (tools-web D12): `maxListeners` is never enforced; `maxPages` counts closed pages; Chromium launched in `setup` is orphaned if a later step throws and is never relaunched after a crash; `wait` and `page.goto` ignore the abort signal; one bad search-result URL fails a whole search; `obscura_fetch` cannot page; a spawn failure in `waitReady` is reported as a start timeout.
- Upload the bytes the approval hook validated, not a path Playwright re-opens later (tools-web S5).
- Apply `domains.allow`/`block` to the final URL on the Firecrawl backend and state the Obscura limit (tools-web S6).
- Split `createBrowserManager` (tools-web P2), give `browser_act` one per-action field table (tools-web P3), dedupe concurrent fetches of one URL in the fetch cache (tools-web P4), and remove the area's duplicates and dead code.

## Expected Outcome

- A context close returns after at most `closeGraceMs`; the grace timer is cleared and never holds the process. A `close()`/`closeSession()` that overlaps an `open()` closes the context that `open()` creates, and a `newPage` failure closes its new context.
- Each download reserves one slot and its bytes as they stream; the aggregate is read live per chunk, and a download that would exceed either cap is cancelled and its partial file removed.
- In package mode, `download_release` asks through `tool.call` (`host.ui` confirm, or a suspension), and on approval the download is released. `browser_act` results list the downloads quarantined since the previous result, and quarantine failures.
- Obscura limits and endpoints are validated before `spawn`; the 8 MiB literal is gone (the host's value is the cap); `[::1]` endpoints work; `runObscuraCli` kills the process group; a spawn error is reported as a spawn error.
- Native fetch fails a non-2xx final answer with `ERR_PRISM_WEB_HTTP_STATUS` and records `status` on every `WebDocument` it returns; a gzip, deflate or br body is decoded under the same byte cap, and any other encoding is refused.
- `maxListeners` is enforced; `maxPages` counts open pages; a later setup failure closes the launched browser; a crashed browser is relaunched on the next `browser_open`; `wait` and navigation stop on abort.
- A search skips a result row with an unsafe URL instead of failing; `obscura_fetch` takes `offset`/`max_chars` and reports `nextOffset`.
- Uploads pass `{ name, mimeType, buffer }` read from the validated descriptor.
- A Firecrawl answer whose final URL the domain policy denies fails closed; the Obscura `web_fetch` README states that redirects inside Obscura are not re-checked.
- `createBrowserManager` is a factory over a session registry, an action queue and a page registry; `browser_act` validates per-action fields from one table before queueing; concurrent `web_fetch` calls for one URL in one session make one request, and the cache key includes `maxBytes`.

This plan implements roadmap **Phase 21 Part L** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). Released after 0.15.0; no version bump or publish. It changes the `@arnilo/prism-tools/browser` and `@arnilo/prism-tools/web` subpaths (config fields, result fields, error codes) and adds no kernel contract and creates or moves no package, so **there is no phase review task**. It runs after plan 250, which this plan builds on: 250 Task 2 deletes `classifyHost` and uses the kernel SSRF classifier; Tasks 3 and 4 check every redirect hop and every WebSocket (which removes the dead redirect and WebSocket branches at `browser/src/network.ts:210-232` named in this area's dead-code list); Task 5 wraps errored untrusted results in the envelope; Task 6 keys contexts by session and renames `closeRun`/`hasRun`/`RunSession` to `closeSession`/`hasSession`/`BrowserSession` (this plan uses the new names); Task 7 adds a `withDeadline` helper and deadlines on the action queue, `count()` and evaluate; Task 8 adds `directEgress`; Task 9 moves HTML conversion into a worker. Plan 277 (Phase 22) holds the web and browser features (`press`/`hover`/`back`, a remote CDP backend, PDF and broader text types, batch fetch, ETag revalidation). Every assumption below was read on 2026-12-05 at `86ca1fba` plus the uncommitted tree; where plan 250 changes a file first, the task says which lines it expects to move. The probe scripts named in References are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/tools-web/` folder, so each scenario is restated in full and each defect task turns its probe into a named test first. Probes p6 and p7 drive real Chromium through `playwright-core` 1.63.0; their tests run under `PRISM_TEST_PLAYWRIGHT=1` (`browser/src/__tests__/live.test.ts:17`), with a fake-Playwright twin (`browser/src/__tests__/fake-playwright.ts`) in the default suite where the fake can express the case.

Cost knobs: none added. Task 3 adds one ask per `download_release` in package mode.

## Tasks

- [ ] Task 1: Context close honours its grace period and never leaks an in-flight open
  - Acceptance Criteria:
    - Functional:
      - `disposeSession` (`browser/src/manager.ts:650-657` before plan 250) races `context.close()` against a grace timer and returns after the race; it does not await the close promise again. The timer is cleared when the close settles first and is `unref()`ed. A close still pending after the grace keeps running in the background with its rejection handled.
      - `close()` and `closeSession(id)` (`:220-226`) also settle entries in `creating` (`:104`, `:270-278`): they mark the manager or session closing, await each pending creation with its own grace, and dispose the context it produced. `createSession` re-checks `closed` (and the session's closing mark) after `newContext()` and after `newPage()`, and disposes instead of `runs.set` when set.
      - A `newPage` failure inside `createSession` (`:364-366`) closes the context it just created before rethrowing.
      - `hasSession()` is false on a closed manager.
      - Scenario (probe `p2.ts`): with a hanging `context.close()` and `closeGraceMs: 200`, `closeRun` was still pending after 1.5 s, and `manager.close()` and agent dispose hung the same way; a fast close still held the process open for 5 s through the grace timer. With `close()` called while `newContext()` was pending, `open` then resolved, `context.close` was never called, and `hasRun()` was true on a closed manager.
    - Performance: Close returns within `closeGraceMs`; no timer outlives it.
    - Code Quality: One dispose path for registered and in-flight sessions.
    - Security: n/a — resource release (a leaked context keeps cookies and quarantined files alive).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/manager.ts:96-140`, `:215-290`, `:355-370`, `:630-660`; `browser/src/limits.ts` (`closeGraceMs`)
      - plan 250 Tasks 6 and 7 (renames; `withDeadline`)
    - Options Considered:
      - Force-close the browser on a hanging context close — rejected: other sessions share the browser.
    - Chosen Approach:
      - Race and return; dispose in-flight creations; re-check after each await.
    - API Notes and Examples:
      ```ts
      await Promise.race([closePromise.catch(() => undefined), grace]); clearTimeout(graceTimer); return;
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/manager.ts`
      - `packages/tools/browser/src/__tests__/browser.test.ts` (or a new `close-paths.test.ts`): new cases on the fake
      - `packages/tools/CHANGELOG.md`
    - References:
      - tools-web D4, tools-web D5; probe `p2.ts`
  - Test Cases to Write:
    - `close_grace_bounds_a_hanging_context_close` (probe first): returns within 300 ms for a 200 ms grace. Fails today.
    - `grace_timer_does_not_hold_the_process`.
    - `close_during_open_disposes_the_new_context` (probe first): `context.close` is called once and `hasSession` is false. Fails today.
    - `new_page_failure_closes_the_context`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — the documented `closeGraceMs` now holds
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Downloads reserve their slot and bytes before they stream
  - Acceptance Criteria:
    - Functional:
      - `quarantineDownload` (`browser/src/downloads.ts:104-222`) increments `budget.count` (and records a pending entry) before streaming, after the `maxDownloads` check; a failed or cancelled download releases its slot.
      - `boundedChunks` reads `budget.aggregateBytes` live per chunk (`:153-154` passes a snapshot today) and adds each chunk's bytes to it as it streams, so concurrent downloads share one running total; over the cap the stream is cancelled, the partial file removed, and the reserved bytes released.
      - The per-file cap is unchanged.
      - Scenario (probe `p7.ts`, live): `maxDownloads: 2`, aggregate cap 1 MB; a page that clicks six download links at once ended with 6 registered downloads and 3.6 MB on disk, because the count was checked before streaming and incremented only after completion (`:217-219`).
    - Performance: n/a — one counter update per chunk.
    - Code Quality: Reservation and release are one pair of functions on `DownloadBudget`.
    - Security: The caps bound disk use under concurrency, which is when they matter.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/downloads.ts:60-243`; `browser/src/manager.ts:348-362` (download listener)
    - Options Considered:
      - Serialize downloads — rejected: a slow download would block every other one; reservation is enough.
    - Chosen Approach:
      - Reserve before, account per chunk, release on failure.
    - API Notes and Examples:
      ```ts
      const slot = reserveDownload(budget, limits); // throws ERR_PRISM_BROWSER_LIMIT when full
      try { /* stream, slot.addBytes(n) per chunk */ } catch (e) { slot.release(); throw e; }
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/downloads.ts`
      - `packages/tools/browser/src/__tests__/downloads.test.ts` (new) on the fake; the live twin in `live.test.ts`
      - `packages/tools/CHANGELOG.md`
    - References:
      - tools-web D6; probe `p7.ts`
  - Test Cases to Write:
    - `concurrent_downloads_respect_max_downloads` (probe first): six concurrent downloads, `maxDownloads: 2` → two quarantined. Fails today.
    - `concurrent_downloads_respect_aggregate_bytes`.
    - `failed_download_releases_its_slot`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — the documented caps now hold
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: A quarantined download can be released through the kernel's ask, and the model sees it
  - Acceptance Criteria:
    - Functional:
      - The browser package registers a `tool.call` handler that returns `{ ask: "release download <name> (<bytes> bytes, sha256 <prefix>) from quarantine" }` for `browser_act` with `action: "download_release"`; an approval package or `host.ui` decides as for any ask, and with no UI the run suspends. In package mode the manager's `approveRelease` (`downloads.ts:233-235`) is set to approve, because the decision was already made at `tool.call`. A hand-built manager keeps the `approveRelease` callback contract.
      - `browser_act` results carry `downloads: [{ downloadId, name, bytes, sha256, mimeType }]` for downloads quarantined since the previous result in that session, and `downloadErrors: [{ name, reason }]` for quarantine failures the listener caught (`manager.ts:349-357` swallows them today).
      - A released download's result gives its quarantine path relative to the quarantine root, and `cleanupDownloads` (`downloads.ts:245-253`) keeps released files as today.
      - Scenario (read): `download_release` always throws "download release requires host approveRelease callback" in package mode (`index.ts:112` passes only `{ quarantine }`); quarantine failures vanish; no result tells the model a download exists.
    - Performance: One ask per release.
    - Code Quality: The package does not reimplement approval; it asks, as the coding guard does (plan 233 Task 3).
    - Security: A file leaves quarantine only after a decision a host can see; the ask text carries the sanitised name, size and hash prefix, never file content.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/downloads.ts:225-253`; `browser/src/index.ts:100-120`; `browser/src/tools.ts:240-300`; `src/hooks/bus.ts` (`tool.call` combination); `packages/tools/coding/src/hard-deny.ts` (the ask pattern)
    - Options Considered:
      - Add an `approveRelease` config field — rejected: a callback cannot be JSON config, and the kernel already has an approval path.
      - Remove `download_release` from package mode — rejected: downloads are then write-only for the model.
    - Chosen Approach:
      - Ask at `tool.call`; report downloads in results.
    - API Notes and Examples:
      ```jsonc
      { "action": "download_release", "downloadId": "dl_3f…" } // → host ask → { released: true, path: "dl_3f…_report.pdf" }
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/index.ts`, `browser/src/manager.ts`, `browser/src/tools.ts`, `browser/src/downloads.ts`, `browser/src/types.ts`
      - `packages/tools/browser/src/__tests__/package.test.ts`: new cases
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (result fields)
      - `packages/tools/browser/README.md` (downloads; "Cost, security, and failure behavior": one ask per release), `packages/tools/CHANGELOG.md`
    - References:
      - tools-web D11
  - Test Cases to Write:
    - `download_release_asks_in_package_mode`: fails today (throws).
    - `approved_release_marks_released`, `denied_release_keeps_quarantine`.
    - `results_list_new_downloads_and_errors`.
    - `no_ui_suspends_the_release`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new ask; result fields
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: download release flow
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Browser limits that hold, a browser that is closed or relaunched, and actions that stop on abort
  - Acceptance Criteria:
    - Functional:
      - **`maxListeners`.** `acceptPage` and `createSession` check `session.listenerCount + <listeners about to attach>` against `limits.maxListeners` (`manager.ts:308`, `:334`, `:346`, `:361`, `:431`) before attaching; over it the page is closed and `ERR_PRISM_BROWSER_LIMIT` names `maxListeners`.
      - **`maxPages`.** A closed page is removed from `session.pages` (`onClose`, `:416-422`) and its listeners detached; the checks at `:380` and `:390` count open pages, so `maxPages` is a concurrent cap, not a lifetime cap.
      - **Launch.** In `setup` (`browser/src/index.ts:96-120`), every step after `chromium.launch` runs in a `try`; a throw closes the launched browser before it propagates. The manager listens for the browser's `disconnected` event, marks every session crashed, and the next `browser_open` relaunches with the same options (single-flight); later actions on a crashed session fail with "the browser crashed; call browser_open".
      - **Abort.** `wait` (`actions/wait.ts:34`) sleeps with the call's signal; `page.goto` (`manager.ts:542-551`) is raced with the signal through plan 250's `withDeadline`, and an abort stops the page load (`page.goto("about:blank")` is not used; the page is left as is and the result says aborted).
      - Scenario (read): `limits.maxListeners` is validated and counted but never enforced; after `maxPages` pages were opened and closed, no new page can open; a launch followed by an invalid `limits` value leaves Chromium running; after a browser crash every call fails until restart; an aborted run keeps waiting in `wait` or a slow `goto`.
    - Performance: n/a.
    - Code Quality: Limits are checked where listeners attach, in one helper.
    - Security: n/a beyond resource bounds.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/manager.ts:296-440`, `:536-556`; `browser/src/index.ts:85-125`; `browser/src/actions/wait.ts:1-45`; `browser/src/limits.ts`
      - Playwright `Browser` `'disconnected'` event (look up with the find-docs skill for 1.63)
    - Options Considered:
      - Delete `maxListeners` instead of enforcing it — rejected: the config schema has `additionalProperties: false`, so deleting the key would fail hosts that set it.
      - Launch lazily on first `browser_open` — rejected: a missing Chromium would then fail on first use instead of as a setup status note with no tools registered, which is the package's documented failure behavior.
    - Chosen Approach:
      - Enforce, count open pages, close on setup failure, relaunch on crash, honour abort.
    - API Notes and Examples:
      ```ts
      browser.on?.("disconnected", () => manager.markBrowserLost());
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/manager.ts`, `browser/src/index.ts`, `browser/src/actions/wait.ts`, `browser/src/types.ts` (the `disconnected` listener on the structural type)
      - `packages/tools/browser/src/__tests__/browser.test.ts`, `package.test.ts`, `wait-for.test.ts`: new cases
      - `packages/tools/browser/README.md` (limits, crash behavior), `packages/tools/CHANGELOG.md`
    - References:
      - tools-web D12 (`maxListeners`, `maxPages`, eager launch and crash, `wait` and `goto` abort)
  - Test Cases to Write:
    - `max_listeners_is_enforced`.
    - `closed_pages_do_not_count_against_max_pages`: open and close `maxPages` pages, then open one more. Fails today.
    - `setup_failure_after_launch_closes_the_browser`.
    - `crashed_browser_is_relaunched_on_next_open`.
    - `wait_stops_on_abort`, `navigation_stops_on_abort`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `maxPages` meaning; crash recovery
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: `maxPages` counts open pages; `maxListeners`; crash and relaunch
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Uploads send the validated bytes
  - Acceptance Criteria:
    - Functional:
      - `approveUploadPaths` (`browser/src/uploads.ts:60-160`) reads each file's bytes from the descriptor it validated (the loop that hashes it, `:137-147`) into a buffer, and returns `{ name, mimeType, buffer, bytes, sha256 }`; the per-file and aggregate caps already bound the buffer.
      - `actions/upload.ts:31-38` calls `setInputFiles` with those payloads instead of paths, so Playwright never re-opens the path after the approval hook (`maybeSideEffect`, which still sees the paths and hashes).
      - `mimeType` is sniffed from the first bytes (the helper `downloads.ts` uses), else `application/octet-stream`.
      - The no-op symlink branch (`uploads.ts:97-103`) is deleted (the realpath containment check after it already decides).
      - Scenario (read, LIKELY): a sandboxed shell swaps `workspace/a.txt` for a symlink to a host file while the approval hook waits; the browser uploads the host file although the hook saw the benign path and hash.
    - Performance: Uploads are held in memory up to `maxUploadAggregateBytes` per action (the existing cap); stated in the README.
    - Code Quality: One read per file, used for hash and payload.
    - Security: The uploaded bytes are exactly the bytes hashed and approved.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/uploads.ts:60-160`; `browser/src/actions/upload.ts:1-45`; `browser/src/downloads.ts` (`sniffMime`)
      - Playwright `Locator.setInputFiles` accepts `{ name, mimeType, buffer }` payloads (confirm for 1.63 with the find-docs skill)
    - Options Considered:
      - Re-check the inode after approval and before `setInputFiles` — rejected: Playwright opens the path later still, so a window remains.
    - Chosen Approach:
      - Pass buffers.
    - API Notes and Examples:
      ```ts
      await unique.setInputFiles(approved.map((f) => ({ name: f.name, mimeType: f.mimeType, buffer: f.buffer })), { timeout });
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/uploads.ts`, `browser/src/actions/upload.ts`, `browser/src/types.ts` (the `setInputFiles` structural type)
      - `packages/tools/browser/src/__tests__/browser.test.ts`: new cases
      - `packages/tools/browser/README.md`, `packages/tools/CHANGELOG.md`
    - References:
      - tools-web S5; tools-web area dead code (`uploads.ts:97-103`)
  - Test Cases to Write:
    - `upload_sends_the_validated_bytes`: the fake records a payload, not a path; swapping the file after approval does not change what is sent. Fails today.
    - `upload_payload_hash_matches_the_approval`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same tool, safer transfer
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: uploads are read once and held in memory up to the aggregate cap
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Obscura validates before it spawns, kills its process group, and reports spawn errors
  - Acceptance Criteria:
    - Functional:
      - `runObscuraCli` (`web/src/obscura/cli.ts:70-129`) validates `maxOutputBytes` before `spawn`; the `8 * 1024 * 1024` ceiling (`:85`) is removed, because the host's value is the cap (plan 239) and `resolveObscuraWebLimits` already checks positive finite values; `maxOutputBytes` must be a positive safe integer.
      - `runObscuraCli` spawns `detached` on POSIX and kills the process group (`-pid`) on timeout or abort, as the serve path does (`obscura/process.ts`).
      - `connectObscuraCdp` (`obscura/cdp.ts:153-190`) validates the endpoint (explicit or derived from `--host`/`--port`) before spawning `obscura serve`; a validation failure spawns nothing. Any failure after the spawn (inside the existing `try`) terminates the owned process.
      - `isLoopbackHost` (`cdp.ts:57-62`) strips IPv6 brackets before comparing, or uses the kernel's `isLoopbackHostname` from `@arnilo/prism/net`; `endpointFromServeArgs` (`:93-113`) brackets an IPv6 `--host` value (`ws://[::1]:9222`).
      - `validateObscuraWebUrl` (`cli.ts:200-257`) returns `parsed.href` instead of the raw input at both returns (`:224`, `:257`).
      - `waitReady` (`process.ts:176-193`) records a rejected `exitPromise` (spawn error) and rethrows it as `ERR_OBSCURA_SPAWN` at the next loop turn, instead of waiting for the start timeout.
      - For `--selector` and `-e` values (`obscura/web.ts:244`, `:308`): the task checks Obscura's flag parser against the binary version the docs pin (`obscura --help`); if it accepts `--selector=<value>`, the joined form is used so a value starting with `-` cannot be read as a flag; if not, a value starting with `-` is refused with `ERR_OBSCURA_INPUT`.
      - Scenario (probe `p2.ts`): every `runObscuraCli` call with `maxOutputBytes` over 8 MiB (for example `obscura.limits.maxOutputBytes: 16777216`, which passes setup) throws "maxOutputBytes out of range" after `spawn`; the child has no timer and no reader and was alive 1.5 s later — one orphan per call. `connectObscuraCdp({ command, endpoint: "ws://example.com:9222" })` throws and leaves the detached server running; `ws://[::1]:9222` is rejected as non-loopback; `--host ::1` builds the invalid `ws://::1:port`.
    - Performance: n/a.
    - Code Quality: Validation first, spawn second, in both entry points.
    - Security: No orphan processes from a refused call; the URL passed to the binary is the parsed, normalised one that was SSRF-checked.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/obscura/cli.ts:40-260`, `obscura/cdp.ts:50-200`, `obscura/process.ts:100-200`, `obscura/limits.ts:50-75`, `obscura/web.ts:230-320`
      - `src/net/index.ts` (`isLoopbackHostname`); plan 239 ("the host value is the cap")
    - Options Considered:
      - Keep the 8 MiB ceiling and validate it at setup — rejected: plan 239 removed host-value ceilings where no model input reaches.
    - Chosen Approach:
      - Validate first, group kill, normalise.
    - API Notes and Examples:
      ```ts
      validateObscuraEndpoint(endpointRaw ?? endpointFromServeArgs(args), allowRemote); // before spawnObscuraProcess
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/obscura/{cli,cdp,process,web}.ts`
      - `packages/tools/web/src/obscura/__tests__/*`: new cases (`cli.test.ts`, `cdp.test.ts` or the existing files there)
      - `packages/tools/web/README.md` (Obscura limits), `packages/tools/CHANGELOG.md`
    - References:
      - tools-web D7, tools-web D8, tools-web S7; tools-web D12 (spawn failure reported as a start timeout); probe `p2.ts`
  - Test Cases to Write:
    - `large_max_output_bytes_runs_without_orphan` (probe first): with 16 MiB the call runs; with an invalid value nothing is spawned. Fails today.
    - `invalid_endpoint_spawns_nothing` (probe first). Fails today.
    - `ipv6_loopback_endpoint_is_accepted_and_built`.
    - `timeout_kills_the_process_group`.
    - `spawn_error_is_reported_as_spawn_error`.
    - `validated_url_is_the_normalised_href`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — accepted limit values; IPv6 endpoints
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: Obscura limits and endpoints
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Native fetch fails non-2xx answers and handles content encodings
  - Acceptance Criteria:
    - Functional:
      - `WebDocument` gains `status?: number` (`web/src/types.ts:41-54`); native fetch sets it on every document.
      - When the final answer after redirects (`native/fetch.ts:139-142`) is not 2xx, native fetch cancels the body and throws `WebToolError("ERR_PRISM_WEB_HTTP_STATUS", "native fetch got HTTP <status> from <origin>")`. The message names status and origin only; no body text.
      - The request sends `accept-encoding: gzip, deflate, br`. A response with `content-encoding` `gzip`, `deflate` or `br` is decompressed as a stream (`node:zlib`) under the same `maxResponseBytes` cap on decoded bytes (a decompression bomb stops at the cap like a large page); any other non-identity encoding fails with `ERR_PRISM_WEB_CONTENT_ENCODING`.
      - The `web.fetch` service consumers get the same error, so the RAG web loader (`packages/knowledge/rag/src/loaders.ts:36-50`) fails that source instead of ingesting an error page.
      - Scenario (probe `p5.ts`): a 404 HTML page comes back as a normal document (no test pins this), and an unrequested `content-encoding: gzip` body is decoded as text and returned as garbage.
    - Performance: Decompression streams; memory stays bounded by the cap.
    - Code Quality: One error code per failure; the status field is additive.
    - Security: The decoded-size cap bounds decompression; error text carries no page content.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/native/fetch.ts:20-215`; `web/src/types.ts:30-60`; `packages/knowledge/rag/src/loaders.ts:36-60`
    - Options Considered:
      - Return the error page with a `status` flag — rejected: every service consumer would have to check it, and the RAG loader does not.
      - Send `accept-encoding: identity` and refuse anything else — rejected: some servers send gzip regardless; decoding under the cap is safe.
    - Chosen Approach:
      - Fail non-2xx, decode the common encodings under the cap.
    - API Notes and Examples:
      ```ts
      // 404 → WebToolError { code: "ERR_PRISM_WEB_HTTP_STATUS", message: "native fetch got HTTP 404 from https://example.com" }
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/native/fetch.ts`, `web/src/types.ts`, `web/src/transport.ts` (error code list, if codes are enumerated there)
      - `packages/tools/web/src/__tests__/native-fetch.test.ts`: new cases; `packages/knowledge/rag/src/__tests__/*` loader test: one case
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`WebDocument.status`)
      - `packages/tools/web/README.md` (native backend failure behavior), `packages/tools/CHANGELOG.md`, `packages/knowledge/CHANGELOG.md` (tentative: only if the loader test changes behavior visibly)
    - References:
      - tools-web D9; tools-web D12 (gzip); probe `p5.ts`
  - Test Cases to Write:
    - `not_found_page_is_an_error` (probe first): fails today.
    - `gzip_body_is_decoded` (probe first): fails today (garbage).
    - `decompression_stops_at_the_byte_cap`.
    - `unknown_encoding_is_refused`.
    - `rag_loader_fails_a_404_source`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — non-2xx is an error; a new field and two error codes
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: native fetch statuses and encodings
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Firecrawl's final URL meets the domain policy; Obscura's limit is stated
  - Acceptance Criteria:
    - Functional:
      - `createFirecrawlFetch` (`web/src/firecrawl.ts:20-60`): the final URL Firecrawl reports (the metadata field the Firecrawl API documents for the post-redirect URL; `sourceURL` when none) is checked with `domains.assert` and `canonicalUrl`; a denied final URL fails with `ERR_PRISM_WEB_DOMAIN` and no content. The citation uses the final URL.
      - The Firecrawl extract adapter applies the same check to each returned source URL.
      - Obscura `web_fetch` (`obscura/web.ts:170-212`) cannot see its redirects; its README section and the tool description say that `domains` applies to the requested URL only on this backend, and recommend `native` when a domain policy matters.
      - Scenario (read, LIKELY): with `domains.block: ["evil.example"]`, a fetch of an allowed URL that redirects to `evil.example` returns that page's Markdown on Firecrawl and Obscura; native fetch checks every hop (`native/fetch.ts:139`).
    - Performance: n/a.
    - Code Quality: One check function shared by fetch and extract.
    - Security: Fails closed on the backend that reports its final URL; documents the one that cannot.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/firecrawl.ts`, `web/src/domains.ts`, `web/src/obscura/web.ts:170-212`, `:345-365`
      - Firecrawl scrape API response metadata (look up the post-redirect URL field with the find-docs skill)
    - Options Considered:
      - Disable `domains` on Obscura — rejected: the first hop is still worth checking.
    - Chosen Approach:
      - Check what the backend reports; state what it cannot.
    - API Notes and Examples:
      ```ts
      domains?.assert(finalUrl); // throws ERR_PRISM_WEB_DOMAIN
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/firecrawl.ts`, `web/src/obscura/web.ts` (description), `web/src/index.ts` (pass `domains` to the Firecrawl adapters)
      - `packages/tools/web/src/__tests__/domains.test.ts`: new cases
      - `packages/tools/web/README.md`, `packages/tools/CHANGELOG.md`
    - References:
      - tools-web S6
  - Test Cases to Write:
    - `firecrawl_redirect_to_blocked_domain_fails`: fails today.
    - `firecrawl_citation_uses_the_final_url`.
    - `obscura_fetch_description_states_the_redirect_limit`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Firecrawl fetch can now fail on policy
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: per-backend domain-policy coverage
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: A bad search row is skipped, and `obscura_fetch` pages
  - Acceptance Criteria:
    - Functional:
      - The search normaliser (`web/src/normalize.ts:70-90`) skips a row whose URL `canonicalUrl` rejects (invalid, non-http(s), credentialed) and counts it in `metadata.skippedResults`, as the Obscura path already does (`obscura/web.ts:131-143`); a response with no usable row still fails with the existing "no results" error.
      - `obscura_fetch` (`obscura/web.ts:230-262`) accepts `offset` and `max_chars` like `web_fetch` (`fetchSliceArgs(args, …)`) and reports `nextOffset` and the total length, instead of the first 32,000 characters with no header.
      - Scenario (read): one provider row with `javascript:` or a malformed URL fails the whole search; an `obscura_fetch` dump over 32,000 characters cannot be read past its head.
    - Performance: n/a.
    - Code Quality: The same slice helper serves both fetch tools.
    - Security: Unsafe URLs are still never returned; they are only skipped instead of failing the call.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/normalize.ts:1-90`; `web/src/slice.ts`; `web/src/obscura/web.ts:120-145`, `:230-262`
    - Options Considered:
      - Keep failing the search — rejected: one bad row from a third-party provider should not cost the user the rest.
    - Chosen Approach:
      - Skip and count; reuse the slice arguments.
    - API Notes and Examples:
      ```jsonc
      { "url": "https://example.com", "dump": "markdown", "offset": 32000, "max_chars": 16000 }
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/normalize.ts`, `web/src/obscura/web.ts`
      - `packages/tools/web/src/__tests__/search-controls.test.ts`, `web/src/obscura/__tests__/*`: new cases
      - `packages/tools/web/README.md`, `packages/tools/CHANGELOG.md`
    - References:
      - tools-web D12 (search row; `obscura_fetch` paging)
  - Test Cases to Write:
    - `unsafe_result_row_is_skipped`: fails today.
    - `all_rows_unsafe_still_fails`.
    - `obscura_fetch_pages_with_offset`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — tool arguments and result metadata
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: `obscura_fetch` paging; skipped rows
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: The fetch cache dedupes in-flight fetches and keys by `maxBytes`
  - Acceptance Criteria:
    - Functional:
      - `withFetchCache` (`web/src/cache.ts:127-147`) keeps an in-flight map keyed like the cache; a second call for the same key while the first is pending awaits the same promise. A caller's abort leaves only that caller (the shared fetch runs on with its own signal set: the first caller's signal is combined with no other, so the shared fetch uses a signal that aborts only when every waiter has aborted).
      - The cache key (`cache.ts:66`) includes the effective `maxBytes` (absent and the limit default are the same key).
      - `refresh: true` bypasses the in-flight entry as it bypasses the cache.
      - Scenario (read): two parallel `web_fetch` calls for one URL in one session make two requests; a fetch with `maxBytes: 1000` can answer a later call that asked for the full page (latent: no in-repo caller passes both `sessionId` and `maxBytes`).
    - Performance: One request per URL per session while in flight.
    - Code Quality: The in-flight map lives beside the cache; no second cache.
    - Security: Keys stay scoped by session, so no session sees another's in-flight result.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/cache.ts:1-150`
    - Options Considered:
      - Dedupe on the first caller's signal — rejected: one caller's abort would fail the others.
    - Chosen Approach:
      - Shared promise with a signal that aborts when all waiters abort.
    - API Notes and Examples:
      ```ts
      const pending = inflight.get(k) ?? start(k); // waiters.add(signal)
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/cache.ts`
      - `packages/tools/web/src/__tests__/cache.test.ts`: new cases
      - `packages/tools/CHANGELOG.md`
    - References:
      - tools-web P4
  - Test Cases to Write:
    - `parallel_fetches_share_one_request`: a counting adapter sees one call. Fails today.
    - `one_waiter_abort_does_not_fail_the_other`.
    - `max_bytes_is_part_of_the_key`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: `browser_act` per-action fields come from one table
  - Acceptance Criteria:
    - Functional:
      - `browser/src/tools.ts:95-137` (the 30-field schema) and `:246-295` (hand-written coercion) are driven by one `ACTION_FIELDS` table: per action, its required and optional fields and their types. The table generates the per-action lines of the tool description and one `validateActRequest` that runs before the request is queued, with an error naming the action and the missing or unexpected field.
      - The wire schema stays one flat `type: "object"` with an `action` enum: the task confirms with the find-docs skill that a top-level `oneOf` is refused by at least one shipped provider's function-calling API (OpenAI strict function parameters require a top-level object schema) and records the source; if no shipped provider refuses it, the table also emits a top-level `oneOf` and the kernel validator (`src/packages/schema.ts`, which supports `oneOf`) rejects bad calls before execution.
      - Every existing `browser_act` test passes; a call that was accepted before is accepted now.
    - Performance: n/a.
    - Code Quality: One source of truth for action fields; the coercion code is deleted.
    - Security: Unexpected fields are refused per action instead of ignored.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/tools.ts:40-300`; `browser/src/actions/*.ts`; `src/packages/schema.ts:20-130`
    - Options Considered:
      - A top-level `oneOf` without checking providers — rejected: a provider that refuses the schema would refuse every request that lists the tool.
    - Chosen Approach:
      - A field table, with `oneOf` only if the wire allows it.
    - API Notes and Examples:
      ```ts
      const ACTION_FIELDS = { click: { required: ["target"], optional: ["snapshotId", "button"] }, /* … */ } as const;
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/tools.ts`, `browser/src/actions/index.ts` (tentative)
      - `packages/tools/browser/src/__tests__/browser.test.ts`: new cases
      - `packages/tools/CHANGELOG.md`
    - References:
      - tools-web P3
  - Test Cases to Write:
    - `missing_action_field_is_refused_before_queueing`.
    - `unexpected_field_is_refused`.
    - `description_lists_each_actions_fields`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — stricter argument checks
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Split `createBrowserManager`
  - Acceptance Criteria:
    - Functional:
      - `createBrowserManager` (`browser/src/manager.ts:96-670`, 575 lines in one closure) becomes a factory over three modules: `session-registry.ts` (sessions, creation, close, the reaper, Task 1's in-flight handling), `action-queue.ts` (the serial queue with plan 250's deadlines and dialog bypass), `page-registry.ts` (pages, popups, dialog/close/crash listeners, Task 4's limits). CDP state and budgets move with the module that owns them.
      - `BrowserManager`'s public members and `createBrowserManager`'s signature are unchanged; the browser test suites pass without edits other than internal imports (listed in the note).
    - Performance: Non-regression.
    - Code Quality: No module function exceeds a Biome cognitive complexity of 40.
    - Security: n/a — structure only.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/manager.ts` (whole file after plan 250 and Tasks 1–4); REPORT §5 (`createBrowserManager` row)
    - Options Considered:
      - Split before the defect tasks — rejected: Tasks 1–4 and plan 250 change the same code; splitting last moves each fix once.
    - Chosen Approach:
      - Move code by concern after the fixes land.
    - API Notes and Examples:
      ```ts
      export function createBrowserManager(options: BrowserManagerOptions): BrowserManager {
        const sessions = createSessionRegistry(options); const queue = createActionQueue(options); /* … */
      }
      ```
    - Files to Create/Edit:
      - `packages/tools/browser/src/manager.ts`; `browser/src/{session-registry,action-queue,page-registry}.ts` (new)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: `bun scripts/release.mjs gate --update-baseline` shows no change (asserted in the note)
    - References:
      - tools-web P2
  - Test Cases to Write:
    - The browser suites (default and `PRISM_TEST_PLAYWRIGHT=1`) pass unchanged.
    - `manager_surface_is_unchanged`: the returned object's keys equal today's list.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal structure only
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: One `web_fetch`, one key-resolution path, and shared helpers in the web package
  - Acceptance Criteria:
    - Functional:
      - Obscura's `web_fetch` (`web/src/obscura/web.ts:170-212`) becomes a `WebFetchAdapter` passed to `createWebTools` (`web/src/tools.ts:60-110`); its separate `result`/`untrusted`, `sourceUrl`, `requiredString` and description strings are deleted. Tool name, arguments, result shape and description text for the Obscura backend stay as they are today, checked by a golden test.
      - `web/src/index.ts:339-376`: the two near-identical "resolve `apiKey` ref, note, `secretSource`" branches become one helper; `guardService` is applied once (`:142-155` and `:379` both wrap today).
      - One sleep helper (`transport.ts:108-132` and `firecrawl.ts:140-160`) and one bounded body reader (`transport.ts:266-290` and `native/fetch.ts:181-212`) in the web package.
      - `WebToolSet` (`web/src/types.ts:206`, marked deprecated) is deleted with its baseline entry and the retired-names sweep.
      - `packages/tools/research/src/urls.ts` is compared with `canonicalUrl`/`tryCanonicalUrl` (`web/src/normalize.ts:6-17`, `web/src/cache.ts:111-121`); where the rules are the same, research imports nothing new (it cannot depend on the web subpath at runtime, `packages/tools` has no cross-subpath imports) and the task records the comparison; where they differ, the note says which rule is right and fixes the wrong one.
    - Performance: n/a.
    - Code Quality: No alias for a removed export.
    - Security: The domain guard runs exactly once per service call.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/{tools,index,transport,firecrawl,types,normalize,cache}.ts`, `web/src/native/fetch.ts`, `web/src/obscura/web.ts`; `packages/tools/research/src/urls.ts`
    - Options Considered:
      - Keep two `web_fetch` implementations — rejected: they already drift (separate `untrusted` builders).
    - Chosen Approach:
      - Adapter plus shared helpers.
    - API Notes and Examples:
      ```ts
      tools.push(...createWebTools({ fetch: obscuraFetchAdapter(base, limits), ...toolOptions }));
      ```
    - Files to Create/Edit:
      - `packages/tools/web/src/{tools,index,transport,firecrawl,types}.ts`, `web/src/native/fetch.ts`, `web/src/obscura/web.ts`; `packages/tools/research/src/urls.ts` (tentative)
      - `packages/tools/web/src/__tests__/web-tools.test.ts`, `package.test.ts`: golden description and result cases
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: regenerate (removal of `WebToolSet` attributed to this task); `bun scripts/retired-names.mjs --generate`
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/tools/CHANGELOG.md` (Removed)
    - References:
      - tools-web area "Simplification, duplication, dead code" (`web_fetch` twice; key-resolution branches; `guardService` twice; sleep and body-reader copies; `WebToolSet`; research `urls.ts`)
  - Test Cases to Write:
    - `obscura_web_fetch_is_unchanged`: golden name, schema, description and result.
    - `guard_service_runs_once`: a counting domain policy sees one check per call.
    - `no_retired_name_in_live_tree` passes with `WebToolSet` retired.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — one type removed
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Removed and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: Browser duplicates and dead code
  - Acceptance Criteria:
    - Functional:
      - One UTF-8 truncation helper in the browser package replaces the copies in `browser/src/errors.ts`, `evaluate.ts:89-93`, `observe.ts` and `snapshot.ts` (`boundText`); web keeps its own in `slice.ts:119-125` (a separate subpath). One `clampTimeout` replaces `actions/wait.ts:38` and `evaluate.ts`.
      - `truncatedBy: "depth"` (`snapshot.ts:15`, `types.ts:91`) is removed from the union (nothing sets it).
      - `checkpoint.ts` and `shared-sandbox.ts` (exported through `browser.ts:30`, `:116`, wired by nothing in the repo except their tests and `api.json`) are deleted with their tests, exports and baseline entries, unless the task finds a README or docs page presenting them as a host feature; then they stay and the note says where they are documented.
      - `assertBrowserUrlAllowed` runs once per navigation: in the manager's `navigate` (`manager.ts:544`); the calls at `manager.ts:122` (open with a URL goes through the same navigate) and `actions/navigate.ts:17` are removed.
      - The duplicated Playwright structural types (`browser/src/types.ts` and `web/src/obscura/playwright.ts`) become one set: `web` imports the browser's types with `import type` from `@arnilo/prism-tools/browser` (type-only, erased at runtime, so `loads-no-playwright.test.ts` and the web load-cost tests stay green). If the task finds that a type-only cross-subpath import breaks the bundle's declaration build or `package-truth`, the duplicate stays and the backlog entry is updated with that reason.
    - Performance: One URL check per navigation instead of two or three.
    - Code Quality: No alias for removed exports.
    - Security: The navigation URL check still runs before every navigation (now in one place, with plan 250's per-hop checks behind it).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/browser/src/{errors,evaluate,observe,snapshot,types,browser,checkpoint,shared-sandbox,manager}.ts`, `browser/src/actions/{wait,navigate}.ts`; `packages/tools/web/src/obscura/playwright.ts`
      - `plans/backlog.md` "Consolidate the duplicated Playwright structural types" (plan 155, P3)
    - Options Considered:
      - Move the Playwright types into a new shared subpath — rejected: a new subpath is a public package for nine interfaces; a type-only import of an existing subpath costs nothing at runtime.
    - Chosen Approach:
      - Delete, merge, and import types once.
    - API Notes and Examples:
      ```ts
      import type { PlaywrightBrowser } from "@arnilo/prism-tools/browser";
      ```
    - Files to Create/Edit:
      - the browser files above; `packages/tools/web/src/obscura/playwright.ts`, `web/src/obscura/cdp.ts`
      - deleted: `packages/tools/browser/src/checkpoint.ts`, `shared-sandbox.ts`, `__tests__/checkpoint.test.ts` (tentative, per the rule above)
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: regenerate (removals attributed to this task); `bun scripts/retired-names.mjs --generate`
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/tools/browser/README.md` (if it lists the removed exports), `packages/tools/CHANGELOG.md` (Removed)
    - References:
      - tools-web area "Simplification, duplication, dead code" (UTF-8 truncation copies, `clampTimeout`, `truncatedBy: "depth"`, `checkpoint.ts`/`shared-sandbox.ts`, `assertBrowserUrlAllowed` repeated, Playwright types; the `uploads.ts:97-103` branch is Task 5; `network.ts:210-232` is plan 250 Tasks 3–4); backlog "Consolidate the duplicated Playwright structural types" (closed by this task, or updated with the reason it stays)
  - Test Cases to Write:
    - `navigation_checks_the_url_once`: a counting policy sees one check per `navigate`.
    - `web_loads_without_playwright` (existing load-cost test) stays green with the type-only import.
    - `no_retired_name_in_live_tree` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — removed exports
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: remove the deleted exports if listed
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `PRISM_TEST_PLAYWRIGHT=1 bun test --timeout=0 packages/tools/browser/src/__tests__/live.test.ts` (where Chromium is installed)
- `bun run --filter @arnilo/prism-knowledge test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/retired-names.mjs --generate` and `bun test scripts/retired-names.test.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.

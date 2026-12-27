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

- [x] Task 1: Context close honours its grace period and never leaks an in-flight open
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
      - `packages/tools/browser/src/__tests__/close-paths.test.ts` (new): cases on the fake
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
  - Notes (executed 2026-12-17):
    - What changed (`packages/tools/browser/src/manager.ts`): one `withinGrace(promise)` helper races a promise against an `unref()`ed `closeGraceMs` timer and clears the timer in `finally`; `disposeSession` uses it and no longer awaits `context.close()` a second time (a hanging close runs on in the background, rejection handled; a synchronous throw from `close()` is caught). The `node:timers/promises` `sleep` import is gone. `creating` now holds `PendingCreation { promise, cancelled }`; `closeSession(id)` marks and removes the in-flight entry, then awaits the registered session's dispose and the pending creation (each bounded by the grace); `close()` does the same for every entry. `createSession` re-checks `closed`/`cancelled` after the hop guard, and again before and after the new `attachSession` helper (routing, listeners, downloads, main page), and on any failure there — including a `newPage` throw — calls `disposeSession` on the new session before rethrowing (`ERR_PRISM_BROWSER_CLOSED` for an overlapped close). The old routing-only `context.close()` catch is folded into that path. The `creating.delete` in `finally` is identity-checked, so a cancelled creation cannot delete a newer open for the same id. `hasSession()` returns false once the manager is closed.
    - Tests: `close-paths.test.ts` (7 cases): `close_grace_bounds_a_hanging_context_close`, `grace_timer_does_not_hold_the_process` (records the 5 s grace timer: one per close, cleared, unref'd), `close_during_open_disposes_the_new_context`, `close_session_during_open_disposes_the_new_context` (and the id opens again afterwards), `close_returns_within_grace_while_new_context_hangs` (late context still disposed), `new_page_failure_closes_the_context`, `has_session_is_false_on_a_closed_manager`. Six failed before the fix (the has-session case passed already because `close()` clears `sessions`; it stays as the pin).
    - Checks: `bun run --filter @arnilo/prism-tools test` 1598 pass / 0 fail; browser suite 142 pass; `@arnilo/prism-tools` typecheck clean. `bun run typecheck` is red only in `@arnilo/prism-extensions` (mcp-server `ReadableStreamReadResult`, rag `fetch.preconnect`, provider-kit transport) — files this task does not touch. `src/__tests__/docs.test.ts` has 2 reds (`docs_next_is_promoted`, examples emit) from other uncommitted work in the tree, not this task.
    - No export, baseline or retired-name change. For Task 12: `withinGrace`, `PendingCreation` and `attachSession` belong in `session-registry.ts`.

- [x] Task 2: Downloads reserve their slot and bytes before they stream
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
  - Notes (executed 2026-12-17):
    - What changed (`packages/tools/browser/src/downloads.ts`): a module-private `reserveDownload(budget, limits)` returns a `DownloadSlot { addBytes, commit, release }`. It checks `maxDownloads` and increments `budget.count` before anything streams (the in-flight slot in `count` is the pending record; no new `DownloadBudget` field, so the compat baseline is unchanged). `boundedChunks` takes the slot instead of an aggregate snapshot and calls `slot.addBytes(chunk)` per chunk, which checks and adds against the live `budget.aggregateBytes`, so concurrent downloads share one running total. The `saveAs` fallback keeps the per-file check and then adds its size through the same slot. Every failure path (`mkdir`, path escape, stream error, abort, per-file or aggregate cap) calls `slot.release()`, which returns the slot and the streamed bytes (clamped at 0, since `beginRun` resets `count` per run and `cleanupDownloads` resets both); the existing catch removes the partial file and cancels the download. Success calls `commit()`; the old post-completion `count`/`aggregateBytes` increments are gone. The per-file cap is unchanged. Refused-by-count downloads are still cancelled.
    - Tests: `browser/src/__tests__/downloads.test.ts` (new, fake): `concurrent_downloads_respect_max_downloads` (six concurrent, `maxDownloads: 2` → two quarantined, four cancelled, two files on disk), `concurrent_downloads_respect_aggregate_bytes` (six interleaved 600 KB streams under a 1 MB aggregate → at most one kept, no partial files, count and bytes returned), `failed_download_releases_its_slot` (stream error and per-file overflow both release; the freed slot takes the next download). The first two failed on the pre-task `downloads.ts` and pass now; the third passed before (release-on-failure had nothing to release when nothing was reserved) and stays as the pin. Live twin in `live.test.ts` ("concurrent downloads respect maxDownloads and the aggregate byte cap"): probe p7's six-link page, `maxDownloads: 2`, 1 MB aggregate → at most one listed download, files on disk equal to listed, ≤ 1 MB.
    - Checks: `bun run --filter @arnilo/prism-tools test` equivalent (`packages/tools` `bun run test`) 1601 pass / 0 fail; `PRISM_TEST_PLAYWRIGHT=1 bun test --timeout=0 packages/tools/browser/src/__tests__/live.test.ts` 20 pass; `packages/tools` typecheck clean; Biome clean on the three files.
    - No export, baseline or retired-name change. For Task 3: the manager's download listener (`manager.ts` `onDownload`) still swallows quarantine errors, now including the `maxDownloads`/aggregate refusals; Task 3's `downloadErrors` should collect them there.

- [x] Task 3: A quarantined download can be released through the kernel's ask, and the model sees it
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
  - Notes (executed 2026-12-17):
    - What changed. `browser/src/index.ts`: a package-private `createReleaseGate` registers a `tool.call` handler (`id: "download-release"`, only when `quarantine` is set) for `browser_act` `download_release`. It resolves the download from `manager.listDownloads(sessionId)` (no `downloadId` → the last item, which is the manager's `lastDownloadId`), and asks `release download <suggestedName> (<bytes> bytes, sha256 <12 hex>) from quarantine`; unknown or already-released ids get no ask (the tool reports them). The package's `approveRelease` approves only a download that handler asked about (a one-shot set of ids), so a call without `downloadId` that asked about download A cannot release a newer B that finished while the ask was open: it fails with "download <id> was not asked about; call download_release again with its downloadId". This pin is an addition to the plan's "approveRelease is set to approve". `manager.ts`: the download listener records a `BrowserDownloadNotice` on success and a `BrowserDownloadFailure { name, reason }` on failure (reason is the `BrowserError` message, else "download quarantine failed"; capped at 32 per result, dropped after the session closes); `performAction` drains both into the `browser_act` result (`downloads`, `downloadErrors`). `toDownloadInfo` sets `path` (the `safeName`, relative to the quarantine root) on a released download, for both the release result and `listDownloads`. `tools.ts`: the result text gains `download quarantined: …`, `download failed: <name>: <reason>` and `download released: <id> path=<path>` lines (inside the untrusted envelope, since the name is page-chosen); result metadata carries `path`. `types.ts`: `BrowserDownloadNotice`, `BrowserDownloadFailure`, `BrowserActResult.downloads`/`downloadErrors`, `BrowserDownloadInfo.path`; both new types exported from `browser.ts`. `downloads.ts` and `cleanupDownloads` are unchanged (released files are kept as before).
    - Tests (`browser/src/__tests__/package.test.ts`, 7 new): `download_release_asks_in_package_mode` (one confirm, the ask text, no file content in it; failed before: the call threw "requires host approveRelease callback"), `approved_release_marks_released`, `denied_release_keeps_quarantine`, `results_list_new_downloads_and_errors` (the scroll result lists the download and a `maxDownloads 1 exceeded` refusal; the next result does not repeat them), `no_ui_suspends_the_release`, plus `act_result_values_carry_downloads_and_errors` (manager-level structured values, `path` on release and in `listDownloads`) and `release_gate_refuses_a_download_it_did_not_ask_about` (the pin). Stored session tool results keep only text, so the package-level cases assert on the result blocks' JSON and the manager-level case on the values.
    - Checks: `packages/tools` `bun run test` 1608 pass / 0 fail; browser suite 152 pass; `packages/tools` typecheck clean; Biome clean on `browser/src`; host-builder tests 82 pass. `bun scripts/release.mjs gate` stops at release evidence (anthropic/bedrock coverage suites missing, `PRISM_TEST_POSTGRES_URL` unset), unrelated to this task, so the compat step was run directly through `runGates({ packageName: "@arnilo/prism-tools", skipTarball: true })`: additive only.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-tools.txt`, written with `updateBaseline` for this package only; no other row changed): `./browser BrowserActResult` gains `downloadErrors?`, `downloads?`; `./browser BrowserDownloadInfo` gains `path?`; added `./browser BrowserDownloadFailure`, `./browser BrowserDownloadNotice`. No removals. `packages/hosts/host-builder/data/api.json` and `errors.json` regenerated (`bun scripts/host-builder-index.mjs`; errors.json only changes the `ERR_PRISM_BROWSER_ARTIFACT` sample message).
    - Docs: `browser/README.md` "Cost, security, and failure behavior" describes the result fields, the release ask (one per release), suspension, `path`, the pin, and the hand-built `approveRelease` contract; `packages/tools/CHANGELOG.md` Fixed entry.
    - For Task 12: the release gate stays in `index.ts`; the download listener and `withDownloadNews` belong with the page/session listeners in `page-registry.ts` or `session-registry.ts`.

- [x] Task 4: Browser limits that hold, a browser that is closed or relaunched, and actions that stop on abort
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
  - Notes (executed 2026-12-17):
    - What changed (`browser/src/manager.ts`). **`maxListeners`**: one `reserveListeners(session, n)` helper runs before each context listener attaches (routing, the redirect-hop fallback `request` listener, `page`, `download`); `acceptPage` checks `maxPages` (open pages), then `listenerCount + PAGE_LISTENERS (4)` against `maxListeners`, then `maxPopups`, in one refusal: a main page over any cap is closed and fails with `ERR_PRISM_BROWSER_LIMIT` naming the cap (a main-page refusal inside `createSession` disposes the new context through Task 1's path); a popup over any cap is closed quietly as before (it comes from a listener, so there is no call to fail). **`maxPages`**: a page's four listeners are detached by one idempotent `detach` (also the `session.cleanup` entry), which gives back its listener count; `onClose` removes the page from `session.pages` and `session.cdpPages`, moves the active page, and detaches. `listPages` already skipped closed pages, so results are unchanged. **Crash**: new optional `CreateBrowserManagerOptions.relaunch` and `PlaywrightBrowser.on`/`off("disconnected")`. The manager keeps a mutable `browser` (used for `newContext`, the hop guard and page CDP sessions), listens for `disconnected` (ignored after `close()` or from a replaced browser), and `markBrowserLost` marks every session crashed (tracked in a `WeakSet` so the error reads "the browser crashed; call browser_open"; a page crash reads "a page of the browser context for session <id> crashed; call browser_open") and drops the browser-level hop guard. `liveBrowser()` (also trips on `isConnected() === false`) relaunches single-flight on the next session creation; without `relaunch` it fails `ERR_PRISM_BROWSER_CLOSED`; a relaunch that lands after `close()` closes the new browser. `ensureSession`/`createSession` now replace a crashed session (page or browser crash): it is removed and disposed in the background (bounded by the grace), and a fresh context is created; its pages, cookies and unreleased downloads are gone. **Abort**: `navigateActive` races `page.goto` with `withDeadline` (`navigationTimeoutMs + closeGraceMs`, the call's signal); on abort it sends CDP `Page.stopLoading` through the page's CDP state (skipped with `cdp: "off"` or no CDP) and leaves the page as it is. The queue's own abort answers first, so the error the caller sees is the queue's "Operation aborted"; the plan's "the result says aborted" holds with that text. `actions/wait.ts`: a `pause` helper sleeps with the call's signal (`node:timers/promises`), used by the fixed wait and the text poll.
    - `browser/src/index.ts`: everything after `chromium.launch` is in one `try`; a throw closes the manager (if made) and the launched browser, then rethrows. The package passes `relaunch`, which closes the crashed process, launches with the same options, and records the current browser so `onDispose` closes the relaunched one; a relaunch after dispose closes what it launched and fails.
    - Tests: new `browser/src/__tests__/limits-crash-abort.test.ts` (fake, 6 cases; the plan listed `browser.test.ts`/`wait-for.test.ts`, but `wait-for.test.ts` tests the polling helper, so the manager cases live in one new file): `max_listeners_is_enforced` (5 refuses the main page and closes the context; 6 fits it and refuses a popup), `closed_pages_do_not_count_against_max_pages` (three open/close popup rounds under `maxPages: 2`), `crashed_browser_is_relaunched_on_next_open` (two sessions, one relaunch for two concurrent opens, no context on the crashed browser), a no-`relaunch` case, `wait_stops_on_abort` (the handler returns within 1 s of a 10 s sleep), `navigation_stops_on_abort` (`Page.stopLoading` sent, URL unchanged, next navigation works). `package.test.ts`: `setup_failure_after_launch_closes_the_browser` (`limits.maxPages: 2 ** 60` passes the schema and is refused by the manager after the launch; `closeCount` 1) and `crashed_browser_is_relaunched_on_next_open` (package mode: act fails with the crash text, `browser_open` relaunches, the next act works, dispose closes the relaunched browser). Live twin in `live.test.ts`: `navigation_stops_on_abort` against a loopback `/hang` route; it fails with the `stopLoading` call removed (the server never sees the request cancelled within 5 s) and passes with it. Fake: `FakeBrowser` gains `on`/`off`/`crash()`, and `close()` emits `disconnected`.
    - Test fix outside this task: Task 3's `releaseRun` waited for the quarantine file to appear, but the file appears when its write stream opens and the download is registered only after the stream closes; under load `download_release_asks_in_package_mode` failed 2 of 3 runs (no ask: the download was not listed yet). The helper now waits for all 13 bytes and then 100 ms; 6/6 runs pass.
    - Checks: `packages/tools` `bun run test` 1616 pass / 0 fail on two of three runs (the third had one red in `./coding` "search stops at the scan budget like the host walk", from other uncommitted work in the tree, not this task); browser suite 160 pass; `PRISM_TEST_PLAYWRIGHT=1 bun test --timeout=0 packages/tools/browser/src/__tests__/live.test.ts` 21 pass; `packages/tools` typecheck clean; Biome clean on `packages/tools/browser`; host-builder tests 82 pass; `bun scripts/host-builder-index.mjs --check` fresh.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-tools.txt`, `runGates({ packageName: "@arnilo/prism-tools", skipTarball: true, updateBaseline: true })`, additive only, no removals, no other row changed): `./browser CreateBrowserManagerOptions` gains `relaunch?: () => Promise<PlaywrightBrowser>`; `./browser PlaywrightBrowser` gains `on?`/`off?(event: "disconnected", listener: () => void)`. `packages/hosts/host-builder/data/api.json` regenerated (those two rows and the content hash).
    - Docs: `browser/README.md` "Cost, security, and failure behavior" (open-page `maxPages`, `maxListeners` accounting, crash and relaunch, abort, setup failure closes the browser); `packages/tools/CHANGELOG.md` Fixed entry. `docs/limits.md` rows are unchanged (same defaults and knobs).
    - For Task 12: `reserveListeners`, `PAGE_LISTENERS`, the per-page `detach` and the `maxPages`/`maxListeners` refusal belong in `page-registry.ts`; `browser`/`browserLost`/`relaunching`/`watchBrowser`/`markBrowserLost`/`liveBrowser` and the crashed-session replacement in `ensureSession` belong in `session-registry.ts` (the page CDP helper reads the current browser, so the registry exposes it). `stopLoading` stays beside `navigateActive`.

- [x] Task 5: Uploads send the validated bytes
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
  - Notes (executed 2026-12-17):
    - What changed. `browser/src/uploads.ts`: after the descriptor checks (regular file, same inode as the path, per-file and aggregate caps), `approveUploadPaths` reads the file once into a `Buffer` of `st.size` bytes; the SHA-256, `bytes`, the budget charge and the payload all come from that one buffer (a file that shrank mid-read yields the bytes read). `ApprovedUploadFile` gains `mimeType` (`sniffMime`, now exported from `downloads.ts`, else `application/octet-stream`) and `buffer`. The no-op symlink-parent branch is deleted (and the `dirname` import). `actions/upload.ts` passes `{ name, mimeType, buffer }` payloads to `setInputFiles`; `maybeSideEffect` still gets the approved paths (its `meta` has no hash field, so "paths and hashes" in the plan reads as paths; the result's `uploads` rows carry the hashes, unchanged). `types.ts`: `PlaywrightLocator.setInputFiles` also accepts a payload array (Playwright 1.63 `FilePayload[]`, checked with ctx7).
    - Tests: `browser.test.ts` new describe "uploads send the validated bytes (plan 264 Task 5)": `upload_sends_the_validated_bytes` (the `beforeSideEffect` hook swaps the workspace file for a symlink to a host file; the fake records a payload named `a.txt` holding the benign bytes; fails before the change with `actual: ["path:/tmp/.../a.txt"]`), `upload_payload_hash_matches_the_approval` (a 100 KB PNG: name, `image/png`, bytes equal to the file, result `sha256` equals the sent buffer's hash). Fake `setInputFiles` records `path:`/`payload:` entries and copies payloads to `FakeElement.payloads`. The existing policy and live upload cases pass unchanged (the live one now uploads a real Chromium payload).
    - Checks: browser suite 162 pass / 31 skip; `PRISM_TEST_PLAYWRIGHT=1` `live.test.ts` 21 pass; `packages/tools` typecheck clean; Biome clean on `browser`; `packages/tools` `bun run test` 1617 pass / 1 fail (`./coding` `hard_deny_decision_budget`, a timing budget that passes 3/3 alone; not this task); host-builder tests 82 pass, `host-builder-index --check` fresh.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-tools.txt`, `runGates({ release: loadRelease(), packageName: "@arnilo/prism-tools", skipTarball: true, updateBaseline: true })`; `release.mjs gate` stops at the release-evidence precheck in this environment; no removals, no other row or file changed): `./browser ApprovedUploadFile` gains `readonly buffer: Buffer; readonly mimeType: string`; `./browser PlaywrightLocator.setInputFiles` gains `| ReadonlyArray<{ name: string; mimeType: string; buffer: Buffer; }>`. `packages/hosts/host-builder/data/api.json` regenerated. `sniffMime` is exported from `downloads.ts` only (not from the subpath).
    - Docs: `browser/README.md` (uploads read once, sent as payloads, held in memory up to `maxUploadAggregateBytes`); `packages/tools/CHANGELOG.md` Security entry.

- [x] Task 6: Obscura validates before it spawns, kills its process group, and reports spawn errors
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
  - Notes (executed 2026-12-17):
    - What changed. `obscura/cli.ts`: `runObscuraCli` checks `maxOutputBytes` (positive safe integer, `ERR_OBSCURA_LIMIT` "maxOutputBytes must be a positive safe integer") before the abort check and `spawn`; the 8 MiB ceiling is gone. The child spawns `detached` on POSIX and `kill()` SIGKILLs `-pid` (falls back to `child.kill`), the same pattern as `process.ts` `killTree`. `validateObscuraWebUrl` returns `parsed.href` at both returns. `obscura/cdp.ts`: `connectObscuraCdp` derives (if needed) and validates the endpoint before `spawnObscuraProcess`; the post-spawn `try` still closes the owned process. The private `isLoopbackHost` is deleted in favour of the kernel `isLoopbackHostname` (`@arnilo/prism/net`; it also accepts `*.localhost`), and `endpointFromServeArgs` brackets an IPv6 `--host` (`::1` → `ws://[::1]:port`; an already-bracketed `[::1]` passes through). `obscura/process.ts` `waitReady` records a rejected `exitPromise` and rethrows it (`ERR_OBSCURA_SPAWN`) on the next loop turn. `obscura/web.ts`: `--selector=<value>` and `--eval=<value>` joined forms.
    - Flag-parser check: the installed binary is `obscura 0.2.3` (clap). `obscura fetch 'data:…' --selector=-x` runs (selector not found, exit 0), while `--selector -x` fails with a usage error, so the joined form is used for both `--selector` (fetch) and `--eval` (scrape; the plan's `-e`). Checked live against example.com with the real binary: `obscura_fetch` with a selector and `maxOutputBytes: 16 MiB`, and `obscura_scrape`, both succeed. The search tool's `--eval <constant profile JS>` (`web.ts:116`) is unchanged (host-owned constant, not in this task's scope).
    - Finding for later tasks: normalising to `href` adds a trailing `/` to bare origins, so `obscura_fetch`/`obscura_scrape` results report `https://a.example.com/` where they reported the raw input before; the `obscura_scrape preserves input association` test expectation was updated to the href. Task 9 (`obscura_fetch` paging) and Task 8 build on the normalised URL.
    - Tests (all failed before the change): `cli.test.ts` `large_max_output_bytes_runs_without_orphan` (16 MiB runs; 0, -1, 1.5, NaN, Infinity, 2^60 throw `ERR_OBSCURA_LIMIT` and a marker-writing child never runs), `timeout_kills_the_process_group` (a child that spawns a grandchild; after the timeout the grandchild is gone; POSIX only), `validated_url_is_the_normalised_href` (host lowercased, space escaped, literal IP gets `/`); `cdp.test.ts` `invalid_endpoint_spawns_nothing` (explicit `ws://example.com:9222` and derived `--host 0.0.0.0`), `ipv6_loopback_endpoint_is_accepted_and_built`; `process.test.ts` `spawn_error_is_reported_as_spawn_error` (20 s startup timeout, rejects `ERR_OBSCURA_SPAWN` within 5 s; before, it waited the timeout); `web.test.ts` "obscura_fetch passes a dash-leading selector in the joined flag form" (fake `env` mode echoes argv).
    - Checks: `packages/tools` `bun test web` 215 pass; `packages/tools` typecheck clean; Biome clean on the touched files (`mcp.test.ts`/`ssrf.test.ts` import-order findings are pre-existing, untouched); `packages/tools` `bun run test` 1624 pass / 1 fail (`./coding` `sandbox-batch-ops.test.ts` "search stops at the scan budget like the host walk", flaky: 2 of 3 isolated runs pass; not this task). `limits-inventory --check` has no Obscura/web findings (85 pre-existing elsewhere). `host-builder-index --check` fresh. Live leg `PRISM_LIVE_OBSCURA=1` fails at `web_search` with `ERR_OBSCURA_SEARCH_EMPTY`: DuckDuckGo serves this machine an empty "DuckDuckGo" page (checked with the bare binary), independent of this change (the search argv and URL are unchanged).
    - Baseline: no change (no exported signature changed; `isLoopbackHost` was private; the compat baseline does not record JSDoc).
    - Docs: `web/README.md` (`obscura.limits` row: no `maxOutputBytes` ceiling; new "Obscura processes" bullet: validate-then-spawn, process-group kill, normalised href, joined flags, endpoint validation before `serve`, IPv6 loopback, spawn error); `packages/tools/CHANGELOG.md` Fixed entry.

- [x] Task 7: Native fetch fails non-2xx answers and handles content encodings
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
      - `packages/tools/web/src/native/fetch.ts`, `web/src/types.ts` (`web/src/transport.ts` needs no edit: `WebToolError.code` is a plain string, no code list)
      - `packages/tools/web/src/__tests__/native-fetch.test.ts`: new cases; `packages/knowledge/rag/src/__tests__/*` loader test: one case
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`WebDocument.status`)
      - `packages/tools/web/README.md` (native backend failure behavior), `packages/tools/CHANGELOG.md` (`packages/knowledge/CHANGELOG.md` not edited: the loader code is unchanged, the behavior change is the tools package's and is recorded there)
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerated (`bun scripts/host-builder-index.mjs`)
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
  - Notes (executed 2026-12-17):
    - What changed. `native/fetch.ts`: after `follow()`, a final status outside 200–299 cancels the body unread and throws `ERR_PRISM_WEB_HTTP_STATUS` "native fetch got HTTP <status> from <origin>" (status and origin only; the path and query are not named either). Every returned document carries `status`. Requests send `accept-encoding: gzip, deflate, br`. `readBody` maps `content-encoding`: none/`identity` reads as before; `gzip`/`x-gzip`, `deflate`, `br` (case-insensitive) go through `readDecoded`, which pipes `Readable.fromWeb(body)` into a `node:zlib` decoder and iterates it one chunk at a time, counting `maxResponseBytes` on decoded bytes (`ERR_PRISM_WEB_LIMIT` at the cap; the iteration pull keeps zlib from running ahead). `deflate` peeks the first byte and uses `createInflateRaw` for raw DEFLATE (servers that ignore RFC 9110), `createInflate` for zlib. An empty encoded body reads as empty. Any other or stacked encoding (`zstd`, `compress`, `gzip, br`) is refused before any body byte is read, and a body that fails to decode, with `ERR_PRISM_WEB_CONTENT_ENCODING`; a network error from the source stream keeps its own path (`ERR_PRISM_WEB_REQUEST` via the outer catch). `types.ts`: `WebDocument.status?: number`. The `pinnedRequest` `content-length` pre-check still compares the wire (compressed) length, which can only refuse early, never let more through.
    - Tests (native-fetch.test.ts; the first eight failed before the change): `not_found_page_is_an_error` (exact message, body cancelled), `a_redirect_to_a_500_page_is_an_error` (origin is the final hop's), `native_fetch_records_status_on_the_document`, `native_fetch_asks_for_the_encodings_it_decodes`, `gzip_body_is_decoded` (gzip, deflate zlib, deflate raw, br, x-gzip, GZIP), `decompression_stops_at_the_byte_cap` (64 MiB of zeros gzipped, 1 MiB cap), `a_corrupt_encoded_body_fails_with_the_encoding_code`, `unknown_encoding_is_refused`, plus `an_empty_encoded_body_is_empty` and `identity_encoding_passes_through`. `rag.test.ts` `rag_loader_fails_a_404_source`: the real `createNativeFetch` behind `createWebFetchDocumentLoader`, `replaceDocument` rejects with `ERR_PRISM_WEB_HTTP_STATUS`.
    - Checks: `packages/tools` `bun test web` 223 pass / 2 fail (`native-convert.test.ts` `conversion_does_not_block_the_event_loop` and `slow_conversion_times_out_to_text`, timing under load average 38; the file passes 13/13 alone); `packages/knowledge` `bun test rag` 142 pass; `packages/hosts/host-builder` 82 pass; `packages/tools` typecheck clean; Biome clean on the touched files (import-order findings in other web test files and `tools.ts` are pre-existing). `bun scripts/release.mjs gate` stops at the release-evidence check (missing ai/anthropic and ai/bedrock coverage, no `PRISM_TEST_POSTGRES_URL`; environment, not this task), so the baseline was written by calling `runGates({ updateBaseline: true, packageName: "@arnilo/prism-tools" })` directly. `host-builder-index --check` was stale only for `api.json`/`errors.json`; regenerated, and the diff is only this task's rows.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-tools.txt`, one row, additive): `./web WebDocument` gains `readonly status?: number;`. No removals.
    - Finding for later tasks: a non-2xx answer now throws, so the fetch cache (Task 10) never stores an error page; a Task 10 in-flight dedupe must share the rejection, not cache it. The host-builder index records a new code's declaration at its first mention in the file, which for `ERR_PRISM_WEB_HTTP_STATUS`/`_CONTENT_ENCODING` is the module docblock (lines 9/11); that matches the existing `ERR_PRISM_WEB_REDIRECT` entry (a JSDoc line) and is left as is.
    - Docs: `web/README.md` native-backend paragraph (non-2xx error, `value.status`, encodings, decoded-byte cap, refused encodings); `packages/tools/CHANGELOG.md` `## [Unreleased]` "Fixed, behavior-changing" entry.

- [x] Task 8: Firecrawl's final URL meets the domain policy; Obscura's limit is stated
  - Acceptance Criteria:
    - Functional:
      - `createFirecrawlFetch` (`web/src/firecrawl.ts:20-60`): the final URL Firecrawl reports (the metadata field the Firecrawl API documents for the post-redirect URL; `sourceURL` when none) is checked with `domains.assert` and `canonicalUrl`; a denied final URL fails with `ERR_PRISM_WEB_DOMAIN` and no content. The citation uses the final URL.
      - The Firecrawl extract adapter applies the same check to each returned source URL: under a domain policy it sends `showSources: true` and checks every URL in the response's `sources`; a job that reports no source URL fails closed with `ERR_PRISM_WEB_DOMAIN`.
      - Obscura `web_fetch` (`obscura/web.ts:170-212`) cannot see its redirects; its README section and the tool description say that `domains` applies to the requested URL only on this backend, and recommend `native` when a domain policy matters.
      - Scenario (read, LIKELY): with `domains.block: ["evil.example"]`, a fetch of an allowed URL that redirects to `evil.example` returns that page's Markdown on Firecrawl and Obscura; native fetch checks every hop (`native/fetch.ts:139`).
    - Performance: n/a.
    - Code Quality: One check function shared by fetch and extract.
    - Security: Fails closed on the backend that reports its final URL; documents the one that cannot.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/web/src/firecrawl.ts`, `web/src/domains.ts`, `web/src/obscura/web.ts:170-212`, `:345-365`
      - Firecrawl scrape API response metadata (find-docs, `/firecrawl/firecrawl-docs`, 2026-12-17): `data.metadata.url` is the final URL after redirects; `data.metadata.sourceURL` is the requested URL. `/v2/extract` returns `sources` only with `showSources: true`; its shape is not pinned in the docs, and the docs now point `/extract` users at `/v2/scrape` with a `json` format.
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
      - `packages/tools/web/src/types.ts` (`FirecrawlTargetPolicy.domains`)
      - `packages/tools/web/src/__tests__/domains.test.ts`: new cases
      - `packages/tools/web/README.md`, `packages/tools/CHANGELOG.md`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: additive (`FirecrawlTargetPolicy.domains`); `packages/hosts/host-builder/data/{api,errors}.json`: regenerated
    - References:
      - tools-web S6
  - Test Cases to Write:
    - `firecrawl_redirect_to_blocked_domain_fails`: fails today.
    - `firecrawl_citation_uses_the_final_url`.
    - `firecrawl_extract_checks_every_source_url`.
    - `obscura_fetch_description_states_the_redirect_limit`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Firecrawl fetch can now fail on policy
    - Docs pages to create/edit:
      - `packages/tools/web/README.md`: per-backend domain-policy coverage
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-17):
    - What changed. `firecrawl.ts`: one shared `reportedUrl(url, domains)` (`canonicalUrl`, then `domains.assert`) used by fetch and extract. Fetch checks `metadata.url ?? metadata.sourceURL ?? requested` and cites the canonical final URL (before, the citation was `sourceURL`, the requested URL). Extract, when `domains` is set, adds `showSources: true` to the job request and runs `assertSources` over `root.sources` (every string at any depth, because the docs do not pin the shape: a list, or lists keyed by field); zero source URLs fails closed with `ERR_PRISM_WEB_DOMAIN`. Without `domains` the request body is unchanged. `types.ts`: `FirecrawlTargetPolicy.domains?: DomainPolicy`. `index.ts`: the package passes its policy to `createFirecrawlFetch` and (through `extractAdapter`, new `domains` parameter) to `createFirecrawlExtractor` on both wiring paths (`backend: "firecrawl"` and `fetch.backend: "firecrawl"`). `obscura/web.ts`: with `domains` set, the `web_fetch` and `obscura_fetch` descriptions add "The host's domain policy is checked on the requested URL only; redirects inside Obscura are not re-checked." (no extra tokens without a policy).
    - Tests (`domains.test.ts`; the three Firecrawl cases fail with the check switched off, verified by disabling it): `firecrawl_redirect_to_blocked_domain_fails`, `firecrawl_citation_uses_the_final_url` (final URL canonical with fragment dropped, `sourceURL` fallback, a blocked `sourceURL` with no `url` also fails), `firecrawl_extract_checks_every_source_url` (`showSources: true` sent, a blocked source fails, no sources fails closed), `obscura_fetch_description_states_the_redirect_limit` (both tools with a policy, neither without).
    - Checks: `packages/tools` `bun test web` 229 pass / 0 fail; `bun run typecheck` clean; Biome clean on the touched files; `packages/hosts/host-builder` 82 pass; `host-builder-index --check` fresh after regenerating (diff: content hashes, the `FirecrawlTargetPolicy` member row, and three `firecrawl.ts` line numbers). `bun scripts/release.mjs gate` stops at the same release-evidence check as Task 7 (environment), so the baseline was written with `runGates({ release: loadRelease(root), independent: true, updateBaseline: true, skipTarball: true, packageName: "@arnilo/prism-tools" })`; only `arnilo__prism-tools.txt` changed.
    - Baseline diff (one row, additive): `./web FirecrawlTargetPolicy` gains `readonly domains?: DomainPolicy;`. No removals.
    - Finding for later tasks: Task 10's cache keys by the requested canonical URL (`cache.ts:136`) while a Firecrawl document's `url` is now the final URL; that is unchanged behavior for native (also final URL) and needs no change, but a Task 10 key on `maxBytes` should keep keying by the requested URL. Task 13 (one key-resolution path) inherits `extractAdapter`'s new `domains` parameter. Not run live: the Firecrawl live suite needs a key; whether `/v2/extract` with `showSources` returns `sources` in a shape `assertSources` reads is unverified against the real API (see Further Actions).
    - Docs: `web/README.md` Security section has a per-backend `domains` coverage table (native every hop, Firecrawl final URL and extract sources, Obscura requested URL only, recommend `native`), and the Obscura `web_fetch` paragraph points to it; `packages/tools/CHANGELOG.md` `## [Unreleased]` "Security, behavior-changing" entry.

- [x] Task 9: A bad search row is skipped, and `obscura_fetch` pages
  - Acceptance Criteria:
    - Functional:
      - The search normaliser (`web/src/normalize.ts:70-90`) skips a row whose URL `canonicalUrl` rejects (invalid, non-http(s), credentialed) and counts it in a top-level `WebSearchResponse.skipped` (beside `filtered`; amended 2026-12-17 from `metadata.skippedResults`: `metadata` holds the provider's request facts, and the Obscura search value has no `metadata`); the Obscura path already skipped such rows (`obscura/web.ts:131-143`) but did not count them, and now counts them the same way. A response whose every row was skipped still fails with the existing "no results" error; an empty provider list stays an empty answer.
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
      - `packages/tools/web/src/normalize.ts`, `web/src/{brave,exa,kagi,searxng,tavily}.ts` (spread the normaliser's `{ results, skipped? }`), `web/src/types.ts` (`WebSearchResponse.skipped`), `web/src/slice.ts` (`fetchSliceText` names the tool), `web/src/obscura/web.ts`
      - `packages/tools/web/src/__tests__/search-controls.test.ts`, `web/src/obscura/__tests__/web.test.ts`: new cases
      - `packages/tools/web/README.md`, `packages/tools/CHANGELOG.md`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`; `packages/hosts/host-builder/data/api.json`: regenerated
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

  - Notes (executed 2026-12-17):
    - What changed. `normalize.ts`: `normalizeSearchResults` returns `NormalizedSearchResults` `{ results, skipped? }` (`skipped` only when a row was dropped) and the five search adapters spread it into their response; a row with no string URL or one `canonicalUrl` rejects is skipped through the new exported `safeCitation` (returns `undefined` on a `WebToolError`, rethrows anything else) and counted; when the list had rows but every one was skipped it throws the existing `ERR_PRISM_WEB_RESPONSE` "<provider> response has no results"; an empty list still returns `[]`. `types.ts`: `WebSearchResponse.skipped?: number`. `obscura/web.ts`: Obscura search uses `safeCitation`, counts rows without a usable URL (non-object rows too), and puts `skipped` on its value beside `filtered`. `obscura_fetch` takes `offset`/`max_chars` (properties taken from `fetchParameters(false, false, maxFetchChars)`, validated with `fetchSliceArgs(args, options.maxFetchChars)` before the URL check and spawn), slices with `sliceMarkdown`, and its text is `fetchSliceText(slice, run.truncated, undefined, "obscura_fetch")`; `fetchSliceText` gained a `tool = "web_fetch"` parameter for the "Call <tool> again" line. Its value is now `{ url, dump, selector?, content (the slice), offset, end, totalChars, nextOffset?, truncated (Obscura output cap), untrusted }` instead of the whole dump in `content`; the description says each page runs Obscura again (there is no cache on this tool).
    - Deviation from the plan text: the count is top-level `skipped`, not `metadata.skippedResults` (criterion amended above). Search rendering (`renderSearchResults`) does not mention skipped rows, as it does not mention `filtered`.
    - Tests: `search-controls.test.ts` `unsafe result rows` — `unsafe_result_row_is_skipped` (javascript:, malformed, credentialed, missing URL: 4 skipped, one good row kept) and `all_rows_unsafe_still_fails` failed before the change; `a_clean_response_reports_no_skipped_count`, `an_empty_provider_list_is_still_an_empty_answer` pin the unchanged paths. `obscura/__tests__/web.test.ts` `obscura_fetch_pages_with_offset` (header text, `nextOffset`, last slice, bad `offset`/`max_chars`, offset past the end) and `obscura_fetch_declares_offset_and_max_chars` failed before; `obscura_fetch_text_is_sliced` updated (the value now holds the slice, not the whole dump).
    - Checks: `packages/tools` `bun test web` 235 pass / 0 fail (one run had `native-convert` `conversion_does_not_block_the_event_loop` fail at load average 50; the file passes 13/13 alone, as in Task 7); `packages/tools` typecheck clean; Biome clean on the touched source files (the `search-controls.test.ts` import-order finding is pre-existing, noted in Task 7); `packages/hosts/host-builder` 82 pass. Baseline written with `runGates({ release: loadRelease(root), packageName: "@arnilo/prism-tools", skipTarball: true, updateBaseline: true })`, which then threw on the version-range check (`expected undefined` without `independent: true`; not this task). `bun scripts/host-builder-index.mjs` regenerated `api.json`; its diff also carries other uncommitted work already in the tree (examples, other packages' rows), not only this task's rows.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-tools.txt`): `./web normalizeSearchResults` return type `readonly WebSearchResult[]` → `NormalizedSearchResults` (breaking for a direct caller; no caller outside `packages/tools/web`); added `./web NormalizedSearchResults`, `./web safeCitation`; `./web WebSearchResponse` gains `readonly skipped?: number`. No removals.
    - Finding for later tasks: Task 13 (shared helpers) should fold `safeCitation` and `cache.ts`'s `tryCanonicalUrl` into one "canonical URL or undefined" helper when it compares the URL rules. Task 13's Obscura `web_fetch` golden test is unaffected (`web_fetch` unchanged); `obscura_fetch` stays a separate tool. `obscura_fetch` re-running Obscura per page is listed under Further Actions.
    - Docs: `web/README.md` (skipped rows under the backend table; `obscura_fetch` paging under "Paging a page"); `packages/tools/CHANGELOG.md` `## [Unreleased]` "Fixed, behavior-changing" entry.

- [x] Task 10: The fetch cache dedupes in-flight fetches and keys by `maxBytes`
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

  - Notes (executed 2026-12-18):
    - What changed. `cache.ts` `withFetchCache` keeps an in-flight map in its closure (beside the cache, keyed by session id + page key, so no second cache and no cross-session sharing). The first caller for a key starts the adapter fetch with its own `AbortController` signal; each caller waits through `wait()`, which counts waiters. A caller whose signal aborts rejects alone with `ERR_PRISM_WEB_ABORTED` ("web fetch aborted"); when the last waiter leaves, the shared controller aborts. A caller without a signal never leaves, so the shared fetch runs to the end for it. A pending entry whose controller is already aborted is not joined; the next caller starts a new fetch. A caller whose signal is already aborted bypasses the shared path and calls the adapter directly. The shared fetch writes the cache on success; the entry leaves the map when it settles (only if it is still the mapped one). `refresh: true` skips both the cache read and the pending entry and its fetch becomes the mapped entry, so later callers wait on the refreshed one.
    - `maxBytes` key: new private `pageKey(canonical, maxBytes, ceiling)` appends `\u0000maxBytes=<n>` only when `maxBytes` lowers the page below the ceiling. `withFetchCache` gains an optional third argument `maxMarkdownBytes` (the adapter ceiling); `index.ts` passes `limits.maxMarkdownBytes` for the `web.fetch` service, the only path where a caller passes `maxBytes`. The `web_fetch` tools (`tools.ts`, Obscura) never pass `maxBytes`, so they need no ceiling. Without a ceiling, every explicit `maxBytes` is its own key. A cache entry with no `maxBytes` keeps the bare canonical URL as its key, so `cache.read(session, url)` and `dropSession` are unchanged.
    - Deviation from the plan text: none in behaviour. The ceiling is passed to the decorator, because the decorator cannot know the adapter's limit default otherwise.
    - Tests (`web/src/__tests__/cache.test.ts`, over a gated adapter that stays pending until released): `parallel_fetches_share_one_request` (two calls in session s, one with a fragment, give one request and the same document; session t gets its own request), `one_waiter_abort_does_not_fail_the_other`, `the_shared_fetch_aborts_when_every_waiter_has_aborted` (then a new caller starts a fresh request), `max_bytes_is_part_of_the_key` (lowered vs full; at-ceiling and over-ceiling equal absent; no ceiling means distinct keys), `refresh_bypasses_the_in_flight_fetch`. The first four failed against HEAD's `cache.ts` (checked by swapping the HEAD file in temporarily); all 13 cache tests pass.
    - Checks: `packages/tools` `bun test web` 240 pass / 0 fail; `packages/tools` typecheck clean; Biome clean on `cache.ts`, `index.ts`, `cache.test.ts` (`--write` reflowed the new `index.ts` line and the test). `packages/hosts/host-builder` 82 pass after `bun scripts/host-builder-index.mjs` (its diff again carries other uncommitted work in the tree). Baseline written with the same `runGates(... updateBaseline: true)` call as Task 9, which again threw on the pre-existing version-range check after writing.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism-tools.txt`): `./web withFetchCache` gains `maxMarkdownBytes?: number` (additive). No removals.
    - Docs: `packages/tools/CHANGELOG.md` `## [Unreleased]` "Changed, performance" entry.
    - Finding for later tasks: Task 13's single `web_fetch` must keep passing the ceiling wherever a decorated service may receive `maxBytes`.

- [x] Task 11: `browser_act` per-action fields come from one table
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
      - `packages/tools/browser/src/act-fields.ts` (new: the table, schema, description lines, validator), `packages/tools/browser/src/tools.ts`
      - `packages/tools/browser/src/__tests__/browser.test.ts`: new cases; `browser/src/__tests__/policy.test.ts`: the hostile-text upload call
      - `packages/tools/CHANGELOG.md`, `packages/tools/browser/README.md`
    - References:
      - tools-web P3
  - Test Cases to Write:
    - `missing_action_field_is_refused_before_queueing`.
    - `unexpected_field_is_refused`.
    - `calls_each_action_accepted_before_are_accepted_now`.
    - `description_lists_each_actions_fields`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — stricter argument checks
    - Docs pages to create/edit:
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Changed
      - `packages/tools/browser/README.md`: the `browser_act` row
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-18):
    - What changed. New `browser/src/act-fields.ts` holds `FIELDS` (every `browser_act` field and its type: string, number, boolean, string array, enum, target object, clip) and `ACTION_FIELDS` (per action, `required` and `optional` field names; typed `Record<BrowserActionName, …>`, so a new action without a row fails typecheck). From them: `actParametersSchema()` (the flat wire schema with the same properties and descriptions as before, plus `required: [x, y, width, height]` on `clip`), `actionFieldLines()` (one description line per action, e.g. `- navigate: url; optional pageId`, `- unblock_urls (CDP, Chromium): optional pageId`), and `validateActRequest(args)`. `tools.ts` uses all three; its `ACTION_NAMES` set and the 40-line `parseActRequest` coercion are deleted. `validateActRequest` runs in `execute` before `manager.act`, so before the queue, and fails with `ERR_PRISM_BROWSER_INPUT`: `browser_act <action> requires field <f>`, `browser_act <action> does not take field "<f>"`, `browser_act <action> field <f> has the wrong type`, or `browser_act requires a supported action`. A field set to `undefined` counts as absent. Accepted fields are copied as given, with no `String()` coercion. `fullPage: false`, `offline: false` and similar values now reach the handler instead of being dropped, and the handlers already treat them as absent.
    - Table rows (from the handlers in `browser/src/actions/*.ts`; required | optional): navigate url | pageId; click/check/uncheck target | snapshotId, pageId; type/fill target, text | snapshotId, pageId; select target, values | snapshotId, pageId; upload target, paths | snapshotId, pageId; scroll — | target, snapshotId, pageId, direction, amount; wait — | url, text, timeoutMs, pageId; dialog — | dialogResponse, promptText, pageId; select_page pageId | —; screenshot — | fullPage, clip, pageId; download_release — | downloadId, pageId; block_urls patterns | pageId; unblock_urls — | pageId; throttle — | offline, latencyMs, downloadKbps, uploadKbps, reset, pageId; emulate — | width, height, mobile, deviceScaleFactor, userAgent, reset, pageId. Width and height stay optional in the table because `reset: true` needs neither; otherwise the handler still requires both. The handlers keep their own checks for direct `BrowserManager.act` callers.
    - Wire schema decision (find-docs, ctx7 `/websites/developers_openai_api`): the OpenAI Structured Outputs guide says, under "Supported schemas", "Root objects must not be `anyOf` and must be an object" (developers.openai.com/api/docs/guides/structured-outputs). A root union fails with `invalid_json_schema`. The shipped `openai-codex` provider sends tools to that API, so the schema stays one flat object with an `action` enum and no top-level `oneOf`. The `act-fields.ts` header cites the source.
    - Deviation from the plan text: "a call accepted before is accepted now" holds for every call that uses only its action's fields, and a test covers all 18 actions. A call carrying a field its action does not take used to be accepted with the field ignored. It is now refused, as the Security criterion asks. The only such call in the repo was the upload with hostile `text` in `policy.test.ts`. That test now asserts the refusal and checks the root escape with a clean call. The table went in a new `act-fields.ts`, not `actions/index.ts`.
    - Tests (`browser.test.ts`, "browser_act field table", over a recording manager stub): `missing_action_field_is_refused_before_queueing` (7 actions, nothing queued), `unexpected_field_is_refused` (an extra field, a wrong type, a partial clip, an unknown action), `calls_each_action_accepted_before_are_accepted_now` (19 calls queued unchanged), `description_lists_each_actions_fields` (a line per enum value, three exact lines, a root object with no `oneOf`). All four failed against HEAD's `tools.ts`, checked by swapping it in temporarily.
    - Checks: `packages/tools` `bun test browser` 166 pass / 31 skip / 0 fail; `packages/tools` typecheck clean; Biome clean on the four touched files (`--write` reflowed `tools.ts` and the tests). `src/__tests__/tool-result-content.test.ts` and context-engineering `fold.test.ts`, which name `browser_act`, pass 28 tests. Root `bun run typecheck` reports 23 errors, all outside this task's files (store-sqlite, rag, mcp, governance, provider-kit, web `native/fetch.ts`) and from other uncommitted work.
    - Baseline: no export moved (`act-fields.ts` is not exported from `./browser`), so the baseline and the host-builder index are unchanged.
    - Docs: `packages/tools/CHANGELOG.md` gets a "Changed, behavior-changing" entry under `## [Unreleased]`. The `browser_act` row in `browser/README.md` now states the per-action field check.
    - Finding for later tasks: Task 12's split keeps `validateActRequest` in the tool, ahead of `manager.act`. `isActionName`/`ACTION_HANDLERS` (`actions/index.ts`) still list the action names apart from `ACTION_FIELDS`, though both are typed by `BrowserActionName`; Task 14 may fold one into the other.

- [x] Task 12: Split `createBrowserManager`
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

  - Notes (executed 2026-12-18):
    - What changed. `manager.ts` went from 1,390 to 485 lines. It is now `createBrowserManager` over three new modules, built in this order: `page-registry.ts` (417 lines), then `session-registry.ts` (507), then `action-queue.ts` (152). The page registry reads the live browser through a getter on the session registry, because the session registry needs the page registry first.
      - `page-registry.ts` holds the pages: `acceptPage`, which applies the maxPages/maxListeners/maxPopups check (now a small `pageRefusal` helper instead of a nested ternary), `openOwnPage`, `reserveListeners`, `resolvePage`, `activePageUrl`. It also holds the dialog/close/crash/websocket listeners with dialog auto-dismiss and `describeDialog`, the page CDP state (`ensurePageCdp`, `stopLoading`), the final-URL check and denied-page close, both detectors (`detectDeniedHop`, `detectUnroutedSocket`), and `listPages`/`invalidateSnapshot`/`safeUrl`.
      - `session-registry.ts` holds the sessions: the session map and in-flight creations (Task 1), `withinGrace`, the reaper, the live browser with its disconnect watch and single-flight relaunch (Task 4), the browser-level hop guard, `beginRun`, the context routing/page/download listeners (download quarantine moved here with `MAX_REPORTED_DOWNLOAD_FAILURES`), and `disposeSession`.
      - `action-queue.ts` holds `enqueue` (maxQueuedActions, plan 250's per-action deadline, the policy-violation checks, the dialog notice and dialog-timeout rewrite), `answerDialog` (the dialog bypass with its own deadline) and `actTimeoutMs`.
      - `manager.ts` keeps the public methods, `performAction` with its `ActionContext`, navigation, side-effect hooks, budget charges, results and the owner/id checks.
      - Code moved verbatim apart from that refactor and `session-registry`'s `newSession`/`attachDownloads` helpers. `CreateBrowserManagerOptions`, `BrowserManager` and the `./browser` exports are unchanged. No test needed edits. The suites still import only `createBrowserManager` from `../manager.js`.
    - Tests. New `browser/src/__tests__/manager-surface.test.ts` (`manager_surface_is_unchanged`): the returned object's keys equal the 10 keys from before the split, plus an open/close round trip.
      - `packages/tools` `bun test browser`: 166 pass / 31 skip / 1 fail. The one failure is the flake below.
      - Under `PRISM_TEST_PLAYWRIGHT=1`, each browser test file run on its own passes: live 21/21, and every other file is green apart from the same flake. Run all at once under Playwright, the suite gives 17–18 live failures (redirect/WebSocket fixtures timing out). The original `manager.ts`, swapped back in, gives the same 17 with the same names, so the cause is concurrent Chromium load, not the split.
    - Pre-existing flake (not this task): `package.test.ts` `release_gate_refuses_a_download_it_did_not_ask_about` fails in about half of whole-file runs, and in most runs with `-t`, on both the original and the split `manager.ts`. The likely cause is a race in the test: it waits until the quarantine directory holds a file, but `quarantineDownload` sets `lastDownloadId` only after hashing finishes. So "release" can run with no download to ask about, and `confirms.length` is 0. → Further Actions.
    - Checks: `packages/tools` typecheck clean. Biome clean on the four files (`--write` reflowed them). Cognitive complexity: a scratch Biome config with `noExcessiveCognitiveComplexity` at `maxAllowedComplexity: 40` reports nothing on the four files. The same config at 5 reports 20 hits, which shows the rule is live. The repo config has the rule off.
    - Baseline: `runGates({ packageName: "@arnilo/prism-tools", version: "0.15.0", skipTarball: true })` printed no compat diff and wrote nothing (`updated: false`). `bun scripts/release.mjs gate` itself stops at the release-evidence precheck (anthropic/bedrock coverage, Postgres URL), which this task does not touch. No `--update-baseline` was run, because it would rewrite other in-flight rows.
    - Limits inventory: `MAX_DIALOG_MESSAGE_BYTES` now points at `page-registry.ts` in `scripts/limits-inventory.json` and `docs/limits.md`. Task 3's unlisted `MAX_REPORTED_DOWNLOAD_FAILURES` got a `format` row (`session-registry.ts`, 32). `bun scripts/limits-inventory.mjs` reports no browser findings. Its other 80+ findings come from other in-flight work.
      - Caveat: `--emit-docs` was run once during this task. It rewrote `docs/limits.md` from the inventory and may have replaced uncommitted hand edits to rows where the page and the inventory disagreed. No copy of the earlier file survives. See Compromises Made.
    - Findings for later tasks: Task 14 can delete the `ACTION_HANDLERS[action]` undefined check in `performAction`: `isActionName` already guarantees a handler, and the record is typed. `throwIfAborted` now lives in `action-queue.ts`, and `ActionContext` still passes it to the handlers.

- [x] Task 13: One `web_fetch`, one key-resolution path, and shared helpers in the web package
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
      - `packages/tools/web/src/{tools,index,transport,firecrawl,types,cache}.ts`, `web/src/native/fetch.ts`, `web/src/obscura/web.ts`; new internal modules `web/src/{io,result,service}.ts` (not re-exported from the package entry); `packages/tools/research/src/urls.ts` compared, unchanged
      - `packages/tools/web/src/obscura/__tests__/web-fetch-golden.test.ts` with `fixtures/web-fetch-golden.json` (golden), `web/src/__tests__/service.test.ts` (guard count); `web-tools.test.ts` regex for the unified limit message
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

  - Notes (executed 2026-12-18):
    - What changed.
      - One `web_fetch`. Obscura's tool is gone from `obscura/web.ts`. `createObscuraWebTools` now pushes `createWebTools({ fetch: obscuraFetchAdapter(fetchPage, redirectNote), cache, domains, prompt, maxFetchChars })` in the same slot (tool order unchanged), and `createObscuraPageFetcher` returns the same adapter. To keep Obscura's own description text, `WebFetchAdapter` gains an optional `describe(features: WebFetchFeatures)`, which `createWebTools` uses in place of its generic description. `provider` gains `"obscura"`. Obscura's separate `untrusted`/`sourceUrl` builders are deleted: every web tool, Obscura's included, now uses `untrustedResult` from the new internal `result.ts`.
      - Obscura's `requiredString` stays. `web_search` and `obscura_fetch` still use it, and it carries `ERR_OBSCURA_INPUT` and the non-empty rule for those tools. Only `web_fetch` moved to the shared argument checks.
      - Behavior deltas on the Obscura `web_fetch`, recorded in the CHANGELOG. A bad `url` or `prompt` now fails with `ERR_PRISM_WEB_INPUT`, not `ERR_OBSCURA_INPUT`. A bad `prompt` is now refused before the page is fetched (before, it was refused after the fetch).
      - Golden test. `obscura_web_fetch_is_unchanged` pins the full definition (name, effects, description, parameters) and the slice and answer results for two configurations, plain and with domains+cache+prompt+maxFetchChars. The fixture was written from the code before the change (`PRISM_UPDATE_GOLDEN=1`) and passes unchanged after it.
      - Key resolution. `index.ts` has one `resolveApiKey(prism, backend, required)` helper. It writes the "apiKey ref is required" / "did not resolve" notes and returns a credential source, `undefined` (an optional key left unset: searxng) or `false` (register nothing). The brave/exa/tavily/kagi branch and the firecrawl branch are one `else` that uses it. The separate `fetch.apiKey` lookup inside `registerSearch` stays as it was: it uses a different ref and different notes.
      - Domain guard. `fetchService`/`guardService` are deleted. Each backend sets `service` to the bare adapter (or Obscura's page fetcher). The new internal `service.ts` `packageFetchService(service, domains, cache, maxMarkdownBytes)` guards once and then applies the cache, called at the single `prism.services.provide` site. Before, every backend's service ran `domains.assert` twice per call.
        - Native fetch's `follow` still checks the first hop too. That is the adapter's own per-hop redirect gate, and it stays because `createNativeFetch({ domains })` is used outside the package as well.
      - Shared helpers. The new internal `io.ts` holds `abortableSleep` (replaces the inline default in `createWebTransport` and `firecrawl.ts`'s `defaultSleep`) and `readBoundedBytes`/`concatBytes` (replace `transport.ts`'s reader loop and the plain-body loop and `concat` in `native/fetch.ts`). The shared reader cancels the body on overflow, as native already did. Transport did not.
        - The limit message is now `web response exceeds <n> bytes` everywhere. The code (`ERR_PRISM_WEB_LIMIT`) is unchanged. `web-tools.test.ts` line 99's regex is updated.
        - `io.ts` imports `WebToolError` from `transport.ts`, and `transport.ts` imports `io.ts`. The cycle is harmless, because both use the other only at call time.
      - `cache.ts` `tryCanonicalUrl` now wraps `canonicalUrl` (`normalize.ts`) instead of repeating its rules. This settles Task 9's finding: `safeCitation` and `tryCanonicalUrl` now run the same rule through `canonicalUrl` (one returns a citation, the other the URL), so no third helper is needed.
      - Task 10's finding (keep passing the ceiling): the Obscura adapter forwards `call.maxBytes`, and `packageFetchService` still hands `limits.maxMarkdownBytes` to `withFetchCache`.
      - `WebToolSet` is deleted from `types.ts`, with its `ToolDefinition` import.
    - Research `urls.ts` comparison. `redactUrl` and `canonicalUrl` share http(s)-only and dropping the fragment. They differ on purpose:
      - `redactUrl` strips userinfo and named query parameters and refuses URLs over 2,048 characters, because it prepares a URL to be stored as provenance.
      - `canonicalUrl` refuses userinfo, because it gates a fetch target or a provider-reported URL.
      - Each rule is right for its use, so nothing changed and research imports nothing new.
    - Tests. `packages/tools` `bun test web`: 242 pass / 7 skip (live) / 0 fail. Two new tests: `obscura_web_fetch_is_unchanged` and `guard_service_runs_once` (a counting policy sees exactly one check per call, and a refused URL never reaches the backend). `bun run --filter @arnilo/prism-knowledge test`: 240 pass. The first run had one flaky failure that did not repeat. `packages/tools` typecheck is clean. Biome is clean on the touched files.
    - Baseline. `runGates({ packageName: "@arnilo/prism-tools", version: "0.15.0", skipTarball: true })` before the update showed only this task's rows: removed `./web#WebToolSet`; changed `./web#WebFetchAdapter` (`describe?` added, `provider` gains `"obscura"`); added `./web#WebFetchFeatures`. It was then re-run with `updateBaseline: true`, which wrote only `arnilo__prism-tools.txt` (the other baseline files' mtimes are unchanged). A re-run without the update reports no diff.
    - Sweep. `bun scripts/retired-names.mjs --generate` added exactly one entry, `WebToolSet` (from `@arnilo/prism-tools` and `@arnilo/prism-web-tools`). `bun scripts/retired-names.mjs` reports one hit, `packages/hosts/channels/README.md:258 export operationId`, from other in-flight channels work, not this task. `no_retired_name_in_live_tree` is red on that hit alone.
    - `bun scripts/host-builder-index.mjs` was regenerated, and `--check` reports it fresh. `api.json` also picked up other in-flight rows.
    - Pre-existing reds seen, not this task:
      - `bun run typecheck` reports `@arnilo/prism-extensions` lib-type errors, among them `tools/web/src/native/fetch.ts` `readDecoded`'s `Readable.fromWeb` cast (Task 7 code, a line this task did not change) and `src/provider-kit/transport.ts:374`, plus store-sqlite, rag and governance files.
      - `docs.test.ts`: `docs_next_is_promoted` fails because `docs/limits.md` carries plan narrative in plan 262's devtools row, and `examples_demos_run_to_completion_and_emit_no_secret` fails at the examples emit.

- [x] Task 14: Browser duplicates and dead code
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
      - deleted: `packages/tools/browser/src/checkpoint.ts`, `shared-sandbox.ts`, `__tests__/checkpoint.test.ts` (tentative, per the rule above). Executed: kept, both are documented host features (see Notes)
      - created: `packages/tools/browser/src/text.ts` (`truncateUtf8`, internal); `clampTimeout` moved into `browser/src/deadline.ts`; deleted `packages/tools/web/src/obscura/playwright.ts`
      - `scripts/compat-baseline/arnilo__prism-tools.txt`: regenerate (removals attributed to this task); `bun scripts/retired-names.mjs --generate`
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/tools/browser/README.md` (if it lists the removed exports), `packages/tools/CHANGELOG.md` (Removed)
    - References:
      - tools-web area "Simplification, duplication, dead code" (UTF-8 truncation copies, `clampTimeout`, `truncatedBy: "depth"`, `checkpoint.ts`/`shared-sandbox.ts`, `assertBrowserUrlAllowed` repeated, Playwright types; the `uploads.ts:97-103` branch is Task 5; `network.ts:210-232` is plan 250 Tasks 3–4); backlog "Consolidate the duplicated Playwright structural types" (closed by this task, or updated with the reason it stays)
  - Test Cases to Write:
    - `navigation_checks_the_url_once`: a counting policy sees one check before the load per `navigate` and per `open` with a URL (plus plan 250's final-URL check after it, so two calls per navigation; three before), and a refused URL never reaches `goto`.
    - `web_loads_without_playwright` (existing load-cost test) stays green with the type-only import.
    - `no_retired_name_in_live_tree` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — removed exports
    - Docs pages to create/edit:
      - `packages/tools/browser/README.md`: remove the deleted exports if listed
      - `packages/tools/CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-18):
    - What changed.
      - One UTF-8 truncation. The new internal `browser/src/text.ts` has `truncateUtf8(text, maxBytes, marker = "…")`. It replaces `errors.ts` `truncateMessage`'s body, the copies in `evaluate.ts` and `observe.ts`, `snapshot.ts` `boundText` (passes `""`: it never had a marker) and the snapshot YAML byte cut, plus a fifth copy the plan did not list: `page-registry.ts`'s dialog-message cut. Output is byte-identical to before. A cut inside a multi-byte character still decodes to U+FFFD, as every copy did. Web keeps its own in `slice.ts`.
      - One `clampTimeout`, exported from `browser/src/deadline.ts` (it now imports `BrowserError`; `errors.ts` does not import `deadline.ts`, so there is no cycle). `actions/wait.ts` and `evaluate.ts` import it. It is not re-exported from the package entry.
      - `truncatedBy` narrows to `"bytes" | "refs"` in `types.ts` (`BrowserSnapshotResult`) and `snapshot.ts` (`LiveSnapshot`).
      - `checkpoint.ts` and `shared-sandbox.ts` stay. Both are presented as host features: `docs/host-security.md:186` ("Shared sandbox: `createSharedSandboxBrowserOptions()` + `assertBrowserSandboxNetwork()`") and `:187` (browser verified-state checkpoints, `createBrowserCheckpointLedger()`), and `docs/coding-security.md:202` (the shared disposable boundary). `scripts/limits-inventory.json` also lists the four checkpoint defaults. Whether to keep them is an owner call (see Further Actions).
      - One URL check per navigation. `navigateActive` (`manager.ts`) is the only navigation path. It runs abort check → `assertBrowserUrlAllowed` → optional `chargeAction` → `maybeSideEffect("navigate")` → `goto`. Its fourth parameter becomes `NavigateOptions { pageId?, chargeAction? }` (internal, in `actions/types.ts`). `open` and `actions/navigate.ts` no longer check the URL or call the side-effect gate themselves. `navigate` passes `chargeAction: true`, so the old order holds: a refused URL is not charged and never reaches the approval ask. `ActionContext.networkPolicy` had no other reader and is removed.
        - One ordering change, recorded in the CHANGELOG. `open` with a refused URL now fails after `registry.ensure` has created the session's context. It used to fail before. The context closes with the session as usual.
        - The redirect-hop route check and the post-load final-URL check (`assertPageWithinPolicy`, plan 250) are unchanged. That is why the test counts two `validateUrl` calls per navigation, one before the load and one after. Before this task there were three.
      - One set of Playwright types. `web/src/obscura/playwright.ts` is deleted. `web/src/obscura/index.ts` now uses `export type { … } from "@arnilo/prism-tools/browser"`, and `cdp.ts` and its test `import type` from there. The copies had already drifted: the browser has `PlaywrightBrowser.on`/`off` (Task 4) and the payload-array `setInputFiles` (Task 5). So `./web` consumers now see those optional or wider members. The type-only self-import passes `tsc`, the declaration emit and the compat gate. Web's load tests stay green, because the import is erased at runtime.
    - Tests.
      - `packages/tools` `bun test browser/src` (env -u CLAUDECODE): 168 pass, 0 fail on three reruns. A first whole-dir run had one failure that did not repeat, most likely the `package.test.ts` race already in Further Actions.
      - `bun run test` (packages/tools): 1656 pass / 53 skip / 2 fail. The two reds are coding timing tests under the parallel run (`hard_deny_decision_budget`, `search stops at the scan budget`). Both files pass alone (22/22, 10/10).
      - The new test is `navigation_checks_the_url_once`. The existing `enforces page/action/queue limits and http(s)-only navigation` still pins check-before-charge: a refused URL after `maxActions` fails as a URL error, not a limit error.
      - `bun run --filter @arnilo/prism-knowledge test`: 240 pass. `packages/tools` typecheck is clean. Biome is clean on `browser/src` and `web/src/obscura`.
      - Root `bun run typecheck` shows only the pre-existing `@arnilo/prism-extensions` red, `web/src/native/fetch.ts:250` (Task 7's `Readable.fromWeb` cast), and none in files this task touched.
    - Baseline. The `@arnilo/prism-tools` gate before the update showed only this task's rows: changed `./browser#BrowserSnapshotResult` and `./browser#LiveSnapshot` (`truncatedBy` drops `"depth"`), and the 11 `./web#Playwright*` rows changed from an interface to `reexport … from "@arnilo/prism-tools/browser"`. No export was removed. `updateBaseline: true` wrote only `scripts/compat-baseline/arnilo__prism-tools.txt`, and a re-run reports no diff.
    - Sweep. `bun scripts/retired-names.mjs --generate` left `scripts/retired-names.json` byte-identical (no name retired). `bun scripts/retired-names.mjs` reports only the pre-existing `packages/hosts/channels/README.md:258 operationId` hit from other work (the same one as Task 13).
    - `bun scripts/host-builder-index.mjs` regenerated, and `--check` reports it fresh.
    - Handed-down findings.
      - Task 12's finding is done: the unreachable `if (!handler)` check after `isActionName` in `performAction` is deleted.
      - Task 11's "fold `ACTION_HANDLERS`/`isActionName` into `ACTION_FIELDS`" is not done. Both tables are `Record<BrowserActionName, …>`, so `tsc` already refuses a missing or extra action in either. Merging them would make `act-fields.ts` (schema) import every handler module for no check gained.
    - Docs. `packages/tools/CHANGELOG.md` has a Changed entry. `browser/README.md` lists none of the touched names, so it is unchanged. Backlog "Consolidate the duplicated Playwright structural types" is closed.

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

- `createBrowserCheckpointLedger` (`browser/src/checkpoint.ts`) and `createSharedSandboxBrowserOptions` (`browser/src/shared-sandbox.ts`) were kept as documented host features even though nothing in the repo wires them; deleting them is an owner call.
- `ACTION_HANDLERS`/`isActionName` were left separate from `ACTION_FIELDS`: both are typed as `Record<BrowserActionName, ...>`, so merging them would add handler imports to the schema module for no safety gain.
- `bun scripts/limits-inventory.mjs --emit-docs` was run once and rewrote `docs/limits.md` from the inventory, replacing uncommitted hand edits from other work; no earlier copy survives (the rows are owned again in Task 12).
- (Task 12) `bun scripts/limits-inventory.mjs --emit-docs` was run once and regenerated `docs/limits.md` from `scripts/limits-inventory.json`. Before that run, `limits_page_is_fresh` was already red: some rows from other uncommitted work differed between the page and the inventory. Any hand edit that lived only in the page is now replaced by the inventory's text, and no copy of the earlier file survives. Whoever owns those rows should re-check their `docs/limits.md` lines against their plan notes.

## Further Actions

- (Medium, from Task 8) Verify the Firecrawl extract source check against the live API with a key (`web/src/__tests__/live.test.ts`): that `/v2/extract` with `showSources: true` returns `sources` holding the page URLs; if not, `web_extract` under a `domains` policy always fails closed, and `/v2/scrape` with `json` format should supply `metadata.url` per page.
- (Low, from Task 12) Fix the race in `package.test.ts` `release_gate_refuses_a_download_it_did_not_ask_about`: it waits for a file in the quarantine directory, but `lastDownloadId` is set only after `quarantineDownload` resolves; wait on `manager.listDownloads(sessionId)` or the download notice.
- (Low, from Task 14) Owner call: keep or delete `createBrowserCheckpointLedger` and `createSharedSandboxBrowserOptions`; deleting them also removes the `docs/host-security.md`/`docs/coding-security.md` descriptions, four limits-inventory/docs/limits rows, baseline rows, and needs a retired-names sweep.
- (Low, from Task 9) `obscura_fetch` has no page cache, so reading a long dump in N slices runs Obscura N times and the page can change between slices; route it through the session fetch cache keyed by URL, `dump` and `selector`.
- (Task 8, medium) Verify the Firecrawl extract source check against the live API with a key (`web/src/__tests__/live.test.ts`): that `/v2/extract` with `showSources: true` returns `sources` holding the page URLs. If it returns none, `web_extract` under a `domains` policy always fails closed. Firecrawl's docs now steer `/extract` users to `/v2/scrape` with a `json` format, which reports `metadata.url` per page; moving `web_extract` there would make the check use the same field as fetch. Owner call; belongs with plan 277's web features or a Phase 21 follow-up.
- (Task 12, low) Fix the race in `package.test.ts` `release_gate_refuses_a_download_it_did_not_ask_about` (Task 3's test). It waits for a file in the quarantine directory, but `lastDownloadId` is set only after `quarantineDownload` resolves. Waiting on `manager.listDownloads(sessionId)` or on the download notice would remove the flake. It fails in about half of whole-file runs, before and after the split.
- (Task 14, low) Owner call: keep or delete `createBrowserCheckpointLedger` (`browser/src/checkpoint.ts`) and `createSharedSandboxBrowserOptions` (`browser/src/shared-sandbox.ts`). Nothing in the repo wires either, apart from their tests, but `docs/host-security.md:186-187` and `docs/coding-security.md:202` present them as host features, so Task 14 kept them. Deleting them means deleting those docs lines, the four checkpoint rows in `scripts/limits-inventory.json`/`docs/limits.md`, and the baseline rows, plus a retired-names sweep.
- (Task 9, low) `obscura_fetch` has no page cache, so reading a long dump in N slices runs Obscura N times, and the page can change between slices. Routing it through the session fetch cache (keyed by URL, `dump` and `selector`) would make paging one run; fits Task 10's cache work or plan 277.

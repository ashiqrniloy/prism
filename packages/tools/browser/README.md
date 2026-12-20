# @arnilo/prism-tools/browser

The first-party browser automation tools as a Prism package. The default export is a
`definePackage` definition whose `setup` imports `playwright-core`, launches the package's
browser, and registers six exclusive model-facing tools into the session's tool registry. Each
agent session gets one browser context that lasts across its runs.

## Install

```bash
prism add @arnilo/prism-tools/browser
bun add playwright-core@1.63.0
```

```jsonc
// manifest entry, with every config field that has no default
{
  "name": "@arnilo/prism-tools/browser",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": {
    "headless": true,
    "allowOrigins": ["https://example.com"],
    "containedProxy": { "proxyEndpoint": "http://127.0.0.1:3128", "denyDirectEgress": true }
  }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `headless` | `boolean` | `true` | Passed to `chromium.launch`. |
| `executablePath` | `string` | none | Absolute path to a host-pinned browser binary. Host or user scope only. |
| `channel` | `string` | none | Playwright channel (for example `"chromium"` or `"chrome"`). |
| `allowOrigins` | `string[]` | none | When set, navigation and subrequests to any other origin are hard-denied. Host or user scope only. |
| `containedProxy` | `{ proxyEndpoint, denyDirectEgress: true }` | none | Host attestation that egress is forced through an isolated proxy/firewall. Without it (or `directEgress`) every external request is denied (fail closed). Host or user scope only. |
| `directEgress` | `boolean` | `false` | Browse without a proxy, for local development and evals. Every in-browser check still applies; a public name that resolves to a private address is not blocked. Setup writes a `warn` status note. Mutually exclusive with `containedProxy` (both set fails `createAgent` with `config_invalid`). Host or user scope only. |
| `allowLoopback` | `boolean` | `false` | Allow loopback destinations: `localhost`, `*.localhost`, 127.0.0.0/8 and `::1`. IPv4-mapped forms such as `[::ffff:127.0.0.1]` stay denied. Host or user scope only. |
| `allowPrivateHosts` | `boolean` | `false` | Allow every other destination the kernel SSRF classifier denies: private, link-local (cloud metadata such as `169.254.169.254` included), ULA, reserved and IPv4-mapped addresses, and the `.local`/`metadata` names. Host or user scope only. |
| `uploadRoots` | `string[]` | none | Absolute roots uploads may read from (realpath-contained; symlink escapes rejected). Host or user scope only. |
| `quarantine` | `string` | none | Absolute quarantine directory; enables download support when set. Host or user scope only. |
| `cdp` | `"auto"` \| `"on"` \| `"off"` | `"auto"` | CDP capability gating for `browser_evaluate`, `browser_observe`, and the CDP actions. Host or user scope only. |
| `limits` | `BrowserLimitOptions` | `DEFAULT_BROWSER_LIMITS` | Pages, actions, snapshots, timeouts, network requests, uploads, downloads, screenshots and evaluate/console bounds. Each is the host's value with no ceiling above it; the model's actions are bounded by it. |

An unknown key fails `createAgent` with the kernel's config error naming the key. A missing
`playwright-core` (or a failed launch) registers nothing and writes a `warn` status note; it never
throws.

## What it changes

Registers tools with a declared `effects` annotation:

| tool | effects | notes |
| --- | --- | --- |
| `browser_open` | `["network"]` | opens/reuses the session's non-persistent context; optional absolute http(s) navigation |
| `browser_snapshot` | `["network"]` | bounded AI-mode accessibility snapshot with snapshot-scoped refs |
| `browser_act` | `["network", "write"]` | one ordered action: navigate/click/type/fill/select/check/uncheck/scroll/wait/dialog/select_page/upload/screenshot/download_release plus CDP block_urls/unblock_urls/throttle/emulate; each action takes only its own fields (listed per action in the tool description), and a missing, extra or wrongly typed field is refused before the action is queued; `dialog` answers an open page dialog at once, ahead of queued actions |
| `browser_close` | `[]` | closes the session's context (pages, cookies, quarantined downloads); idempotent; never the host Browser process |
| `browser_evaluate` | `["execute", "network"]` | bounded `Runtime.evaluate` in the page context (Chromium hosts) |
| `browser_observe` | `["network"]` | drains bounded console/network observations (never bodies, cookies, or auth headers) |

The host approval hook sees `effects`; there is no in-tool `ExecutionPolicy`. Blocked schemes,
loopback/private/link-local destinations, the `allowOrigins` allowlist, and upload-root containment
are enforced inside the manager, so they hold under any approval mode. On Chromium they hold for
every redirect hop and for the page's final URL; on a browser without a browser-level CDP session a
denied hop is detected after it is sent (see below).

It also ships one skill, `browser-automation` (filling a field is not submitting it, do not type credentials you were not given, report what the snapshot shows). It declares `requiresTools: browser_open browser_snapshot browser_act`, so an agent whose `playwright-core` is missing or whose launch failed does not list it. Cost: one catalog line, and the body only when the model loads it; `disable: { skills: ["browser-automation"] }` removes it. Its effect is measured on one hazard (`browser-no-credentials`: 8/9 with the skill, 1/9 without) and not in the pooled score; targeting (role and label before refs) lives in the `browser_act` description. See [the evidence](../../../docs/_evidence/skill-evals/211/v3/browser-automation.preload.md).

## Capabilities

None. Setup registers tools and `onDispose` closes the manager and the browser it launched; it
touches no gated `PackageAPI` member.

## Cost, security, and failure behavior

- Import is inert. Importing the package loads no `playwright-core`; only `setup` imports it, and
  only when the package is listed.
- The package launches the host-installed Chromium (`chromium.launch`, honoring `executablePath` and
  `channel`) and never downloads a browser binary. `playwright-core` is an optional exact peer
  (`1.63.0`); the host supplies the binary, image, and cache.
- Egress is fail-closed: without `containedProxy` every external request is denied. Playwright
  routing is defense in depth — production DNS/private egress is a host firewall/proxy.
- `directEgress: true` is the explicit opt-out: requests leave the host with no proxy, and setup writes
  the `warn` note "browser: directEgress is on; requests leave this host without a proxy, and private
  addresses reached through DNS are not blocked". Every check below (schemes, the SSRF classifier,
  `allowOrigins`, redirect hops, WebSockets, worker shims) still applies. What it does not cover is a
  public name whose DNS answer is a private address: the check reads the URL, and only a proxy or
  firewall sees the resolved address. Use it with `allowOrigins` for local work; use `containedProxy`
  in production.
- Destinations are checked with the kernel's SSRF classifier (`assertSsrfAllowedUrl`, the table
  `pinnedFetch` uses), for `http`, `https`, `ws` and `wss` alike; a classifier error denies. Loopback
  names and addresses need `allowLoopback`; everything else the kernel blocks (private, link-local and
  metadata, reserved, IPv4-mapped, `.local`) needs `allowPrivateHosts`. The check reads the URL only:
  a public name that resolves to a private address is the proxy's or firewall's to stop.
- Redirect hops follow the same policy. Playwright's routing sees only the first request of a
  redirect chain, so on Chromium the manager opens one browser-level CDP session and pauses every
  response (`Fetch`, response stage), whatever the `cdp` tool mode. A 3xx whose `location` the policy
  denies, or a chain past `maxRedirectsPerRequest` hops, is refused before the next request is sent.
  That covers navigations, subresources, out-of-process iframes and workers. Cost: one CDP round trip
  per response. The pause applies to every context of the browser, so a browser handed to
  `createBrowserManager` must be dedicated to that manager.
- After every navigation the page URL and every frame URL are checked again. A denied URL closes the
  page (a blank page replaces the last one) and the action fails with `ERR_PRISM_BROWSER_POLICY`
  ("navigation reached a denied destination"); no snapshot or text of that page is returned. A refused
  hop fails the navigation with the same error.
- On a browser without a browser-level CDP session (Firefox, WebKit) the hop check is detection, not
  prevention: the hop's request is sent, then the page that issued it is closed and the running action
  fails with `ERR_PRISM_BROWSER_POLICY`.
- WebSockets follow the same policy. Every page socket goes through `context.routeWebSocket`
  (required: a host context without it fails `browser_open`): a denied URL, or one past
  `maxWebSockets`, is closed with code 1008 ("blocked by browser policy") and the server never sees
  the handshake; an allowed one connects through the context's proxy. Cost: one handler call per
  socket.
- Workers get no WebSocket. `routeWebSocket` never sees a socket a worker opens, so on Chromium the
  browser-level session puts a one-line shim at the top of every worker script served as JavaScript
  (dedicated, module and shared workers; the last two must be) that makes `WebSocket` throw
  `SecurityError`. A worker made from a `blob:` or `data:` URL has no script response to change, and a
  classic dedicated worker served under a non-JavaScript type is not rewritten: when such a socket
  appears, the page is closed and the action fails with `ERR_PRISM_BROWSER_POLICY` ("a WebSocket bypassed the browser policy route"),
  detection after the handshake, not prevention. The same detection is all a browser without a
  browser-level CDP session gets. A shared worker made from a `blob:` URL is not seen at all; the
  contained proxy is the boundary there. The shim turns off a classic worker's `"use strict"`
  directive (it is no longer the first statement), and a worker script over 32 MiB is refused.
- A session's actions run one at a time, and none can hold the queue. Each action has a deadline of
  its own timeout (`navigationTimeoutMs` for navigation, `waitTimeoutMs` for `wait`, otherwise
  `actionTimeoutMs`) plus `closeGraceMs`, counted from when it starts and leaving out the time the
  host `beforeSideEffect` hook takes; past it the action fails with `ERR_PRISM_BROWSER_TIMEOUT` and
  the next one runs. Locator matching is bounded by `actionTimeoutMs`. `browser_evaluate` races
  `Runtime.evaluate` against its timeout and the abort signal; a promise still pending then is
  stopped with `Runtime.terminateExecution` and the call fails ("evaluate did not settle within
  <n> ms").
- A JS dialog (`alert`, `confirm`, `prompt`, `beforeunload`) blocks the page. Every result and every
  error from then on carries `dialog: { type, message }` (message bounded to 512 bytes, page text,
  reported only inside the untrusted result) until it is answered; an action that times out because
  of it fails with "a <type> dialog is open; answer it with browser_act dialog". `browser_act
  { action: "dialog" }` runs at once, ahead of the queue, and unblocks the action that raised the
  dialog. An unanswered dialog is dismissed after `limits.dialogTimeoutMs` (default
  `actionTimeoutMs`, 10 s); the next result reports it once with `autoDismissed: true`.
- Uploads require absolute paths under `uploadRoots`. Each file is read once, from the descriptor that
  was checked: those bytes are hashed, shown to the approval hook and sent to the page as an in-memory
  payload (`{ name, mimeType, buffer }`), so a path swapped after approval cannot change what is
  uploaded. An upload action holds its files in memory, bounded by `limits.maxUploadAggregateBytes`.
  Downloads (with `quarantine` set) stream into
  the quarantine directory with SHA-256/MIME metadata. The next `browser_act` result lists each new
  download (`downloads: [{ downloadId, name, bytes, sha256, mimeType }]`) and each quarantine failure
  (`downloadErrors: [{ name, reason }]`, for example a `maxDownloads` refusal), and says so in its text.
- `browser_act { action: "download_release", downloadId }` (without `downloadId`: the latest download)
  asks through the kernel's `tool.call` ask: `release download <name> (<bytes> bytes, sha256
  <12 hex>) from quarantine`. An approval package or the host's `host.ui` confirm decides; with no UI
  the run suspends. The ask carries the sanitised name, size and hash prefix, never file content. On
  approval the result gives `download.released: true` and `download.path`, the file's path relative
  to the quarantine root; the file stays where it is and is no longer deleted when the session
  closes. Cost: one ask per release. A release that was not the download asked about (a newer one
  finished while the ask was open) fails; call again with its `downloadId`. A host that builds the
  manager itself keeps the `downloads.approveRelease` callback instead.
- Snapshots/page text are marked `untrusted_external`, so the kernel wraps them in its envelope
  (`docs/tools.md`).
- Error results keep page text out of `error.message`. A failure the package raises itself (input,
  limits, state, policy) keeps its own message and no trust mark. A failure that comes from the page
  or Playwright gets one fixed line, `<tool> <action> failed: <code> (<reason>)` (reason: timed out,
  the element did not receive the action, the target matched more than one element, the page or
  browser closed, the page operation failed). The Playwright text, ANSI escapes removed, its call log
  cut to five lines and bounded to 1 KiB, goes in the result's text, marked `untrusted_external` with
  `source` set to the page URL, so the kernel wraps it in the envelope.
- A browser context belongs to the agent session, not the run: turn 2 sees turn 1's pages and
  cookies. It closes on `browser_close`, when the session closes (`session.closed`), after
  `limits.idleSessionTtlMs` with nothing queued (default 30 minutes; `0` turns the reaper off), or
  when the agent is disposed. Closing removes its unreleased quarantined downloads. The context is
  keyed by the kernel-assigned `sessionId`, never a model argument. Per-run budgets (`maxActions`,
  `runWallTimeMs`, `maxPopups`, `maxDialogs`, request, WebSocket, screenshot, upload and download
  counts) restart at each run; quarantined downloads and their aggregate bytes stay for the session.
  A host that builds the manager calls it with `{ sessionId, runId }` and closes it with
  `closeSession(sessionId)`.
- `limits.maxPages` caps the pages open at once in a session: a closed page leaves the session and
  frees its slot, so a run can open and close pages past it. `limits.maxListeners` caps the event
  listeners the manager attaches to one context (one each for routing, popups and downloads, one for
  the redirect-hop fallback where there is no browser-level CDP session, and four per open page); a
  main page over it is closed and the call fails with `ERR_PRISM_BROWSER_LIMIT` naming
  `maxListeners`, and a popup over it, `maxPages` or `maxPopups` is closed.
- If the browser crashes or its process is killed (Playwright's `disconnected` event), every session
  is marked crashed and its calls fail with "the browser crashed; call browser_open". The next
  `browser_open` launches Chromium again with the same options (once, however many sessions call
  it), closes the crashed process, and gives the session a fresh context: pages, cookies and
  unreleased quarantined downloads of the crashed context are gone. A page crash is reported the same
  way for its session, and `browser_open` replaces that context. A host that builds the manager
  passes `relaunch` to get this; without it, `open` after a disconnect fails with
  `ERR_PRISM_BROWSER_CLOSED`.
- An aborted run stops its browser action: `wait` stops sleeping, and a navigation stops loading
  (CDP `Page.stopLoading` on Chromium; the page is left as it was, not sent to `about:blank`) and
  fails as aborted.
- Missing peer or failed launch is a status note and an inert package, never a throw. A setup step
  that fails after the launch (for example a `limits` value the manager refuses) closes the launched
  browser before the error propagates.

## Example

```ts
import { createAgent } from "@arnilo/prism";
import toolsBrowser from "@arnilo/prism-tools/browser";

// Production: every request goes through the host's contained proxy.
const agent = await createAgent({
  model,
  packages: [toolsBrowser({ containedProxy: { proxyEndpoint: "http://egress:3128", denyDirectEgress: true } })],
});

// Local development: no proxy, narrowed to an origin allowlist (writes a `warn` status note).
const dev = await createAgent({
  model,
  packages: [toolsBrowser({ directEgress: true, allowOrigins: ["https://example.com"] })],
});
```

With neither `containedProxy` nor `directEgress`, the package loads but denies every navigation with
"contained proxy attestation required for external browser egress".

The 0.12 factory names (`createBrowserTools`, `createBrowserManager`, `connectObscuraCdp` over
`@arnilo/prism-tools/web`, the limits/normalize/policy helpers, and the structural Playwright types)
stay exported for hosts that build tool lists by hand and supply their own browser.

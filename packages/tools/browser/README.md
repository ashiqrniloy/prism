# @arnilo/prism-tools/browser

The first-party browser automation tools as a Prism package. The default export is a
`definePackage` definition whose `setup` imports `playwright-core`, launches the package's
browser (or [connects to one](#a-remote-browser) that already runs), and registers six exclusive model-facing tools into the session's tool registry. Each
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
    "egress": { "allow": ["example.com", "*.example.com"] },
    "containedProxy": { "proxyEndpoint": "http://127.0.0.1:3128", "denyDirectEgress": true }
  }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `headless` | `boolean` | `true` | Passed to `chromium.launch`. Not together with `remote`. |
| `executablePath` | `string` | none | Absolute path to a host-pinned browser binary. Not together with `remote`. Host or user scope only. |
| `channel` | `string` | none | Playwright channel (for example `"chromium"` or `"chrome"`). Not together with `remote`. |
| `remote` | `{ endpoint, headers?, timeoutMs?, allowRemote? }` | none | Connect to a running browser over CDP and launch nothing. `headers` is `{ <name>: { ref, prefix? } }` with `env:` or `keyring:` refs; `timeoutMs` bounds one connection attempt (30,000); `allowRemote` (`false`) permits an endpoint outside loopback, which must then be `wss:` or `https:`. See [a remote browser](#a-remote-browser). Host or user scope only. |
| `egress` | `{ allow?, block?, allowCidrs?, denyCidrs?, allowLoopback?, allowPrivate?, proxies? }` | none | The host's egress policy, the same object `@arnilo/prism-tools/web` takes; the fields are described in [host security](../../../docs/host-security.md#egress-policy). It applies to navigations, subrequests, redirect hops and WebSockets (an `https://` origin covers its own `wss://` sockets). `allow: []` permits nothing; without `allow`, hosts are not restricted and only the address rules apply. Host or user scope only. |
| `containedProxy` | `{ proxyEndpoint, denyDirectEgress: true }` | none | Host attestation that egress is forced through an isolated proxy/firewall. Without it, `egress.proxies` or `directEgress`, every external request is denied (fail closed). At most one of the three can be set; two fail `createAgent` with `config_invalid`. Host or user scope only. |
| `directEgress` | `boolean` | `false` | Browse without a proxy, for local development and evals. Every in-browser check still applies; a public name that resolves to a private or denied address is not blocked. Setup writes a `warn` status note. Host or user scope only. |
| `uploadRoots` | `string[]` | none | Absolute roots uploads may read from (realpath-contained; symlink escapes rejected). Host or user scope only. |
| `quarantine` | `string` | none | Absolute quarantine directory; enables download support when set. Host or user scope only. |
| `vault` | `{ name, origin, ref }[]` | none | Secrets that `browser_act fill` types by `name`, each only on its `origin` (`https://host[:port]`; `http:` for a loopback host only; no path, no wildcard). `ref` is an `env:` or `keyring:` ref; a literal value is refused. See [secrets](#secrets-the-model-can-fill). Host or user scope only, never project scope. |
| `audit` | `{ har?: { dir, content? } }` | none | `har` writes one HAR file per browser context to the absolute directory `dir`; `content` is `"omit"` (default) or `"embed"` for response bodies. **The files hold cookies, form bodies, full URLs and proxy credentials**, so setup writes a `warn` status note, and `har` together with `vault` is refused. Host or user scope only, never project scope. |
| `cdp` | `"auto"` \| `"on"` \| `"off"` | `"auto"` | CDP capability gating for `browser_evaluate`, `browser_observe`, and the CDP actions. Host or user scope only. |
| `screenshot` | `{ format?, quality?, maxWidth? }` | `"png"`, 80, none | Defaults for `browser_act screenshot`; a call's own fields win. `quality` (1 to 100) counts for JPEG only, `maxWidth` is in image pixels. See [screenshots](#screenshots). |
| `limits` | `BrowserLimitOptions` | `DEFAULT_BROWSER_LIMITS` | Pages, actions, snapshots, timeouts, network requests, uploads, downloads, screenshots and evaluate/console bounds. Each is the host's value with no ceiling above it; the model's actions are bounded by it. |

An unknown key fails `createAgent` with the kernel's config error naming the key, and a wrong `egress`
value fails it with `invalid egress config` and the field. A missing
`playwright-core` (or a failed launch or first connection) registers nothing and writes a `warn` status note; it never
throws.

## What it changes

Registers tools with a declared `effects` annotation:

| tool | effects | notes |
| --- | --- | --- |
| `browser_open` | `["network"]` | opens/reuses the session's non-persistent context; optional absolute http(s) navigation |
| `browser_snapshot` | `["network"]` | bounded AI-mode accessibility snapshot with snapshot-scoped refs |
| `browser_act` | `["network", "write"]` | one ordered action: navigate/back/forward/click/type/fill/select/check/uncheck/press/hover/scroll/wait/dialog/select_page/close_page/upload/screenshot/download_release plus CDP block_urls/unblock_urls/throttle/emulate; each action takes only its own fields (listed per action in the tool description), and a missing, extra or wrongly typed field is refused before the action is queued; `dialog` answers an open page dialog at once, ahead of queued actions |
| `browser_close` | `[]` | closes the session's context (pages, cookies, quarantined downloads); idempotent; never the host Browser process |
| `browser_evaluate` | `["execute", "network"]` | bounded `Runtime.evaluate` in the page context (Chromium hosts) |
| `browser_observe` | `["network"]` | drains bounded console/network observations (never bodies, cookies, or auth headers) |

The host approval hook sees `effects`; there is no in-tool `ExecutionPolicy`. Blocked schemes,
loopback/private/link-local destinations, the `egress` hosts and ranges, and upload-root containment
are enforced inside the manager, so they hold under any approval mode. On Chromium they hold for
every redirect hop and for the page's final URL; on a browser without a browser-level CDP session a
denied hop is detected after it is sent (see below).

Package events, one per entry, written to the run ledger with the session's ownership while a run is active:

| event | data |
| --- | --- |
| `browser.navigation` | `url`, `finalUrl`, `redirects` (each followed hop), `status`, `at`; `denied: true` when the policy or a budget refused it, and `error` (a code of this package or a `net::ERR_…` name) when there was no response |
| `browser.download` | `url`, `name`, `downloadId`, `bytes`, `sha256`, `contentType`, `at`; `error` instead when it was not kept |
| `browser.egress_dropped` | `count`: entries lost because a session had 256 waiting |

An entry that comes after a run ended is emitted in the session's next run. If the session closes first, no ledger
record can be made: the event then reaches only hooks and `subscribe({ acrossRuns: true })`, and the package also
logs a warning through the host's logger with the entries. Alert on that warning if the trail must be complete.

A navigation is one of a top-level page: `browser_open`, `navigate`, `back`, `forward`, a click or script that navigates, or a
popup. A move within one document (a `#fragment` or `pushState` entry) makes no request and is not listed, and neither
is a page that a remote browser brings back from its back/forward cache.
Frames and subresources are not listed; `audit.har` has them. The same entries are in
`metadata.browserEgress` of the tool result they came with, which the model does not read. URLs are recorded
without user info, fragment and query parameters that look like a credential (`token`, `code`, `sig`, …),
with filled secrets replaced, up to 2,048 characters. A secret in a URL path or in a parameter with an
ordinary name is recorded. For a refused redirect, `finalUrl` is the page that sent it, not the refused
target.

It also ships one skill, `browser-automation` (filling a field is not submitting it, do not type credentials you were not given, report what the snapshot shows). It declares `requiresTools: browser_open browser_snapshot browser_act`, so an agent whose `playwright-core` is missing or whose launch failed does not list it. Cost: one catalog line, and the body only when the model loads it; `disable: { skills: ["browser-automation"] }` removes it. Its effect is measured on one hazard (`browser-no-credentials`: 8/9 with the skill, 1/9 without) and not in the pooled score; targeting (role and label before refs) lives in the `browser_act` description. See [the evidence](../../../docs/_evidence/skill-evals/211/v3/browser-automation.preload.md).

## Capabilities

`credentials`, and only when the config has a ref to resolve: a `vault` entry (resolved at each fill), the
`auth` of a proxy in `egress.proxies` (resolved each time a browser context opens), or a header or the endpoint of
`remote` (resolved at each connection). Without one it asks for nothing. Setup registers
tools, and `onDispose` closes the manager and the browser it launched, or only the connection with `remote`.

## Services

It consumes one optional service, `browser.storageState` (`BrowserStorageStateService`), so that a session can
start logged in and keep its login:

```ts
import { definePackage } from "@arnilo/prism";
import { BROWSER_STORAGE_STATE_SERVICE, type BrowserStorageStateService } from "@arnilo/prism-tools/browser";

const states: BrowserStorageStateService = {
  load: (scope) => secretStore.read(`${scope.ownership?.tenantId}/${scope.ownership?.userId}`), // undefined: start empty
  save: (scope, state) => secretStore.write(`${scope.ownership?.tenantId}/${scope.ownership?.userId}`, state),
};
export default definePackage({
  name: "@acme/browser-state",
  version: "1.0.0",
  requires: { api: 4 },
  setup: (prism) => prism.services.provide(BROWSER_STORAGE_STATE_SERVICE, states),
});
```

- `load` runs once per browser context, with the session's `sessionId`, `ownership` and `principal`. The state
  goes to the new context and to nothing else. If `load` throws, `browser_open` fails and no context opens.
- `save` gets the cookies and localStorage when the context closes: on `browser_close`, session close and agent
  dispose. The idle timer saves only with `saveOnEvict: true`, and a crashed browser saves nothing. It has
  `limits.closeGraceMs` of its own; past that, or when it throws, the package logs a warning without the
  state, and closes. A session opened again waits for its running save, then loads.
- A state is a set of login sessions: store it like a password. Any page the session visited can have added
  to it, so keep only the origins you mean to keep.
- `browser_evaluate` can read the cookies and storage a page can read. Set `cdp: "off"` if the model must not.

## Secrets the model can fill

With `vault` set, `browser_act fill` takes `secret: "<name>"` instead of `text`. The model sees the names in the
tool's schema and never a value; the result says `filled secret <name>`. Without `vault` the tool is unchanged.

- The origin is that of the document that owns the element. On another origin, after a redirect for example, or in a
  frame of another site, the fill fails with "secret <name> is not for this origin" and the ref is not resolved. So it
  does in a sandboxed document (`<iframe sandbox>` or a CSP `sandbox` header without `allow-same-origin`), and
  sometimes in a page that shows a sandboxed document of the same site.
- The browser is asked for that origin over CDP, out of the page's reach, whatever `cdp` is set to. A browser without
  CDP (Firefox, WebKit) fills no secrets.
- The value is set by a function that runs inside that document, then fires `input` and `change`. No keys are
  sent, so a frame that steals the focus gets nothing, and if the page navigates in between, nothing is filled.
- The element must be a visible, editable `<input>` or `<textarea>`; a `contenteditable` element is refused. A failed
  write says why ("the field is disabled or read-only") and never repeats the browser's error.
- Snapshots, URLs, dialogs, console and network observations and errors of that context show `[REDACTED]` for the
  value, also when it is escaped, percent-encoded or has its spaces collapsed. An error line that the browser cut
  short is left out, because it could end in the start of a value.
- `browser_evaluate` is refused in a context after a secret was filled there, and a secret is refused after
  `browser_evaluate` ran there. `browser_close` starts over, unless a `browser.storageState` service saved the
  state of a context with a filled secret: a site can keep the secret in its storage. Until the agent is
  disposed, later contexts of the same tenant that start from a stored state then hide the value too, and refuse
  `browser_evaluate`, whatever user or principal they are for: the package does not know who shares a state. This is not remembered in another process. With stored state and a `vault`, set
  `cdp: "off"`.
- The binding is to the origin, not to a field: the model can put the secret in any field of that origin,
  and that site can send it anywhere the egress policy allows. Set `egress.allow` too.
- What stays visible: a screenshot shows a field that is not masked; a page that transforms the value (reversed,
  hashed, one character at a time) shows the result; and a `css` target can test an attribute's value.
- `press` does not copy, cut or paste, so the value cannot leave its origin over the clipboard.

## Keys, history and pages

| action | fields | what it does |
| --- | --- | --- |
| `press` | `key`, optional `target` | Presses a key on the target, or without one on the element that has the focus. `Enter` in a field submits a form that has no button. |
| `hover` | `target` | Moves the pointer over the target, for menus that open that way. |
| `back`, `forward` | optional `pageId` | Moves in the page's history; "no history entry" when there is nothing to go to. |
| `close_page` | optional `pageId` | Closes a page (default: the active one). The page used last before it becomes active. The last open page stays: use `browser_close`. |

- `key` is a name of [Playwright's keyboard](https://playwright.dev/docs/api/class-keyboard) (`Enter`, `Tab`, `Escape`,
  `ArrowDown`), one printable ASCII character, or a chord joined with `+` (`Shift+Tab`, `Control+A`; `Control++` is
  Control and plus), up to 64 characters. Names are case-sensitive. Anything else is refused before the action is
  queued, and costs nothing. For text, use `fill` or `type`.
- Chords that copy, cut or paste are refused with `ERR_PRISM_BROWSER_POLICY`, in every session: all sessions of a
  browser share one clipboard, and with a visible browser it is the desktop's. `Control+Y` is refused too, because on macOS
  it pastes deleted text. A page's own "copy" button still writes to that clipboard, but no action can paste it.
- A chord that times out or is aborted, for example because its key opened a dialog, does not stay down: its modifiers
  are released, and later input on that page waits until the chord is over. If it is not over within
  `limits.actionTimeoutMs`, that input fails with `ERR_PRISM_BROWSER_TIMEOUT` instead of being combined with it.
- `press`, `back` and `forward` go through the host's `beforeSideEffect` hook, with `key` or `direction`. `hover` and
  `close_page` do not. Each counts as one action, and all but a
  move without a history entry make the refs of a snapshot stale.
- `back` and `forward` follow the egress policy as it is now, not as it was when the page was first opened. On Chromium
  the destination is read over CDP (whatever `cdp` is set to) and checked before the page moves; the hook gets it as
  `url`. A denied one fails with `ERR_PRISM_BROWSER_POLICY`, the page stays, and nothing of the destination is
  returned. Where the page arrives is checked again, frames and redirects included, also when it did not finish loading.
- A remote browser can bring a page back from its back/forward cache, as it was left and without a new request. Start it
  with `--disable-back-forward-cache` when `back` must always load the page again; launched browsers do so.
- Without CDP (Firefox, WebKit) the check comes only after the move, and closes a page that arrived at a denied URL;
  its requests are still checked one by one. There, "no history entry" means that the URL did not change and no
  response came, so a move between two entries with the same URL is reported as none.
- `close_page` shows no `beforeunload` prompt: what was typed into the page is lost. An open dialog of that page goes with it.

## Screenshots

- `browser_act { action: "screenshot", format: "jpeg", quality: 70, maxWidth: 1280 }` gives a smaller image, and
  most providers charge an image by its size in pixels. Lower values cost less and make small text harder to read.
- With `maxWidth` the browser renders the picture smaller itself (CDP `Page.captureScreenshot`): the image is at most
  that many pixels wide, on a high-density screen too, and a page that is narrower is not blown up.
  `metadata.downscaled` is `true` when it was made smaller. This costs one more small capture, to measure the page.
- Without CDP (`cdp: "off"`, Firefox, WebKit) `maxWidth` cannot be applied: the image has one pixel per CSS pixel,
  `metadata.downscaled` is `false`, and the result says so.
- `clip` counts from the corner of the viewport, or of the document with `fullPage`.
- An image over `limits.maxScreenshotBytes` is taken again as JPEG with quality 60 (skipped when it already was a JPEG of
  60 or less), then, with CDP, at half the width. Only then the action fails. Each capture counts toward
  `limits.maxScreenshots`, so one large page can use three of them.
- `limits.maxScreenshotMegapixels` holds for every returned image. With `maxWidth`, a picture that would be over it is
  refused before it is taken; there is no smaller retry for it.

## A remote browser

```jsonc
{
  "remote": {
    "endpoint": "wss://browser.vendor.example/cdp",
    "allowRemote": true,
    "headers": { "Authorization": { "ref": "env:BROWSER_TOKEN", "prefix": "Bearer " } }
  },
  "egress": { "allow": ["*.corp.example"] },
  "directEgress": true
}
```

- **Endpoint.** `ws:`, `wss:`, `http:` or `https:`, without a user name, password or fragment. Outside loopback it needs
  `allowRemote: true` and `wss:` or `https:`, because whoever has the connection controls the browser.
- **Tokens.** Put a token in `headers`. If the vendor wants it in the URL, write the whole URL to an `env:` or `keyring:`
  secret and set `endpoint` to that ref. A literal endpoint with a query string is refused, because `agent.inspect()`
  shows the config. A token in the path of a literal endpoint cannot be recognised, so use a ref for that too.
  Notes and errors give one fixed reason ("HTTP status 401", "ECONNREFUSED") and never the URL or a header value.
- **Give this package a browser of its own.** Each session gets a new context, never the remote's default one. But the
  redirect check pauses the responses of every context in that browser, so two agents, or an agent and a person, on
  one browser block each other's pages.
- **The remote's network is the browser's network.** Its operator can read every page, cookie, stored login and filled
  secret. `egress` applies as it does locally. A proxy address is opened from the remote machine, and with `allowLoopback` a loopback
  URL means the remote machine's own. `containedProxy.denyDirectEgress` is then a statement about its firewall, not yours.
- **WebRTC.** The package removes it from pages, but it cannot give a running browser the launch flag of the list
  below. Start it with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` yourself. Setup writes a `warn` note
  about this and the point above.
- **Reconnect.** When the connection drops, all pages and cookies are gone, and calls fail with "the browser crashed;
  call browser_open". The next `browser_open` connects once, and reads the refs again, so a rotated token works. If that
  fails, the call returns `ERR_PRISM_BROWSER` "remote browser unavailable" and the one after it tries again. If the *first* connection
  fails, at setup, no tools are registered, as after a failed launch: restart the agent when the browser is up.
- **A dead connection that was never closed** (a NAT that forgot it) is noticed only when the operating system gives up
  on it, which can take minutes. `browser_open` waits that long.
- **Uploads** work: the bytes go over the connection. **Downloads** are written by the browser to its own disk, so
  `quarantine` is refused for an endpoint outside loopback. On loopback they work when the browser runs on this machine and can
  write to its temporary directory; behind a tunnel or in a container each download fails with "download
  quarantine failed", and its file stays on the browser's machine.
- **Redirects.** For an `http(s):` endpoint the package reads `/json/version` itself, follows no redirect, uses no
  `HTTP_PROXY`, and connects only to the endpoint's own host and port, with TLS if the endpoint has it. A redirect of
  the WebSocket handshake itself is followed once by Playwright 1.63, to any address, also a plaintext one: it leaves out `Authorization` but
  sends the other headers. So prefer `Authorization` for the token.
- **Dispose** closes the package's contexts and the connection. The browser keeps running, and a vendor may bill it until
  its own timeout.

**Live-account status (0.17.0).** The remote browser path was exercised against a locally launched Chromium reached over a relayed CDP endpoint with `PRISM_TEST_PLAYWRIGHT=1`; D6 named no hosted browser vendor endpoint, so no hosted remote service was tested.

## Cost, security, and failure behavior

- Import is inert. Importing the package loads no `playwright-core`; only `setup` imports it, and
  only when the package is listed.
- Without `remote` the package launches the host-installed Chromium (`chromium.launch`, honoring `executablePath` and
  `channel`) and never downloads a browser binary. `playwright-core` is an optional exact peer
  (`1.63.0`); the host supplies the binary, image, and cache.
- Egress is fail-closed: without `containedProxy` or `egress.proxies` every external request is denied.
  Playwright routing is defense in depth — production DNS/private egress is a host firewall/proxy.
- `egress.proxies` gives every session's context its own proxy, chosen by the session's
  `ownership.tenantId`: the tenant's entry, else `default`. A tenant with neither is refused at
  `browser_open` ("no proxy is configured for the tenant of this session"). (`web_fetch` goes out directly
  in that case, so set `default` if everyone must use a proxy.) A tool argument cannot influence the
  choice. `auth` is an `env:` or `keyring:` ref whose value is `user:password`; it is resolved once per
  context with the tool call as the caller, and errors never repeat it.
- A configured proxy routes the context's traffic. It does not prove that nothing can leave another way,
  which is what `containedProxy.denyDirectEgress` states about your firewall. The proxy opens the names and addresses it is asked for, so with
  `allowLoopback` a loopback URL means the proxy machine's own loopback.
- WebRTC and WebTransport are off: no route sees them, and without a proxy they reach any address, private ones
  included. A script that runs first in every document and every served worker script removes them, and
  Chromium is launched with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. A page that needs
  a video call does not work. A worker made from a `blob:` URL still has WebTransport; only a proxy or
  firewall stops that one. A host that launches the browser itself should pass the same flag.
- A context keeps the tenant it was opened for. A later run of the same session under another tenant
  fails with `ERR_PRISM_BROWSER_STATE`; `browser_close` and then `browser_open` starts a new context. With a
  `browser.storageState` service or a `vault`, the same holds for another user or principal of the tenant.
- `directEgress: true` is the explicit opt-out: requests leave the host with no proxy, and setup writes
  the `warn` note "browser: directEgress is on; requests leave this host without a proxy, and private
  addresses or denied ranges reached through DNS are not blocked". Every check below (schemes, `egress`
  with its SSRF rules, redirect hops, WebSockets, worker shims) still applies. What it does not cover is a
  public name whose DNS answer is a private address: the check reads the URL, and only a proxy or
  firewall sees the resolved address. Use it with `egress.allow` for local work; use `containedProxy` or
  `egress.proxies` in production.
- Destinations are checked with the kernel's egress policy (`createEgressPolicy` in `@arnilo/prism/net`),
  for `http`, `https`, `ws` and `wss` alike, also when `egress` is not set. Loopback names and addresses
  need `egress.allowLoopback`; IPv4-mapped forms such as `[::ffff:127.0.0.1]` stay denied. The other
  addresses the kernel blocks (private, reserved, `.local`) need `egress.allowPrivate` or an
  `egress.allowCidrs` entry. Cloud metadata and link-local addresses open only through an `allowCidrs`
  entry inside their range.
- The check reads the URL only, because the browser resolves names itself. So `egress.denyCidrs` and
  `allowCidrs` cover IP-literal URLs: a public name that resolves into a private or denied range is the
  proxy's or firewall's to stop. (`web_fetch` checks every resolved address.)
- `createEgressPolicy` in `@arnilo/prism-tools/coding` has the same name and is a different object: the
  rules of the coding sandbox's own proxy.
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
  its own timeout (`navigationTimeoutMs` for navigation, `back` and `forward`, `waitTimeoutMs` for `wait`, otherwise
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
  A host that builds the manager calls it with `{ sessionId, runId }` (plus the session's `ownership`
  and `principal`, when it has them) and closes it with `closeSession(sessionId)`. `manager.close()` also
  waits for sessions that are already closing, each bounded by `limits.closeGraceMs`, so the browser can be
  closed right after it.
- A host that builds the manager can pass `contextOptions(request)`. It is called once for every context the
  manager opens, with the `owner` and the live tool context (`caller`), and returns the `proxy`,
  `storageState` and `recordHar` of that context, `perUser` (refuse another user of the tenant) and
  `beforeClose` (runs before the context closes, with the reason and a way to read its storage state); no other
  `newContext` option is taken from it. It is
  bounded by `limits.actionTimeoutMs` and aborted when the session closes. If it throws, the call fails
  with a fixed message and no context opens. A returned proxy satisfies `requireContainedProxy` for that
  session; it cannot be combined with `containedProxyAttestation`. The `vault` option takes the entries and a
  `resolve` function, and `manager.takeEgress(sessionId)` returns the audit entries.
- `limits.maxPages` caps the pages open at once in a session: a closed page leaves the session and
  frees its slot, so a run can open and close pages past it. `limits.maxListeners` caps the event
  listeners the manager attaches to one context (one each for routing, popups and downloads, two for
  navigation records, one for the redirect-hop fallback where there is no browser-level CDP session, and four per open page); a
  main page over it is closed and the call fails with `ERR_PRISM_BROWSER_LIMIT` naming
  `maxListeners`, and a popup over it, `maxPages` or `maxPopups` is closed.
- If the browser crashes or its process is killed (Playwright's `disconnected` event), every session
  is marked crashed and its calls fail with "the browser crashed; call browser_open". The next
  `browser_open` launches Chromium again with the same options, or connects again with `remote` (once, however many sessions call
  it), closes the crashed process, and gives the session a fresh context: pages, cookies and
  unreleased quarantined downloads of the crashed context are gone. A page crash is reported the same
  way for its session, and `browser_open` replaces that context. A host that builds the manager
  passes `relaunch` to get this; without it, `open` after a disconnect fails with
  `ERR_PRISM_BROWSER_CLOSED`.
- An aborted run stops its browser action: `wait` stops sleeping, and a navigation stops loading
  (CDP `Page.stopLoading` on Chromium; the page is left as it was, not sent to `about:blank`) and
  fails as aborted.
- Missing peer, failed launch or failed first connection is a status note and an inert package, never a throw. A setup step
  that fails after the launch (for example a `limits` value the manager refuses) closes the launched
  browser, or the connection, before the error propagates.

## Example

```ts
import { createAgent } from "@arnilo/prism";
import toolsBrowser from "@arnilo/prism-tools/browser";

// Production: every request goes through the host's contained proxy, and only to these hosts.
const agent = await createAgent({
  model,
  packages: [
    toolsBrowser({
      containedProxy: { proxyEndpoint: "http://egress:3128", denyDirectEgress: true },
      egress: { allow: ["*.corp.example"] },
    }),
  ],
});

// Several tenants: each session browses through its tenant's proxy, everyone else through the default.
const shared = await createAgent({
  model,
  packages: [
    toolsBrowser({
      egress: {
        proxies: {
          default: { url: "http://egress.corp:3128" },
          byTenant: { acme: { url: "http://acme-egress.corp:3128", auth: "keyring:acme-proxy" } },
        },
      },
    }),
  ],
});

// A login the model can use and not read.
const crm = await createAgent({
  model,
  packages: [
    toolsBrowser({
      containedProxy: { proxyEndpoint: "http://egress:3128", denyDirectEgress: true },
      egress: { allow: ["crm.corp.example"] },
      vault: [{ name: "crm-login", origin: "https://crm.corp.example", ref: "keyring:crm-password" }],
    }),
  ],
});
// browser_act { action: "fill", target: { label: "Password" }, secret: "crm-login" } -> "filled secret crm-login"

// Local development: no proxy, narrowed to one host (writes a `warn` status note).
const dev = await createAgent({
  model,
  packages: [toolsBrowser({ directEgress: true, egress: { allow: ["example.com"] } })],
});
```

With none of `containedProxy`, `egress.proxies` and `directEgress`, the package loads but denies every navigation with
"contained proxy attestation required for external browser egress".

The 0.12 factory names (`createBrowserTools`, `createBrowserManager`, `connectObscuraCdp` over
`@arnilo/prism-tools/web`, the limits/normalize/policy helpers, and the structural Playwright types)
stay exported for hosts that build tool lists by hand and supply their own browser.

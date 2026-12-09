# Phase 20 Part G — protocol hosts: session lifetime, principal isolation, safe MCP defaults, and driver backpressure

## Objectives

- Close the sessions the host libraries open (hosts-protocol HP-01). `agent.session()` keeps every handle in the agent's `openSessions` until `close()` (`src/agent-session/create-agent.ts:184-203`), and remote, AG-UI, the MCP server, devtools, headless and ACP open one per request or RPC and never close it. Probes: 20 AG-UI requests on one thread leave 20 open sessions; 50 remote `sessions.open` then disconnect leave 50; 5 MCP `tools/call` over stateless HTTP leave 5; 10 devtools replay polls leave 10.
- Keep one failed firing from halting the headless scheduler (HP-02).
- Deliver a remote run's outcome when one event or the final message is larger than a frame, and stop sending the final message four times (HP-03).
- Isolate principals in `remote` and `a2a` beyond the sessions open in this process (HP-S1, HP-S2).
- Make `serveMcp({ http })` closed by default (HP-S3).
- Stop a burst of vendor notifications from failing a JSON-RPC driver run (kernel-plumbing KP-1).

## Expected Outcome

- Closing a session handle while another handle of the same session id is open in the same agent releases only that handle; `session.closed` reaches packages when the last handle for the id closes, and `session.opened` when the first opens (Task 1 re-cut). So a host that closes its handles cannot end another handle's per-session package state (the coding package kills a session's background processes and forgets its worktree binding on `session.closed`, `packages/tools/coding/src/index.ts:294`, `:336`).
- Hosts that open a handle for one request (devtools reads, MCP stateless calls, headless resume and recovery, ACP replaced handles) close it in `finally`. Hosts whose session spans requests (AG-UI threads, remote `sessions.open`) keep one handle per session id and principal in a bounded registry with an idle timeout and close it on eviction, on an explicit close (remote `sessions.close`), and on host close. The MCP server closes a stateful session's handle when the MCP session ends.
- A failed firing is recorded on its schedule as `failed` and the scheduler keeps running; storage and decode failures are reported through a new `onError` callback and skipped.
- `remote` never sends a frame larger than the smaller of the server's and the client's frame limit; an oversized event becomes a small `run.event.omitted` notice, and `run.settled` is always sent, carrying the final message once.
- When `remote` has an authenticated principal and `a2a` an authorized principal, and the host gave no ownership scope, sessions are opened under a scope derived from the principal, so the kernel's ownership checks hold for stored, evicted and restarted sessions. A host that wants shared sessions says so with `ownershipFor: () => ({})`.
- `serveMcp({ http })` refuses to start without `authorize`, checks the Host header against loopback names when `allowedHosts` is unset, and exposes no agent command as an MCP prompt unless the host lists it.
- The JSON-RPC driver transport pauses reading the vendor's stdout when its frame queue is full instead of failing the run.

This plan implements roadmap **Phase 20 Part G** (entry written by plan 241 Task 2; Phase 20 is not in `roadmap.md` until that task lands). It changes two kernel contracts — when `session.closed` and `session.opened` fire for a session id with several open handles, and `JsonRpcPeerOptions.onNotification` in `@arnilo/prism/driver-kit` may return a promise that the peer awaits — so **Task 1 is the phase review**. Ships in 0.15.0; this plan bumps no version and publishes nothing (plan 252 does).

The `session.closed` change is pulled into 0.15.0 under the brief's enabling rule: HP-01 cannot be fixed by "close in `finally`" alone, because closing one handle today fires `session.closed` for the id, and devtools (which reads sessions a live host is running) or two concurrent requests on one thread would then end the other handle's background processes and worktree binding. Kernel-run K4 (closed subscribers kept) and K17 (kernel idle eviction) stay in plan 255: per-request handles are dropped whole once closed, so K4 does not block HP-01, and the host registries here bound the leak without K17. The registries are written per host; plan 262 consolidates them into the host kit (REPORT §6.1). Related backlog entry: "Close the agent's sessions on `agent.dispose()`" (`plans/backlog.md:386`), not folded in.

The probe scripts are in `code-reviews/2026-12-05-non-memory/probes/hosts-protocol/` and `probes/kernel-plumbing/` (git-ignored); each task restates its scenario and turns the probe into a named test first.

Cost knobs: the AG-UI and remote registries keep up to their cap of idle sessions (history snapshot and package state each) in memory for `idleSessionMs`; both are host settings with documented defaults, and a lower `idleSessionMs` trades memory for a store read on the next request of an idle conversation.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line`:
      - (a) **Session handles.** How `agent.session()` builds a handle per call (`create-agent.ts:189-216`), what `close()` does (`src/agent-session/session.ts:929-952`: children, background settle, `session.closed` through `observeOnly`, subscribers, `openSessions.delete`), and every way two handles of one id can be open in one agent today (hosts below, `packages/hosts/headless/src/scheduler/index.ts:352-365` and `scheduler/firing.ts:27`, a host plus devtools).
      - (b) **`session.closed` and `session.opened` consumers.** Every package and host hook on either (`packages/tools/coding/src/index.ts:294`, `:318`, `:336`; `packages/tools/web` fetch cache; `packages/memory/system/src/ltm/index.ts:666-674`, `ltm/provider.ts:34-37`; the browser manager; devtools' agent feed), and for each whether it keys by session id and is safe when `session.closed` fires once per id and `session.opened` once per handle.
      - (c) **Host opens.** Each `agent.session(` call in remote (`serve.ts:427-468`), AG-UI (`handler.ts:240-300`), MCP server (`serve.ts:226-232`), devtools (`serve.ts:136`, `:150`, `:180`), headless (`authority.ts:26-39`, `recover.ts:114`, `scheduler/firing.ts:27`, `scheduler/index.ts:358`), ACP (`serve.ts` session/new, session/load, `remember`), A2A (`serve.ts:168-210`), with who owns the handle afterwards.
      - (d) **Driver-kit peer.** `createJsonRpcPeer` (`src/driver-kit/process/json-rpc.ts:45-130`): that notifications are handled inline in the read loop (`:59-62`, `:118`), that `readJsonl` is a pull-based async iterator over the readable (so an awaited handler pauses the pipe), every caller of `createJsonRpcPeer`, and whether any frame consumer waits on a vendor reply that would sit behind paused notifications (`packages/hosts/driver-process/src/transports/json-rpc.ts:96-115`: `open` awaits `peer.request` while frames accumulate).
      - (e) **Ownership derivation.** How the kernel compares a session's stored owner fields with an open's scope (`narrowScope`, `create-agent.ts:197`; the branch check), what an unscoped stored session does under a scoped open, and what an agent-level `ownership.userId` does to a derived `userId`.
      - (f) **Remote protocol.** `REMOTE_PROTOCOL` and capability negotiation (`packages/hosts/remote/src/protocol.ts:3-30`), the `initialize` params, and how `connect.ts:85-95` and `session-proxy.ts:214-216` consume `run.settled` and `close()`.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–9 is written as "Task N assumed X; the code does Y; Task N changes to Z". If (b) finds a consumer that relies on `session.closed` per handle, Task 2 is re-cut before any code.
    - Security: Records whether any consumer of `session.closed` releases a secret or a credential binding (it must still be released when the last handle closes).
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/hosts-protocol.md` HP-01, HP-02, HP-03, HP-S1, HP-S2, HP-S3; `areas/kernel-plumbing.md` KP-1; `areas/kernel-run.md` K4, K6, K17 (plan 255)
      - `docs/agent.md` (sessions, `dispose`), `docs/events.md` (`session.opened`/`session.closed`), `docs/drivers.md`, `docs/host-security.md:136-140`, `:170`, `:174`
    - Options Considered:
      - Close in `finally` in every host with no kernel change — rejected: (a) and (b) show it ends another handle's package state.
      - Pull K17 (kernel idle eviction) forward instead — rejected: eviction would fire the same per-handle `session.closed`, and it is a larger change than the last-handle rule.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–9.
    - API Notes and Examples:
      ```bash
      timeout 60 graft grep "agent.session(" packages/hosts
      timeout 60 graft grep "\"session.closed\""
      timeout 60 graft callers createJsonRpcPeer --depth all
      ```
    - Files to Create/Edit:
      - `plans/247-…md`: the task note only
    - References:
      - hosts-protocol HP-01, HP-02, HP-03, HP-S1, HP-S2, HP-S3; kernel-plumbing KP-1; kernel-run K4, K17 (plan 255)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **Method.** Read the tree at HEAD `51604bca` plus the uncommitted working tree (plans 242–246 changes). Three read-only reviewers ran in parallel: (b), (c), and (d)+(f). I covered (a) and (e) myself. Their load-bearing claims were re-checked at source:
      - `create-agent.ts:185-232`, `:239-288`, `:391-405`
      - `session.ts:457-501`, `:965-989`, `:1140-1157`, `:1267-1271`
      - `sessions.ts:24-48`, `session-stores.ts:807-810`
      - `coding/src/index.ts:388-434`, `hooks-json/src/compile.ts:473-485`, `delegate/src/runtime.ts:799-810`
      - `json-rpc.ts:10-16`, `:55-64`, `:98-128`; `driver-process/src/transports/json-rpc.ts:25-50`, `:96-110`
      - `remote/src/serve.ts:85-90`, `:313`, `:340-368`, `:372-392`, `:444-468`
      - `mcp-server/src/serve.ts:60-63`, `:225-250`; `acp/src/serve.ts:120-133`; `headless/src/resume.ts:76-104`, `authority.ts:22-42`
      - `a2a/src/serve.ts:160-210`, `:700-721`; `docs/host-security.md:130-140`
      
      Many line numbers in the task texts have drifted; the ones below are current. No repo file changed except this plan.
    - **(a) Session handles.**
      - **Registry.** `openSessions` is a `Set<RuntimeAgentSession>` in the `createAgent` closure (`create-agent.ts:185`). It is exposed to sessions as `AgentRuntime.openSessions` (`runtime-registry.ts:26`, set at `create-agent.ts:414`). It is not stored in the registry module.
      - **Adds and deletes.** Entries are added in three places:
        - `openSession` (`create-agent.ts:203`, removed again on a failed open at `:207`);
        - `fork` (`session.ts:1150-1155`);
        - children, through `openAgentSession`.
        
        The only delete is in `closeSession`'s `finally` (`session.ts:985`).
      - **One handle per call.** Every `agent.session()` call builds a new `RuntimeAgentSession` (`create-agent.ts:202`). There is no deduplication by id. Each handle has its own subscribers, background tracker (`session.ts:307`), package state hydration, and `abort()`. The only arbiter between two writers on one id is the store's tip check.
      - **`close()`.** It is idempotent per handle (`session.ts:965-968`). `closeSession` (`:974-989`) runs in this order:
        1. closes its children (`:976`);
        2. awaits `ready()` and then the background settle (`:979-980`);
        3. in `finally`, emits `session.closed` through `observeOnly` (`:982`);
        4. closes subscribers (`:983`);
        5. deletes itself from `openSessions` (`:985`) and from its open parent's children (`:986`).
      - **`observeOnly` reaches hooks and `agent.subscribe()` only** (`:1267-1271`), not the handle's own subscribers. `session.opened` fires from `:457`, `:481` and `:501`.
      - **`dispose()`** aborts every handle, then closes them one at a time (`create-agent.ts:398-399`).
      - **Child lookup.** `openChildSession` attaches a child to the *first* non-closing handle with the parent id (`:239-246`). `reopenChildSession` reuses an open child of that parent (`:276`).
      - **Ways two handles of one id coexist today:**
        - concurrent AG-UI requests on one `threadId` (`ag-ui/src/handler.ts:250`, `:284`; there is no busy guard);
        - remote repeat or concurrent `sessions.open` (`serve.ts:447`, `:465-466`);
        - remote resume through `resumeAuthority`, which runs on the authority's own handle (`serve.ts:385-386` → `authority.ts:39`);
        - headless `resumeWhenAnswered`: a reader handle (`resume.ts:80`) plus the authority's resume handle (`authority.ts:39`);
        - devtools reads of a live host's session (`devtools/src/serve.ts:136`, `:150`, `:180`);
        - scheduler `trigger`: concurrent triggers share the deterministic parent id (`scheduler/index.ts:355-358`), and command and workflow firings open `{ id: parent.id }` next to the parent handle (`firing.ts:27-29`);
        - MCP concurrent `sessionFor` on one key (`mcp-server/src/serve.ts:227-231`; get, await, set, with no in-flight promise);
        - ACP `session/load` of an open id (`acp/src/serve.ts:132` overwrites the map entry);
        - A2A concurrent first requests for one `contextId` (`a2a/src/serve.ts:174-194`);
        - channels approval resume (`channels/src/runtime-turn.ts:304`) beside a turn handle (`:537`);
        - recover runs that share a `sessionId` (`recover.ts:114`, parallel workers).
    - **(b) `session.closed` / `session.opened` consumers.** Every stateful consumer keys its state by session id. None relies on `session.closed` firing per handle, and none releases a secret, credential binding, keyring entry or `CredentialContext` on close. The coding forge token is resolved per call (`coding/src/index.ts:394-403`). For several consumers the change *fixes* a live bug, where closing one handle tore down a sibling handle's state.
      - **delegate** `runtime.ts:801-809` (closed): drops the parent's delegations, then settles and force-disposes held worktrees.
      - **hooks-json** `compile.ts:475-484` (opened) and `:617-619` (closed). On opened it runs the user's external `SessionStart` commands and queues their context on the per-id state. On closed it deletes that state.
      - **wiki** `knowledge/wiki/src/extension.ts:293-303`. On opened, `curator.opened` resets `turns[id]` and schedules a consolidation pass (`consolidate/curator.ts:85-88`). On closed, `curator.closed` and `pointer.forget` run (`context.ts:95-98`).
      - **memory-system LTM** `ltm/index.ts:794-805` (closed; ten per-id trackers) and `ltm/provider.ts:34-37` (closed). The task's `:666-674` had drifted.
      - **coding**:
        - worktree routing `index.ts:390-392` → `workspace/routing.ts:72-74`;
        - language servers `:405-422`. This is the only open/close tracker: a `Set` of ids. It disposes *every* diagnostics server when the set empties, so today one handle's close kills servers another handle uses;
        - shell background `:431-434` → `agent/shell-background.ts:253-258` (`killSession`).
      - **web** fetch cache `web/src/index.ts:204` → `cache.ts:104-107` (`dropSession`).
      - **browser manager**: no consumer. The hits at `manager.ts:248`, `:262`, `:371`, `:638` are a boolean field on a browser session.
      - **devtools agent feed**: no state. Events pass through to SSE (`devtools/src/serve.ts:184`).
      - **remote** forwards `agent.subscribe()` events (`serve.ts:261`).
      - `examples/memory-system.ts:146-151` (opened) re-reads services, which is idempotent.
      - **`session.opened` is not idempotent per id for two consumers.**
        - hooks-json re-runs the external `SessionStart` commands and queues their context a second time, against its own "once per session" contract (`compile.ts:6`).
        - The wiki curator resets its turn counter and schedules another pass.
        
        So today every devtools replay poll runs the user's `SessionStart` commands.
    - **(c) Host opens.** "Never closed" means the handle stays in `openSessions` until `agent.dispose()`.
      - **remote**:
        - `sessions.open` at `serve.ts:447` stores the handle in `state.sessions[principalKey][id]` and `sessionOwners` (`:458-467`). It is never closed: there is no close method, and dispatcher close (`:593-596`) only detaches host UI and the agent-events feed.
        - A repeat open keeps `known` and drops the fresh `opened` without closing it (`:465-466`).
        - `run`, `continue` and `resume` reuse the stored handle (`:319-325`). With `resumeAuthority`, the resume runs on a second, authority-owned handle (`:385-386`).
      - **AG-UI** `handler.ts:250` (run) and `:284` (resume) open one handle per request. Neither is ever closed: `mapped()` only aborts on early stop (`:379`). There is no per-thread busy guard.
      - **MCP server** `serve.ts:229`:
        - The key is `ctx.sessionId ?? instanceId` (`:248-249`). `instanceId` is a new `mcp-<uuid>` per factory call (`:62`), so a stateless HTTP request adds a new key and handle every time.
        - Handles are never closed. stdio `close()` clears the map without closing (`:110-111`), and HTTP `close()` does not touch the map.
        - The web handler's table (`server.ts:54`) drops a session on DELETE (`:160`) without telling `serveMcp`.
      - **devtools** `serve.ts:136`, `:150`, `:180`: never closed. The feed's close (`:187-197`) returns its iterators only.
      - **headless**:
        - `authority.session` (`authority.ts:26-29`) and `resume` (`:39`) never close.
        - `resume.ts:80` (`resumeWhenAnswered`) opens a reader handle that is never closed. It is not in Task 3's list.
        - `recover.ts:114`: never closed.
        - The scheduler firing closes in `finally` (`firing.ts:56`; the open sits before the `try` at `:27`, and a failed open is already dropped by the kernel at `create-agent.ts:206-208`).
        - Scheduler create `index.ts:311` closes at `:333`; trigger `:358` closes at `:363`.
      - **ACP** `serve.ts:83` (new) and `:321` (load, through `openStored`) store into `sessions` via `remember` (`:131-132`). Nothing is ever closed:
        - `close()` (`:122-128`) unbinds and clears only;
        - nothing hooks `connection.closed`;
        - a reload orphans the old handle, which `session/cancel` then cannot reach.
      - **A2A** `serve.ts:185`: closed on LRU eviction (`:206`) and on handler `close()` (`:731-733`). Two races remain:
        - concurrent first opens of one `contextId` orphan one handle (`:174-194`);
        - `entries()` is awaited before `reserve` marks the entry busy (`:579-582`, `:455`), so an eviction can close a handle that is about to be used.
      - **Not in this plan's scope, and also never closed:**
        - channels: `runtime-turn.ts:537` opens per turn (fallback `:544`), and `:304` per approval resume;
        - evals: `experiment.ts:235` per item and trial, `scenario-runner.ts:137` per scenario.
        
        Plan 248 does not cover them (its scope is CH-1–3 and EV-1). They are handed to plan 263 (channel adapter kit), and to Further Actions below for evals.
      - `apps/prism-agent` CLI closes through `agent.dispose()` (`cli/run.ts:74`).
    - **(d) Driver-kit peer.**
      - **Notification path.** `onNotification` is typed `=> void` (`json-rpc.ts:14`) and is called without `await` inside `handle` (`:60-62`). The read loop `for await (… readJsonl(…))` (`:102`) awaits `handle` for every notification (`:119`). Requests run detached only when `concurrency > 1` (`:108-118`).
      - **`readJsonl` is pull-based** (`jsonl.ts:20-73`: an async generator over the stream's async iterator that yields one line at a time, with no `data` listener). An awaited handler therefore stops pulling, even in the middle of a chunk. Slack before the vendor blocks is the rest of the current chunk, the Readable's `highWaterMark`, and the OS pipe buffer (about 64 KiB).
      - **A throwing handler** ends the loop. `finally` rejects every pending request (`:121-124`), `closed` rejects, and driver-process fails the run through `peer.closed` (`transports/json-rpc.ts:85-88`).
      - **Callers.** The only production caller of `createJsonRpcPeer` is `packages/hosts/driver-process/src/transports/json-rpc.ts:43` (`maxConcurrentRequests: 8`). The tests are `src/driver-kit/__tests__/helpers.test.ts`, and none of them exercises `onNotification`.
      - **Frame queue.** Notifications and invalid lines are `push`ed into `frames` (`:47-49`). At 256 entries the run fails with `pending frame limit exceeded` (`:30-38`).
      - **`open` waits on a reply that sits behind notifications.** `open` awaits `peer.request` (`:106-108`), and `driver.ts:301-310` calls `open` for every opening frame before it starts draining `transport.frames` at `:325`. So the reply does sit behind the notifications on the pipe.
      - **No other frame consumer awaits a vendor reply.** `send` is fire-and-forget (`:117-123`), and server→client requests run detached.
      - **New hazard.** The frame consumer's `send` (`turn.ts:50`, `:102`, `:109`) awaits the stdin writer's drain. Suppose reading is paused on a full queue, and the vendor stops reading stdin while it is blocked writing stdout. Then both sides block.
    - **(e) Ownership derivation.**
      - **Narrowing.** `narrowScope(base, requested, kind, mode)` (`src/agent/sessions.ts:24-43`) lets a request add fields the base left undefined. In `throw` mode, which open (`create-agent.ts:199`), child open (`:251`) and run (`session.ts:856`, `:913`, `:952`) all use, changing a field the base set throws `OwnershipScopeError`. Query filters use `base` mode, where the agent's value wins (`sessions.ts:46-48`).
      - **Open check.** Opening a stored id requires `entriesInScope(snapshot.entries, sessionScope)` (`create-agent.ts:226-229`; `session-stores.ts:807-810`): every entry must carry each scope field with the same value. An unscoped stored session under a scoped open is `SessionNotFoundError`. Runs re-check at `session.ts:952-953`. Scoped `sessions.list` uses the owner columns, and NULL never matches a set field (plan 246 Task 1), so unscoped sessions are invisible to a scoped list.
      - **Agent-level `ownership.userId`.** A derived `userId` that differs from it throws (it does not merge silently). So Task 7 must drop every field the agent's own `ownership` sets, as it already says.
      - **remote** derives the scope in one place (`serve.ts:313`). It reaches open (`:451`), list (`:477`), and run, continue and resume options (`:499-518`). The `resumeAuthority` path carries it through `runOptions` (`:384-386`, narrowed at `session.ts:913`). The default goes into `state.ownershipFor` (`:152`).
      - **a2a** derives the scope in one place (`authorizeCall`, `serve.ts:719`: `result.ownership ?? options.ownershipFor?.(principal)`). Its principal key format matches remote's `principalKeyOf` (`remote/src/serve.ts:88-90`).
      - `docs/host-security.md:138`'s "Independently of `ownershipFor` … fails closed" holds only for sessions that are open in this process (`sessionOwners`, `serve.ts:456-460`), as HP-S1 says.
    - **(f) Remote protocol.**
      - **Constants.** `REMOTE_PROTOCOL = "prism.remote/1"` (`protocol.ts:3`), matched exactly (`:98-100`). `KNOWN_CAPABILITIES = ["hostUi","hostUi.secret","agentEvents"]` (`:6`). `CLIENT_METHODS` has 13 entries with no close method (`:13-27`). `SERVER_NOTIFICATIONS = ["run.event","run.settled","agent.event"]` (`:30`).
      - **Initialize.** The client sends `{ protocol, capabilities }` (`dispatcher.ts:259-263`), and the server agrees on the intersection (`dispatcher.ts:118-134`; offered at `serve.ts:554`). `transports/client.ts` does not take part in `initialize`; it holds the client's frame limits (`:35`, `:121-122`).
      - **Unknown methods.** After initialize the server answers `method_not_found`, which the client rejects as `RemoteError("method_not_found")` (`dispatcher.ts:104-107`, `:156-165`). Before initialize it answers `not_initialized`. Unknown notifications are dropped (`:201`).
      - **Forwarding.** In `forward`, *any* rejection of `run.event` sets `gone` (`serve.ts:347-350`), and that includes stdio `frame_too_large` (`transport.ts:124-126`, rethrown at `dispatcher.ts:74-80`). After that, `run.settled` is skipped (`:352`). An oversized `run.settled` is swallowed by the `catch` (`:364-365`). The client's run hangs until disconnect.
      - **Outbound size by transport.**
        - WebSocket: no explicit check. Bun's `maxPayloadLength`, `backpressureLimit` and `closeOnBackpressureLimit` (`transports/network.ts:225-234`) most likely close the connection (not verified).
        - HTTP/SSE: enqueues with no check (`network.ts:152`).
      - **`run.settled` payload.** `projectResult` (`serve.ts:191-222`) carries the final message as `text`, `content` and `message`, plus `messages` (every completed message). Each of those has already gone out as a `run.event`.
      - **Client side.** `connect.ts:91-94` routes `run.settled` to `session-proxy.ts:111-133` (`settled`), which does not match `runId`. `Session.close()` (`:214-216`) only closes local subscribers.
    - **Effects on Tasks 2–9:**
      - **Task 2 (re-cut).**
        - Task 2 assumed that `session.opened` consumers are idempotent per id. hooks-json re-runs the user's external `SessionStart` commands and queues their context per handle (`compile.ts:475-484`, contract at `:6`), and the wiki curator re-schedules. Task 2 changes to fire `session.opened` only for the first handle of an id, symmetric with `session.closed`. That is the "unless Task 1 (b) finds a consumer that needs it" case the plan named.
        - Task 2 assumed that `observeOnly` reaches the handle's subscribers. It does not (`session.ts:1267-1271`), and the criterion is reworded.
        - Task 2 assumed the count lives in `runtime-registry.ts`. `openSessions` lives in `create-agent.ts:185`, and the registry only exposes it. The per-id count is kept beside the Set: in the closure, exposed through `AgentRuntime`, and maintained at all three add sites (open, fork, child) and at the one delete.
        - Task 2 did not order the check. If two handles of one id close concurrently and each checks for the other *before* deleting itself (today's order emits first and deletes at `:985`), neither emits. Task 2 changes to decrement and remove first in `closeSession`'s `finally`, then emit when the count reaches 0. JS runs the two `finally` blocks one after the other, so exactly one emits.
      - **Task 3.**
        - Task 3 assumed `serveMcp`'s `sessionFor` opens once per key. It does get → await → set, so concurrent calls orphan a handle. Task 3 caches the in-flight open per key.
        - Task 3 listed `authority.resume`, `session(id)` and `recover`. `resumeWhenAnswered` (`resume.ts:80`) also opens a reader handle, and Task 3 adds it explicitly.
        - ACP has no `connection.closed` hook today; Task 3 adds one.
        - The scheduler firing's open already fails safe (the kernel drops a failed open). The move into `try` stays with Task 5, for the failure record.
      - **Task 4.**
        - Task 4 assumed that remote `sessions.open` may open and then close the duplicate. Every open re-reads the branch and (before Task 2's re-cut) re-fires `session.opened`. Task 4 changes to return the principal's held handle without calling `agent.session` when the principal already holds that id, and to keep the open-then-close-duplicate path only for a concurrent race.
        - The client's `sessions.close` must catch `method_not_found` from an old server, as `steer` and `abort` already do (`session-proxy.ts:199`, `:202`).
      - **Task 6.**
        - Task 6 assumed every transport rejects an oversized frame with `frame_too_large`. Only stdio does: WebSocket likely closes the connection and SSE has no check. Task 6 changes to measure the serialized frame in the server (in `forward`, or in the dispatcher's notify) against the negotiated bound *before* handing it to any transport.
        - The swallowed oversized `run.settled` (`:364-365`) is the case its last criterion covers.
      - **Task 7:** confirmed as written. The default goes into `state.ownershipFor` at `remote/src/serve.ts:152`, and into `authorizeCall` at `a2a/src/serve.ts:719`.
      - **Task 8:** not affected by this review.
      - **Task 9.**
        - Task 9 assumed that a rejected `onNotification` fails the peer "as an invalid frame does". Invalid frames are pushed as frames. A rejection ends the read loop, rejects pending requests, and fails the run through `peer.closed`. The criterion is reworded.
        - Task 9 did not cover the stdin-drain cycle in (d). Task 9 adds: while the frame consumer has a stdin write waiting on drain, `onNotification` does not wait for room. It buffers under the same 8 MiB byte bound used during `open`. Task 9 also adds a test for this case.
    - **Security (b):** no consumer releases a secret or credential binding on `session.closed`. The change only delays per-id cleanup until the last handle closes, so a host that never closes a handle (devtools today) would hold worktrees, background processes and language servers until `dispose()`. Task 3 closing devtools handles is therefore required together with Task 2, not optional.
    - **Out of scope, handed on:** the A2A races in (c) go to plan 262 (host kit, which moves A2A). Channels and evals handle leaks go to plan 263 and Further Actions. The remote client's `settled` not matching `runId` (`session-proxy.ts:111-113`) goes to Further Actions.

- [x] Task 2: `session.closed` fires when the last handle of a session id closes, `session.opened` when the first opens (kernel, enabling HP-01) — re-cut by Task 1
  - Acceptance Criteria:
    - Functional:
      - `closeSession` (`session.ts:974-989`) emits `session.closed` (through `observeOnly`, `:1267-1271`: observe hooks and `agent.subscribe()`; the handle's own subscribers never saw it) only when no other handle of the same session id is still registered. Otherwise it does the rest of today's close (children, background settle, subscribers, registry removal) and emits nothing.
      - Order in the `finally` (Task 1, re-cut): remove the handle from `openSessions` and decrement its id's count first, then emit if the count is 0. Two handles of one id closing concurrently therefore emit exactly once (today's order, emit at `:982` before delete at `:985`, would let each see the other and neither emit).
      - `session.opened` fires only for the first handle of an id that is open: a per-id flag set when the event is emitted and cleared when `session.closed` is emitted. A second handle opened while one is open hydrates its package state as today and emits nothing. Task 1 (b): hooks-json runs the user's external `SessionStart` commands and queues their context per `session.opened` (`packages/extensions/hooks-json/src/compile.ts:475-484`, "once per session" at `:6`), and the wiki curator re-schedules (`consolidate/curator.ts:85-88`). After every handle of an id has closed, the next open emits `session.opened` again (`restored: true`).
      - The count covers all three registration sites: `openSession` (`create-agent.ts:201-214`, including the failed-open removal), `fork` (`session.ts:1150-1155`), and child opens (through `openAgentSession`).
      - `agent.dispose()` still closes every handle; the last one of each id emits `session.closed`.
      - The scheduler case in Task 1 (a) is covered: two concurrent `trigger()` calls on one target share a parent session id, and the first to finish no longer ends the other's per-session state.
    - Performance: The check is a lookup in a per-agent count by session id, kept with `openSessions`; no scan.
    - Code Quality: `openSessions` lives in the `createAgent` closure (`create-agent.ts:185`) and `AgentRuntime` only exposes it (`runtime-registry.ts:26`). Replace the bare `Set` with a small open-session registry (`add`, `delete`, `countOf(id)`, opened flag per id) owned by the closure and exposed through the same `AgentRuntime` field. No public API change.
    - Security: Per-session cleanup still runs exactly once per id, when nothing in the process can use the session any more.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/create-agent.ts:185-288`, `:391-405`; `src/agent-session/session.ts:457-501`, `:965-989`, `:1140-1157`, `:1267-1271`; `src/agent-session/runtime-registry.ts`
      - `docs/events.md` (`session.closed` row), `docs/agent.md` (sessions)
      - Task 1 (a), (b)
    - Options Considered:
      - Fire `session.closed` per handle and add a `lastHandle` flag — rejected: every consumer would need to read it, and those that do not would keep the defect.
      - Keep `session.opened` per handle — rejected by Task 1 (b): hooks-json `SessionStart` (external commands) and the wiki curator are not idempotent per id, and a devtools poll or a second AG-UI request would re-run them.
    - Chosen Approach:
      - Last-handle rule in the kernel close path.
    - API Notes and Examples:
      ```ts
      const a = await agent.session({ id: "t1" }); // session.opened { sessionId: "t1" }
      const b = await agent.session({ id: "t1" }); // nothing emitted
      await b.close(); // no session.closed; a keeps its background processes
      await a.close(); // session.closed { sessionId: "t1" }
      ```
    - Files to Create/Edit:
      - `src/agent-session/session.ts`, `src/agent-session/create-agent.ts`, `src/agent-session/runtime-registry.ts`
      - `src/__tests__/session-close-last-handle.test.ts`: new
      - `packages/tools/coding/src/__tests__/shell-background-plugin.test.ts`, `packages/extensions/hooks-json/src/__tests__/package.test.ts`: the two package tests (the kernel suite does not import packages)
      - `packages/hosts/devtools/src/__tests__/serve.test.ts`: one assertion relied on per-handle `session.opened`
      - `docs/events.md`, `docs/agent.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-01 (enabling change); probe `hosts-protocol/agui_a2a_dev.ts` (devtools section)
  - Test Cases to Write:
    - `closing_one_of_two_handles_does_not_emit_session_closed`: fails with today's close.
    - `last_handle_close_emits_session_closed_once`.
    - `coding_background_process_survives_a_second_handle_close`: with `@arnilo/prism-tools/coding`, a background `shell` started on handle A is still readable after handle B of the same id closes.
    - `dispose_emits_one_session_closed_per_id`.
    - `concurrent_close_of_two_handles_emits_session_closed_once`.
    - `second_handle_does_not_emit_session_opened`; `reopen_after_last_close_emits_session_opened`.
    - `hooks_json_session_start_runs_once_for_two_handles` (with `@arnilo/prism-extensions/hooks-json`).
    - `fork_and_child_handles_are_counted`.
    - Hook catalog coverage and loop conformance stay green from the default loop and a custom loop.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — when `session.closed` and `session.opened` fire
    - Docs pages to create/edit:
      - `docs/events.md`: the `session.opened` and `session.closed` rows
      - `docs/agent.md`: one paragraph on several handles of one id
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - `runtime-registry.ts`: new internal `OpenSessionRegistry<S extends { id; close() }>` (`add`, `delete` → handles of the id still open, `countOf`, `claimOpened`, `size`, iteration). `AgentRuntime.openSessions` is now this type. It is not exported from the package root.
      - `create-agent.ts`: `openSessions` is an `OpenSessionRegistry<RuntimeAgentSession>`. The three add sites and the failed-open delete are unchanged in shape and are now counted.
      - `session.ts`: the three `session.opened` emits go through `emitOpened(restored)`, which emits only when `claimOpened(id)` is true. A handle the registry does not count emits as before and leaves the flag alone (no such handle exists today; this is a guard against a stuck flag). In `closeSession`'s `finally`, `registry.delete(this)` runs first, and `session.closed` is emitted only when it returns 0. The opened flag clears in `delete` when an id's count reaches 0, including on a failed open.
    - **Tests.**
      - New `src/__tests__/session-close-last-handle.test.ts` (7 tests): the first 6 failed before the change, and `reopen_after_last_close_emits_session_opened` passed before and after. The last-handle test runs the default loop and a custom loop.
      - `coding_background_process_survives_a_second_handle_close` is in `packages/tools/coding/src/__tests__/shell-background-plugin.test.ts`.
      - `hooks_json_session_start_runs_once_for_two_handles` is in `packages/extensions/hooks-json/src/__tests__/package.test.ts`.
      - Hook catalog freeze and loop conformance run in the kernel suite and are green.
      - The scheduler criterion has no scheduler-specific test. Concurrent `trigger()` calls are two handles of one id, and the kernel tests cover that.
    - **Changed test.** `devtools_streams_agent_and_session_events` (`packages/hosts/devtools/src/__tests__/serve.test.ts`) opened a second handle of the still-open `stream-1` to see `session.opened` on the agent feed. That no longer emits, so the test now opens a new id, `stream-2`.
    - **Checks.**
      - `bun run typecheck`: green.
      - `bun test ./src/`: 2445 pass, 0 fail.
      - hosts, extensions, `tools/coding` and `knowledge`: 3296 pass, 4 fail. The devtools failure is fixed above. The other three are load timeouts unrelated to sessions:
        - governance `field-policy` microbenchmark: its ratios pass, but it exceeds bun's 5 s default, also when run alone;
        - guardrail `detectors_scan_linear_time`: passes alone;
        - coding `leak-processes`: env-gated, skips alone.
      - `memory/system`: 857 pass. `tools/web`: 196 pass. The docs-pinning tests (`docs`, `agent-surface-freeze`, `hook-catalog-freeze`, host-builder `lookup` and `server`): 106 pass.
      - `host-builder-index --check`: fresh.
      - `release.mjs gate`: only the known reds (version `ranges`, tarball and kernel budgets → plan 252). There is no export change, so the baseline diff is empty.
      - Biome: the new test is formatted. The `organizeImports` findings in `create-agent.ts`, the hooks-json test and the devtools test are in import lines this task did not touch.
    - **Sweep:** none; no name was retired.
    - **For later tasks.**
      - Task 3 is now required, as Task 1's security note said. A host that never closes a handle keeps per-session package state (background processes, worktree binding, language servers, caches) until `dispose()`.
      - Task 4's "return the held handle" path no longer guards against a duplicate `session.opened`, because the kernel handles that. It still saves the branch read, so Task 4 stands as written.

- [x] Task 3: Request-scoped hosts close what they open
  - Acceptance Criteria:
    - Functional:
      - **devtools**: `/api/replay` and `/api/sessions/:id/entries` (`packages/hosts/devtools/src/serve.ts:135-151`) close their handle in `finally`; the `/api/events?session=` feed (`:178-229`) closes its handle when the stream is cancelled or the server closes.
      - **MCP server**: `sessionFor` (`serve.ts:225-231`) caches the in-flight open per key, so two concurrent calls on one key share one handle (Task 1 (c): get → await → set orphans one today). A stateless HTTP call (no MCP session id, key = the per-request `instanceId`, `packages/hosts/mcp-server/src/serve.ts:62`, `:256-258`) closes its handle when the tool or prompt call returns. That includes a run that suspended: the `input_required` retry reaches a fresh server instance, whose key never matches, so it already fails closed and a kept handle could never be reused (amended in execution; HP-07's resume over stateless HTTP is plan 262). stdio and in-process transports have no MCP session id either, but one factory call per connection, so their handle keeps the conversation and closes with the connection. A stateful session's handle (key = MCP session id) is closed when the MCP session ends: `createPrismMcpWebHandler` gains an optional `onSessionEnd(sessionId)` called where it drops a session from its table (`server.ts:54`, `:158-160`), and `serveMcp` closes and forgets that handle. `serveMcp`'s `close()` closes every handle in `sessions`.
      - **headless**: `createResumeAuthority().resume` (`packages/hosts/headless/src/authority.ts:33-41`) closes the handle it opened after the resume stream ends; `session(id)` documents that the caller owns and closes the returned handle, and every in-package caller does. `resumeWhenAnswered` (`resume.ts:80`) closes its reader handle in `finally` (Task 1 (c)). `continueInterrupted` (`recover.ts:113-121`) closes each handle in `finally`. The scheduler's firing already closes (`scheduler/firing.ts:57-59`); moving its open inside the `try` is left to Task 5, which needs it for the failure record (Task 1 (c)).
      - **ACP**: a `session/load` or `session/new` that replaces a handle in `sessions` closes the old one; `close()` (`packages/hosts/acp/src/serve.ts:120-129`) and the end of the connection (`connection.closed`, which nothing hooks today) abort and close every handle.
      - Scenarios (probes `hosts-protocol/agui_a2a_dev.ts` devtools section, `hosts-protocol/mcp.ts`): 10 devtools replay polls → `openSessions` stays at its starting size; 5 stateless MCP `tools/call` → `openSessions` back to 0 after each call.
    - Performance: Each request ends holding no handle; no added store reads.
    - Code Quality: Each host closes in the `finally` that owns the handle; no shared helper here (plan 262 builds the host kit).
    - Security: n/a beyond HP-01 — no new input is trusted.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/devtools/src/serve.ts:126-229`; `packages/hosts/mcp-server/src/serve.ts:45-100`, `:190-260`, `server.ts:40-60`, `:150-170`; `packages/hosts/headless/src/authority.ts:15-45`, `recover.ts:95-125`; `packages/hosts/acp/src/serve.ts:60-135`
      - Task 1 (c)
    - Options Considered:
      - Keep devtools handles in a registry — rejected: devtools only reads; with Task 2 a per-request close cannot disturb the live host.
    - Chosen Approach:
      - Close in the owning `finally`; end MCP stateful handles with the MCP session.
    - API Notes and Examples:
      ```ts
      const session = await context.agent.session({ id });
      try { return json(context, replayPage(await session.entries(), page)); } finally { await session.close(); }
      ```
    - Files to Create/Edit:
      - `packages/hosts/devtools/src/serve.ts`; `packages/hosts/mcp-server/src/serve.ts`, `server.ts`, `types.ts` (`onSessionEnd`); `packages/hosts/headless/src/authority.ts`, `resume.ts`, `recover.ts`; `packages/hosts/acp/src/serve.ts`
      - Tests: `packages/hosts/devtools/src/__tests__/session-lifetime.test.ts`, `packages/hosts/mcp-server/src/__tests__/session-lifetime.test.ts`, `packages/hosts/headless/src/__tests__/session-lifetime.test.ts`, `packages/hosts/acp/src/__tests__/session-lifetime.test.ts` (new)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: additive (`onSessionEnd`); `packages/hosts/host-builder/data/api.json`, `errors.json` regenerated
      - READMEs: devtools, mcp-server, headless (`ResumeAuthority.session` ownership), acp; `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-01; probes `hosts-protocol/agui_a2a_dev.ts`, `hosts-protocol/mcp.ts`
  - Test Cases to Write:
    - `devtools_replay_polls_leave_no_open_session` (probe first).
    - `devtools_replay_does_not_end_a_live_hosts_session_state` (with Task 2).
    - `mcp_stateless_calls_leave_no_open_session` (probe first).
    - `mcp_stateful_session_end_closes_its_handle`.
    - `headless_resume_closes_its_handle`, `headless_resume_when_answered_closes_its_reader`, `headless_recovery_closes_each_handle`.
    - `mcp_concurrent_calls_on_one_session_share_one_handle`.
    - `acp_reload_closes_the_replaced_handle`, `acp_connection_end_closes_sessions`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — handle lifetime in four host libraries, one new handler option
    - Docs pages to create/edit:
      - `packages/hosts/devtools/README.md`, `packages/hosts/mcp-server/README.md`, `packages/hosts/headless/README.md`, `packages/hosts/acp/README.md`: when the library closes a session
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - **devtools** (`devtools/src/serve.ts`):
        - `/api/replay` and `/api/sessions/:id/entries` close their handle in `finally`.
        - The `?session=` feed's closer closes the handle and returns that promise. `feeds` is now `Set<() => Promise<void>>`, and the server's `close()` awaits every feed's closer.
        - Found in execution: `cancel()` on one stream closed *every* open feed. It now closes only its own.
      - **MCP server**:
        - `sessions` maps a key to the open *promise*, so concurrent calls share one handle. A failed open is forgotten.
        - `releasingStateless` wraps both the tool and the prompt handler. On HTTP with no `ctx.sessionId`, it closes the call's handle in `finally`.
        - `release(key)` unbinds by `session.id`, closes the handle and drops `pending`. Before, stdio `close()` unbound by map key, which is the `instanceId`, not the session id.
        - `releaseAll()` runs on `close()` (HTTP and stdio) and on the stdio wire's `onclose`.
        - `createPrismMcpWebHandler` gains `onSessionEnd(sessionId)` (`types.ts`). It is awaited after a successful `DELETE` removes the session from the table, and errors are ignored. `serveMcp` wraps the host's callback and releases the handle after it.
      - **headless**:
        - `authority.resume` closes its own handle when the stream ends or is closed.
        - `resumeWhenAnswered` closes its reader handle in `finally`, *before* returning `{ status: "resumed", events }`. The resume runs on the authority's own handle. If no other handle of the id is open, packages see `session.closed` and then `session.opened` across the answer wait. That is the normal lifecycle across a suspension; keeping the reader open until the caller drains `events` would leak it when the caller never iterates.
        - `continueInterrupted` closes each handle in `finally`.
        - `ResumeAuthority.session` documents that the caller owns the handle. Its only in-package caller is `resumeWhenAnswered`.
      - **ACP**:
        - `remember` is async. When a `session/load` replaces an open handle of the same id, the old handle is aborted and closed after the new one is bound.
        - `releaseAll` runs once `connection.closed` settles, whichever side ended the connection. It unbinds, aborts and closes every handle.
        - `close()` closes the connection and awaits that release.
    - **Deviations from the task text** (amended above):
      - A stateless MCP call that suspends also closes its handle. Its retry can never reach the same key.
      - stdio and in-process MCP keep one handle per connection, so a stdio client keeps its conversation (`serve_mcp_prompt_tool_runs_session`).
      - The scheduler-firing move stays with Task 5. `firing.ts` is untouched.
    - **Tests.** Four new files, each `session-lifetime.test.ts`. A local `countHandles(agent)` wraps `agent.session` and each handle's `close`, because the kernel's registry is not public. Every test failed on the code before this change (checked by reverting the source files one host at a time).
      - devtools (3): `devtools_replay_polls_leave_no_open_session` (10 polls on each read route), `devtools_replay_does_not_end_a_live_hosts_session_state`, and `devtools_event_feed_closes_its_handle_on_disconnect_and_close` (added).
      - mcp-server (3): `mcp_stateless_calls_leave_no_open_session` (5 calls over the web handler, through the client's `fetch` option), `mcp_stateful_session_end_closes_its_handle` (`terminateSession()` sends `DELETE`, and the host's `onSessionEnd` still runs), and `mcp_concurrent_calls_on_one_session_share_one_handle` (it also checks that `close()` releases).
      - headless (3): `headless_resume_closes_its_handle`, `headless_resume_when_answered_closes_its_reader` (covers both `unavailable` and `resumed`), `headless_recovery_closes_each_handle`.
      - acp (2): `acp_reload_closes_the_replaced_handle`, `acp_connection_end_closes_sessions` (the client's input stream ends).
    - **Checks.**
      - `bun run typecheck`: green.
      - `packages/hosts`, whole suite: 1013 pass, 0 fail.
      - Biome on the touched files: clean. The other `organizeImports` findings (`authority.ts`, `mcp-server/src/index.ts`, other tests) are in import lines this task did not touch.
      - `host-builder-index`: `api.json` (`onSessionEnd`) and `errors.json` (line shifts) regenerated; `--check` reports fresh.
      - `scripts/host-builder-index.test.mjs`: the freshness test passes with `--timeout` (bun's 5 s default is too short for it). `hosts.unpackedBytes` over budget was red before this task, so it goes to plan 252.
      - `release.mjs gate --update-baseline`: only the known reds (version `ranges`; tarball and kernel budgets, plan 252).
    - **Baseline diff:** `arnilo__prism-hosts.txt` `./mcp-server CreatePrismMcpWebHandlerOptions`, with `readonly onSessionEnd?: (sessionId: string) => void | Promise<void>` added. Nothing removed.
    - **Sweep:** none; no name was retired.
    - **For later tasks.**
      - Task 4 can reuse the `countHandles` pattern for the AG-UI and remote probes.
      - In Task 5, moving the firing's open inside `try` must keep `session` defined in `catch` and `finally` (or guard it).
      - A stateless MCP suspension is still not resumable (HP-07, plan 262). Its handle no longer leaks, but its `pending` entry is dropped with it.

- [x] Task 4: Conversation hosts keep one bounded handle per session (AG-UI, remote)
  - Acceptance Criteria:
    - Functional:
      - **AG-UI**: `createAgUiHandler` keeps a registry keyed by `threadId` plus the authorization's ownership (canonical JSON). A run or resume request takes the handle from the registry (or opens one) and returns it when its stream ends; a request for a thread whose handle is running answers 409 `ERR_PRISM_AG_UI_BUSY`. A handle idle for `limits.idleSessionMs` (default 900,000) is closed; when `limits.maxOpenSessions` (default 256) is reached the least recently used idle handle is closed, and with none idle the request answers 429. `AgUiHandler` gains `close(): Promise<void>`, which closes every handle; a request after it answers 503 `ERR_PRISM_AG_UI_CLOSED` (amended in execution). A response nobody reads returns its handle when the request aborts or times out.
      - **remote**: `sessions.open` returns the principal's held handle without calling `agent.session` when the principal already holds that id (Task 1 (f): every open re-reads the branch). Two concurrent first opens still both open, and the one that loses closes its handle (`packages/hosts/remote/src/serve.ts:465-466` keeps `known` today and drops the fresh one without closing it). A new client method `sessions.close { sessionId }` closes and forgets the principal's handle (`session_not_found` for another principal's id). A handle idle for `limits.idleSessionMs` (default 900,000) and not running is closed; `limits.maxSessionsPerPrincipal` (default 32) closes the least recently used idle handle, else `sessions.open` fails with `overloaded` (a new `RemoteErrorCode`). The served agent's `close()` (`transports/network.ts:261-266` and the stdio form) closes every handle. A disconnect does not close handles (a client may reconnect), the idle timer does.
      - The remote client's `Session.close()` (`session-proxy.ts:214-216`) sends `sessions.close`.
      - Scenarios (probes `hosts-protocol/agui_a2a_dev.ts` AG-UI section, `hosts-protocol/remote1.ts` HP-01 section): 20 completed AG-UI requests on one thread → one open session, and none after `idleSessionMs`; 50 `sessions.open` of one id then disconnect → one open session, none after `idleSessionMs`.
    - Performance: Up to `maxOpenSessions` / `maxSessionsPerPrincipal` handles in memory per server; one timer per server, not per handle.
    - Code Quality: New limits go through each host's `limits` resolver and `bun scripts/limits-inventory.mjs --update` then `--emit-docs` (rows in `docs/limits.md`); no hard ceiling above the host value (plan 239 rule). `sessions.close` is added to `CLIENT_METHODS` (`protocol.ts:13-27`) without changing `REMOTE_PROTOCOL`, because a server that lacks it answers `method_not_found`, which the client ignores on close.
    - Security: A principal can close only its own handles; the registry key includes ownership, so two scopes never share a handle.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/ag-ui/src/handler.ts:102-140`, `:240-300`; `ag-ui/src/limits.ts`
      - `packages/hosts/remote/src/serve.ts:85-175`, `:426-480`; `protocol.ts:1-90`; `limits.ts:1-30`; `transports/network.ts:250-270`; `session-proxy.ts:200-220`
      - `packages/hosts/a2a/src/serve.ts:160-210` (the existing LRU of contexts this mirrors)
    - Options Considered:
      - Close the AG-UI handle at the end of every request — rejected: a thread's per-session package state (a background `shell` that a later request reads with `shell_output`) would end with every request.
      - One registry module shared by AG-UI, remote and A2A now — rejected for 0.15.0: it is the host kit of plan 262, which also moves A2A; doing it here would move A2A code this plan does not otherwise touch.
    - Chosen Approach:
      - A registry per conversation host, with an idle timeout, a cap, and an explicit close.
    - API Notes and Examples:
      ```ts
      const handler = createAgUiHandler(agent, { authorize, limits: { idleSessionMs: 600_000, maxOpenSessions: 128 } });
      await handler.close();
      // remote client
      await remoteSession.close(); // → sessions.close { sessionId }
      ```
    - Files to Create/Edit:
      - `packages/hosts/ag-ui/src/handler.ts`, `limits.ts`, `index.ts` (types)
      - `packages/hosts/remote/src/serve.ts`, `protocol.ts`, `limits.ts`, `session-proxy.ts`, `transports/network.ts`, the stdio / in-memory serve path (`serveAgent` in `serve.ts`)
      - Tests: `packages/hosts/ag-ui/src/__tests__/session-registry.test.ts`, `packages/hosts/remote/src/__tests__/session-lifetime.test.ts` (new)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: additive (`AgUiHandler.close`, limit fields)
      - `docs/limits.md` (generated), `packages/hosts/ag-ui/README.md`, `packages/hosts/remote/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
      - `packages/hosts/host-builder/data/api.json`: regenerate
    - References:
      - hosts-protocol HP-01; probes `hosts-protocol/agui_a2a_dev.ts`, `hosts-protocol/remote1.ts`; REPORT §3.5
  - Test Cases to Write:
    - `agui_requests_on_one_thread_share_one_handle` (probe first): fails while each request opens a handle.
    - `agui_idle_handle_is_closed`, `agui_lru_handle_is_closed_at_cap`, `agui_busy_thread_answers_409`, `agui_close_closes_every_handle`, `agui_abandoned_response_returns_its_handle` (added).
    - `remote_repeat_open_closes_the_duplicate_handle` (probe first): a repeat open reuses the held handle, and a concurrent duplicate is closed.
    - `remote_client_close_ignores_method_not_found`; `remote_client_close_releases_the_server_handle` (added).
    - `remote_sessions_close_closes_own_handle_only`.
    - `remote_idle_handle_is_closed_and_reopens_on_demand`; `remote_lru_idle_handle_is_closed_at_the_principal_cap` (added).
    - `remote_server_close_closes_every_handle`.
    - The remote conformance in `remote/src/testing.ts` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new limits, a new handler method, a new remote method
    - Docs pages to create/edit:
      - `packages/hosts/ag-ui/README.md`: the registry, its limits and memory cost, `close()`
      - `packages/hosts/remote/README.md`: `sessions.close`, idle timeout, per-principal cap
      - `docs/limits.md`: regenerated rows
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - **AG-UI** (`ag-ui/src/handler.ts`):
        - New `createThreadRegistry` in the handler closure. The key is `JSON.stringify([threadId, tenantId, accountId, userId])`, so two scopes never share a handle. Entries sit in a `Map` in least-recently-used order.
        - A run or resume request *leases* the handle (`acquire`, before the SSE response, so `404`/`409`/`429` are still JSON answers). The lease returns in `sse`'s `finish`: stream end, limit stop, stream error, `cancel`. A failed request returns it in the handler's `catch`. A concurrent first open of a thread sees the placeholder entry and gets `409`.
        - `runSource` and `resumeSource` take the leased `Session` instead of opening one. The resume path opens without `create` (as before) only when no handle is held.
        - One `setTimeout` per handler, armed for the oldest idle handle and `unref`ed. At `maxOpenSessions` the oldest idle handle is closed, else `429 ERR_PRISM_AG_UI_OVERLOADED`. Busy thread: `409 ERR_PRISM_AG_UI_BUSY`.
        - `AgUiHandler.close()` aborts leased handles and closes every handle. Requests after it answer `503 ERR_PRISM_AG_UI_CLOSED` (added in execution: without it, a request after `close()` would open a handle nobody closes). A lease returned after its entry was evicted or closed closes its own handle.
        - Found in execution: a `ReadableStream` pulls once as soon as the `Response` is built, so "the stream never started" cannot be detected. A response nobody reads (client gone without a `cancel`, or a timed-out request) would keep its lease forever. `sse` now listens to the request signal: on abort with no pull in progress it ends the stream (`finish` + `controller.close()`), and a pull in progress ends it when it settles. A reading client still gets the event being pulled; later events of the aborted run are dropped.
        - `limits.ts`: `idleSessionMs` (default 900,000) and `maxOpenSessions` (default 256) in `AgUiLimitOptions`, `ResolvedAgUiLimits` and `DEFAULT_AG_UI_LIMITS`. The constants are not exported one by one; `DEFAULT_AG_UI_LIMITS` carries them.
      - **remote**:
        - `ServerState` (internal, not exported from the package) gains `lastUsed` (held id → last use, LRU order) and `idle` (the one timer, and a closed flag). Helpers in `serve.ts`: `touch`, `forget`, `release` (aborts a running handle, then closes), `armIdleSweep` / `sweepIdle`, `makeRoom`, and exported `closeServerSessions`.
        - `sessions.open`: an id the principal already holds returns that handle with no `agent.session` call. A concurrent first open that loses closes its fresh handle. A foreign owner found after the open also closes the fresh handle (it leaked before). The per-principal cap is checked before and after the open; at the cap the principal's oldest idle handle is released, else `overloaded`, and the fresh handle is closed.
        - Every session lookup (`run`, `steer`, `messages`, …) and every run end (`forward`'s `finally`) touches the handle, so idle time counts from the last use or run end.
        - `sessions.close { sessionId }`: `session_not_found` for another principal's id; a running handle is aborted, then closed.
        - Served-agent `close()` closes every handle: `serveAgent`'s stdio / in-memory form in `serve.ts` (not `transport.ts`, as the task guessed), and `serveNetwork` after its connections close. A disconnect closes nothing.
        - New `RemoteErrorCode` `overloaded` (JSON-RPC `-32015`). `CLIENT_METHODS` and `RemoteMethods` gain `sessions.close`; `REMOTE_PROTOCOL` is unchanged.
        - Client: `Session.close()` (`session-proxy.ts`) sends `sessions.close` and ignores `method_not_found` (an older server), `session_not_found` (already idle-closed) and `disconnected`. Other errors reject.
        - `limits.ts`: `idleSessionMs` (900,000) and `maxSessionsPerPrincipal` (32) in `REMOTE_LIMITS`.
    - **Changed tests.**
      - `ag-ui isolation absent_and_foreign_are_indistinguishable`: the handler now holds the thread's handle, so deleting the session from the store no longer makes the next resume hit an absent session. The test uses `idleSessionMs: 20` and waits for the handle to close before deleting, which is how a session goes absent under a live handler.
      - `remote network.test.ts` and `fixture-agent.ts` wrapped sessions with `{ ...session }`, which drops prototype methods. `close` and `abort` are now forwarded.
    - **Tests.** Both new files failed on the source before the change (checked by reverting the source files of each host).
      - `ag-ui/src/__tests__/session-registry.test.ts` (6): `agui_requests_on_one_thread_share_one_handle` (20 requests → 1 handle), `agui_idle_handle_is_closed` (and reopens), `agui_lru_handle_is_closed_at_cap` (also the `429` path), `agui_busy_thread_answers_409`, `agui_abandoned_response_returns_its_handle` (added), `agui_close_closes_every_handle` (also `503`).
      - `remote/src/__tests__/session-lifetime.test.ts` (7): `remote_repeat_open_closes_the_duplicate_handle` (50 opens → 1; concurrent duplicate closed; disconnect keeps, idle closes), `remote_idle_handle_is_closed_and_reopens_on_demand`, `remote_sessions_close_closes_own_handle_only`, `remote_lru_idle_handle_is_closed_at_the_principal_cap` (added; also `overloaded`), `remote_server_close_closes_every_handle`, `remote_client_close_releases_the_server_handle` (added), `remote_client_close_ignores_method_not_found`.
      - The remote conformance (`conformance.test.ts` over `testing.ts`) passes.
    - **Checks.**
      - `bun run typecheck`: green.
      - `packages/hosts`, whole suite: 1026 pass, 0 fail.
      - Kernel docs-pinning tests (`docs`, `agent-surface-freeze`, `hook-catalog-freeze`, `package-api-freeze`): 78 pass.
      - Biome on the touched files: clean, except `organizeImports` in `remote/src/serve.ts`, whose import lines this task did not touch (red at HEAD too).
      - `limits-inventory.json`: two new ag-ui rows (`DEFAULT_IDLE_SESSION_MS`, `DEFAULT_MAX_OPEN_SESSIONS`, class policy) and the `REMOTE_LIMITS` default refreshed, by hand. `--update` would also seed the 48 unrelated findings other work left (memory note: back up and restore). The inventory reports nothing for ag-ui or remote.
      - `docs/limits.md`: patched by hand (two rows, the `REMOTE_LIMITS` row, the totals). `--emit-docs` would also revert unrelated hand edits in that page (media budget, `maxCommands` notes) that the inventory does not hold. `limits_page_is_fresh` and the other inventory tests were red before this task and stay red for those other rows.
      - `host-builder-index`: `api.json` and `errors.json` regenerated; `--check` fresh. The host-builder tarball budget stays red (plan 252).
      - `release.mjs gate --update-baseline`: only the known reds (version `ranges`; tarball and kernel budgets, plan 252).
    - **Baseline diff** (`arnilo__prism-hosts.txt`, all additive):
      - `./ag-ui AgUiErrorCode`: `+ "ERR_PRISM_AG_UI_BUSY" | "ERR_PRISM_AG_UI_OVERLOADED" | "ERR_PRISM_AG_UI_CLOSED"`.
      - `./ag-ui AgUiHandler`: `+ close(): Promise<void>`.
      - `./ag-ui AgUiLimitOptions` / `ResolvedAgUiLimits`: `+ idleSessionMs`, `+ maxOpenSessions`.
      - `./remote CLIENT_METHODS`: `+ "sessions.close"`. `./remote RemoteMethods`: `+ "sessions.close"`. `./remote REMOTE_LIMITS`: `+ idleSessionMs: 900000`, `+ maxSessionsPerPrincipal: 32`. `./remote RemoteErrorCode`: `+ "overloaded"`.
      - Nothing removed.
    - **Sweep:** none; no name was retired.
    - **For later tasks.**
      - Task 6 edits `forward` in `remote/src/serve.ts`. Its `finally` now calls `touch(state, target.id)` after clearing `active`/`resuming`; keep that, or a handle whose run ended is never armed for idle close.
      - Task 7: the remote registry is keyed by principal (`principalKeyOf`), so a derived ownership scope needs no registry change.
      - AG-UI: a session deleted from the store while its handle is held is not seen until the handle closes (README says so). A host that deletes sessions should call `handler.close()` or use a short `idleSessionMs`; plan 262's host kit could add a per-key release.
      - The remote client's `connect.ts` keeps a proxy's `SessionHandle` in its `handles` map after `Session.close()`; a later `session()` of that id overwrites it. Harmless, left as is.

- [x] Task 5: One failed firing does not halt the scheduler
  - Acceptance Criteria:
    - Functional:
      - `runFiring` opens its session inside the `try` (`scheduler/firing.ts:27-30`), so an open that throws is a `failed` firing.
      - `claim` (`scheduler/index.ts:136-185`) catches any error after the claim save and records `lastFiring.status: "failed"` on that schedule through `finish`; the loop keeps running.
      - A schedule whose target is no longer configured (`targetOf` throws, `:139`) is set `status: "failed"` with `lastFiring.status: "failed"` instead of throwing.
      - `store.rows()` (`scheduler/state.ts:107-120`) skips a row that does not decode, and reports it.
      - `trigger()` (`index.ts:340-372`) rejects its own promise on failure and no longer rethrows into `launch`, so a failed manual trigger does not stop the loop.
      - `SchedulerOptions` gains `onError?: (error: unknown, context: { readonly scheduleId?: string; readonly phase: "firing" | "decode" | "storage" }) => void`; it is called for each recorded failure (a throwing callback is ignored). `launch`'s catch sets the terminal `failure` only for storage or clock errors outside any firing, as today.
      - Scenario (probe `hosts-protocol/sched.ts`): three one-off schedules due at once; the first firing's session open throws once. Today zero runs happen, schedule `a` is stuck `completed` with `lastFiring: running`, `b` and `c` stay `active` and never fire, and the error first appears from `stop()`. After the fix `a`'s `lastFiring` is `failed` (its schedule `status` stays `completed`, as the claim wrote it; amended in execution), `b` and `c` run, `onError` is called once, and `stop()` resolves.
    - Performance: n/a.
    - Code Quality: The option list check (`index.ts:46-48`) adds `onError`.
    - Security: Error objects passed to `onError` are not persisted; the firing record keeps only the status (as `firing.ts:53-55` already does).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/headless/src/scheduler/index.ts:23-60`, `:120-200`, `:340-395`; `scheduler/firing.ts:20-60`; `scheduler/state.ts:95-125`
      - Backlog "Revisit scheduler claim-to-start crash loss if stronger durability is required" (`plans/backlog.md:1028`): unchanged by this task
    - Options Considered:
      - Retry the failed firing — rejected: the target may not be idempotent; a failed status is the honest record, and the next cron occurrence runs as scheduled.
    - Chosen Approach:
      - Record per schedule, keep looping, report through `onError`.
    - API Notes and Examples:
      ```ts
      createScheduler({ checkpoints, targets, ownership, onError: (error, { scheduleId, phase }) => log.warn({ scheduleId, phase }) });
      ```
    - Files to Create/Edit:
      - `packages/hosts/headless/src/scheduler/index.ts`, `firing.ts`, `state.ts`
      - `packages/hosts/headless/src/__tests__/scheduler-resilience.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: additive (`onError`)
      - `packages/hosts/headless/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-02; probe `hosts-protocol/sched.ts`
  - Test Cases to Write:
    - `failed_open_does_not_halt_other_schedules` (probe first): fails with today's `launch` catch.
    - `removed_target_marks_schedule_failed`.
    - `undecodable_row_is_skipped_and_reported`.
    - `failed_trigger_rejects_caller_only`.
    - `throwing_on_error_is_ignored`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new option; failure handling
    - Docs pages to create/edit:
      - `packages/hosts/headless/README.md`: `onError`, what a failed firing records
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - `scheduler/firing.ts`: `runFiring` opens its session inside the `try` (`session` is `let … | undefined`, closed with `session?.close()`), so a failed open returns a `failed` firing with no `sessionId`. New optional fifth parameter `failed(error)` receives the error behind a failed firing; it is reported, never persisted.
      - `scheduler/index.ts`:
        - `claim`: a `targetOf` or `validInput` throw (target removed, or stored input no longer fits it; the second added in execution, same cause) saves the row as `status: "failed"`, `nextRunAt: null`, `lastFiring: { firingId, status: "failed", dueAt }` with CAS (a conflict means another scheduler moved the row; it wakes and returns), then reports `phase: "firing"`. No lease is taken for it.
        - After the claim save, a throw from `runFiring` (now only `session.close()`) or `held.stop()` reports `phase: "firing"` and records `{ firingId, status: "failed", …metadata }` through `finish`.
        - New `record(id, write)`: a failed write of a failure record or of a firing's completion (`finish`) reports `phase: "storage"` instead of stopping the loop.
        - Storage and clock errors before the claim save (reading rows, `holdFiringLease`, the claim save) still set the terminal `failure` and surface from `stop()`, as the criterion said. `onError` is not called for them (they are not recorded failures; `stop()` reports them).
        - `trigger`: the launched task no longer rethrows after `reject`. A firing inside a trigger reports through `onError` with no `scheduleId`; a failed trigger parent open rejects the caller only (the caller has the error).
        - `SchedulerOptions.onError` and exported `SchedulerErrorContext`. The option list check admits `onError` and rejects a non-function (`invalid_schedule`). `report` swallows a throw and a rejected promise from the callback.
        - `change`: a `failed` schedule, like a completed one, can only be deleted (`invalid_schedule` for pause/resume). Re-adding the target does not revive it; delete and schedule again.
      - `scheduler/state.ts`: `ScheduleState.status` gains `"failed"` (decode accepts it). `scheduleStore` takes a `skipped(error, scheduleId)` callback; `rows()` skips a row that does not decode and reports it once per row key and version (a `Set` per store), so the loop's re-reads do not repeat the report. `load(id)` still throws `invalid_schedule_state`, so `pause`/`resume`/`delete` of a bad id reject.
      - `headless/src/index.ts` exports `SchedulerErrorContext`.
    - **Changed test.** `scheduler.test.ts invalid_state_unknown_workflow_and_trigger_input_fail_closed` pinned the old behaviour (a bad row fails `list()` and stops the loop). It now asserts `list()` returns `[]`, `pause("bad")` rejects `invalid_schedule_state`, and `stop()` resolves.
    - **Tests.** `headless/src/__tests__/scheduler-resilience.test.ts` (5): `failed_open_does_not_halt_other_schedules`, `removed_target_marks_schedule_failed`, `undecodable_row_is_skipped_and_reported`, `failed_trigger_rejects_caller_only` (also: a trigger whose child open fails resolves `failed` and reports `{ phase: "firing" }`), `throwing_on_error_is_ignored` (also: a non-function `onError` is refused). All 5 failed on the HEAD scheduler sources (with only `onError` admitted by the option check, so the failures are behavioural), and pass after.
    - **Probe.** `code-reviews/2026-12-05-non-memory/probes/hosts-protocol/sched.ts`: before, 0 runs and `stop()` threw; now `runs executed: 2`, `a` completed/failed, `b` and `c` completed/completed, `stop(): ok`.
    - **Checks.**
      - `bun run typecheck`: green.
      - `packages/hosts`, whole suite: 1031 pass, 3 skip, 0 fail. Kernel `docs`, `examples-boundary`, `packaging` tests: 133 pass. `bun examples/headless-host.ts`: exit 0.
      - Biome on the touched files: clean (organizeImports reds in `answers.test.ts`, `route.test.ts`, `authority.ts` are pre-existing, not touched).
      - `host-builder-index`: `api.json` and `errors.json` regenerated; `--check` fresh.
      - `release.mjs gate --update-baseline`: only the known reds (version `ranges`; tarball and kernel budgets, plan 252).
    - **Baseline diff** (`arnilo__prism-hosts.txt`, this task's lines, all additive; the file's other changed lines are Tasks 3–4, still uncommitted):
      - `./headless ScheduleState`: `status` `+ "failed"`.
      - `./headless SchedulerErrorContext`: new.
      - `./headless SchedulerOptions`: `+ onError?`.
      - Nothing removed.
    - **Sweep:** none; no name was retired.
    - **Docs.** `packages/hosts/headless/README.md`: `onError` option row, new "Failed firings" section, `list()` includes failed schedules, bad rows are skipped, a failed schedule cannot resume, storage failures outside a firing still surface from `stop()`. `packages/hosts/CHANGELOG.md` and `CHANGELOG.md`: `## [Unreleased]`, Fixed.
    - **For later tasks.** None of Tasks 6–9 touch the scheduler. A firing that fails after the claim and whose failure record also fails to write is left at `lastFiring: running` (reported as `storage`); that is the existing claim-to-start durability gap (`plans/backlog.md` "Revisit scheduler claim-to-start crash loss"), unchanged.

- [x] Task 6: Remote always delivers the run's outcome within the frame limit
  - Acceptance Criteria:
    - Functional:
      - The client sends its inbound `maxFrameBytes` in `initialize` (new optional param); the server bounds every outbound frame to the smaller of that and its own `limits.maxFrameBytes`.
      - The server measures each serialized outbound frame against the bound itself, before handing it to any transport (Task 1 (f): only stdio rejects with `frame_too_large`, at `transport.ts:124-126`; WebSocket likely closes the connection at `transports/network.ts:225-234`, and SSE enqueues unchecked at `:152`). In `forward` (`serve.ts:340-368`), an event whose frame would exceed the bound is replaced by a `run.event.omitted { sessionId, runId, type, bytes }` notification (added to `SERVER_NOTIFICATIONS`, `protocol.ts:30`), and forwarding continues. Only a `disconnected` failure sets `gone`; a `frame_too_large` rejection does not.
      - A client that advertises the new capability `"settled.compact"` (`KNOWN_CAPABILITIES`, `protocol.ts:6`) receives `run.settled` with `message` and no `text`/`content`/`messages`; the client fills `text` and `content` from `message` and `messages` from the `message.completed` events it received. Other clients keep the full result, unless it exceeds the bound, in which case they get the compact form.
      - If even the compact `run.settled` exceeds the bound, it is sent without `message` and with `truncated: true`, so the terminal frame is always delivered.
      - Scenario (probes `hosts-protocol/remote2.ts`, `hosts-protocol/remote3.ts`): over WebSocket with 1 MiB frames, a 300 KB reply delivers six events and then the connection closes with no `run.settled`; over stdio with `maxFrameBytes: 4096` and a 6 KB reply, only `run.started,turn.started` arrive, no `run.settled`, while the run finished on the server. After the fix both receive `run.settled`, with omission notices for the oversized events.
    - Performance: `run.settled` carries the final message once instead of four times. (Amended at execution: the bound check in the dispatcher's `send` serializes each outbound frame once to measure it, and the transport serializes it again to write it. `RemoteTransport.send` takes an object, and passing pre-serialized text would change that exported interface. The cost is recorded in Compromises Made.)
    - Code Quality: The frame bound is computed once per connection at `initialize`.
    - Security: The client's announced limit can only lower the server's bound, never raise it.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/remote/src/serve.ts:190-225`, `:325-370`; `transport.ts:115-135`; `transports/client.ts:25-45`; `dispatcher.ts:170-230`; `connect.ts:85-110`; `protocol.ts`
      - Task 1 (f)
    - Options Considered:
      - Split large frames into chunks — rejected: a new framing layer on two transports for a case a notice covers; the client can read the full message with `sessions.messages`.
      - Bump `REMOTE_PROTOCOL` to `/2` — rejected: the capability flag keeps old clients working.
    - Chosen Approach:
      - Bound every frame, replace an oversized event with a notice, always send a compact terminal frame.
      - (Amended at execution.) The bound lives in the dispatcher's `send`, so it covers every outbound frame, responses included: an oversized response answers `frame_too_large` for that request. The `FrameTooLargeError` it throws carries `bytes`; it is internal and not exported.
      - (Amended at execution.) `run.settled` falls back in four steps: full, compact, compact without `message` plus `truncated: true`, and finally only ids, `status`, `leafId` and `truncated: true`. The last step makes the "always delivered" criterion hold even when `error` or `pending` is large.
      - (Amended at execution.) WebSocket: the probe's 300 KB case closed because `transports/network.ts` closed the connection whenever `ws.send` returned `<= 0`. Bun returns `-1` for "enqueued under backpressure" (Bun docs, WebSockets › Backpressure), which is not a failure. Now `-1` makes the next frame wait for the new `websocket.drain` handler, and only `0` (dropped) closes the connection. The frame bound alone did not fix this case, because each 300 KB frame is under 1 MiB.
    - API Notes and Examples:
      ```json
      {"jsonrpc":"2.0","method":"run.event.omitted","params":{"sessionId":"s","runId":"r","type":"message.completed","bytes":301234}}
      {"jsonrpc":"2.0","method":"run.settled","params":{"sessionId":"s","runId":"r","result":{"status":"completed","message":{"role":"assistant","content":[…]}}}}
      ```
    - Files to Create/Edit:
      - `packages/hosts/remote/src/serve.ts`, `protocol.ts`, `dispatcher.ts`, `limits.ts` (`MIN_FRAME_BYTES`, internal), `connect.ts`, `session-proxy.ts`, `transports/network.ts` (amended: WebSocket drain; `transports/client.ts` needed no change)
      - `packages/hosts/remote/src/bun-module.d.ts`, `apps/prism-agent/src/bun-module.d.ts`: `websocket.drain` declared
      - `packages/hosts/host-builder/data/api.json`, `errors.json`: regenerated
      - `packages/hosts/remote/src/__tests__/frames.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: additive (capability and notification names)
      - `packages/hosts/remote/README.md` (protocol section), `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-03; probes `hosts-protocol/remote2.ts`, `hosts-protocol/remote3.ts`
  - Test Cases to Write:
    - `stdio_oversized_event_still_settles` (probe remote2 first): fails with today's `gone`.
    - `websocket_300kb_reply_settles` (probe remote3).
    - `compact_settled_carries_message_once`.
    - `old_client_gets_full_result_when_it_fits`.
    - `settled_without_message_when_final_message_exceeds_bound`.
    - `client_limit_lowers_server_bound`.
    - `sse_oversized_event_still_settles` (no transport check today).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — remote wire notifications and a capability
    - Docs pages to create/edit:
      - `packages/hosts/remote/README.md`: `run.event.omitted`, `settled.compact`, the frame bound
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - `dispatcher.ts`: `send` measures `Buffer.byteLength(JSON.stringify(frame))` against `outboundBytes` before any transport, and throws the internal `FrameTooLargeError` (`RemoteError` code `frame_too_large`, plus `bytes`).
      - `outboundBytes` starts at `limits.maxFrameBytes`. A server lowers it once, at `initialize`, to the client's `maxFrameBytes`. A value that is not a safe integer ≥ 1024 (`MIN_FRAME_BYTES`, now shared with `limits.ts`) is refused with `invalid_params`. The client dispatcher sends its own `limits.maxFrameBytes`.
      - `serve.ts`:
        - `notifyEvent` turns a `FrameTooLargeError` into `run.event.omitted { sessionId, runId, type, bytes }`. Only another failure marks the client gone.
        - `notifySettled` tries the forms in order (full unless `settled.compact`, then compact, then without `message`, then ids only). It stops at the first that is sent, or at the first non-size failure.
        - The server offers `settled.compact`.
      - `protocol.ts`: adds `settled.compact` to `KNOWN_CAPABILITIES`, `run.event.omitted` to `SERVER_NOTIFICATIONS`, `InitializeParams.maxFrameBytes`, the `run.event.omitted` entry in `RemoteNotifications`, and `run.settled`'s `truncated?: true`.
      - `connect.ts` offers `settled.compact`. `session-proxy.ts` records each `message.completed` of the active run, and `completeResult` fills `text`, `content` and `messages` when they are missing. A `truncated` result keeps `text: ""` and `content: []`.
      - `transports/network.ts`: the WebSocket drain fix (see Chosen Approach).
    - **Tests.**
      - `frames.test.ts` has 7 tests, all pass. Remote suite: 94 pass. Devtools, headless resume and remote together: 148 pass. `bun run typecheck` is green.
      - Before the fix, probes `remote2.ts` and `remote3.ts` reproduced both failures (stdio: `run.started,turn.started`, no `run.settled`; WebSocket 300 KB and 900 KB: closed after 6 events). After the fix both deliver `run.settled` with the connection open.
    - **Baseline diff** (`arnilo__prism-hosts.txt`, additive, no removals):
      - `./remote InitializeParams`: + `maxFrameBytes?: number`
      - `./remote KNOWN_CAPABILITIES`: + `"settled.compact"`
      - `./remote RemoteNotifications`: + `"run.event.omitted"`; `run.settled.result` is now `RunResult & { readonly truncated?: true }`
      - `./remote SERVER_NOTIFICATIONS`: + `"run.event.omitted"`
    - **Gate.** Compat is clean after the baseline update. Gate reds already present before this task (ranges bumps, tarball and kernel budgets) stay with plan 252.
    - **Host-builder index.** Regenerating it also picked up stale `errors.json` rows from Tasks 3–4 (ag-ui and mcp-server line moves, the `overloaded` code). `--check` is fresh. `host_builder_index_is_fresh` needs `--timeout=60000` under load. The host-builder tarball budget test is red, as before (plan 252).
    - **Sweep.** No names retired.
    - **Limits inventory.**
      - The new `MIN_FRAME_BYTES` is listed by hand as a `format` row in `scripts/limits-inventory.json`, with its row added to `docs/limits.md` and the counts updated. `--update` would also seed other tasks' unlisted constants, and `--emit-docs` reverts hand edits in `docs/limits.md`, so neither was used.
      - `limits-inventory.test.mjs` still fails, as it did before, on other plans' unlisted or pending rows (approval, guardrail-packs, hooks-json, keyring, memory-system). It no longer reports any remote row.
    - **Lint.** Biome is clean on the touched files. `remote/src/wire.ts` has an unsorted import that was already there; this task does not touch it.
    - **For later tasks.**
      - Task 7 edits `serveConnection` near `forward`. Keep `notifyEvent` and `notifySettled`, and the `touch` in `forward`'s `finally`.
      - The remote client's `settled` still does not match `runId` (Further Actions, unchanged).

- [x] Task 7: Remote and A2A scope sessions by principal when the host gives no scope
  - Acceptance Criteria:
    - Functional:
      - **remote**: when `authenticate` is set and `ownershipFor` is not, the server uses `(principal) => ({ userId: principalKeyOf(principal) })` (`serve.ts:88-90`), adding only fields the agent's own `ownership` leaves undefined. `sessions.open`, `sessions.list`, `run`, `sessions.resume`, `sessions.messages` and pending-decision resume all receive it, as they do a host `ownershipFor` today (`serve.ts:313`).
      - **a2a**: when `authorize` returns a principal with no `ownership` and no `ownershipFor` is set, `serveA2A` uses the same derived scope for `contextFor` (`a2a/src/serve.ts:168-198`) and task lookup (`:245-261`).
      - A host that wants every principal to share sessions passes `ownershipFor: () => ({})`; the README says that this turns isolation off.
      - Scenarios: (probe `hosts-protocol/remote1.ts` S1) `authenticate` returns principals, no `ownershipFor`, a session in the store not open in this process; today principal `bob` lists it, opens it and reads the other user's text through `sessions.messages`; after the fix `sessions.list` omits it and `sessions.open` answers `session_not_found`. (probe `hosts-protocol/agui_a2a_dev.ts` A2A section) `maxContexts: 2`, `authorize` returns principals only; today, after Bob opens two contexts and Alice's is evicted, Bob reads Alice's messages by `contextId` with `historyLength`, and can answer her pending decisions by task id after a restart; after the fix both answer `-32001`.
      - `docs/host-security.md:138` ("Independently of `ownershipFor` … fails closed") is corrected to say what holds: isolation of open sessions in process memory, and isolation of stored sessions through the ownership scope, which is derived from the principal when the host gives none.
    - Performance: n/a — the kernel already checks the scope on open and list.
    - Code Quality: The derivation is one function per host library (two copies; plan 262's host kit merges the principal-key helpers).
    - Security: Isolation now survives eviction, restart and a second replica. Changelog note: sessions created before this change under an authenticated principal and no scope are unscoped in the store and are no longer visible to that principal; the host can set `ownershipFor: () => ({})` to keep sharing them, or migrate.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/remote/src/serve.ts:60-110`, `:140-180`, `:300-330`, `:426-480`; `packages/hosts/remote/README.md:170`
      - `packages/hosts/a2a/src/serve.ts:50-110`, `:160-261`; `packages/hosts/a2a/README.md:99-100`, `:128`
      - `docs/host-security.md:136-140`; Task 1 (e)
    - Options Considered:
      - Fail at construction when `authenticate` is set without `ownershipFor` — rejected for `remote` as the only rule: it does not apply to A2A, where `authorize` is always set, and a derived scope keeps a correctly isolated default with no configuration.
      - Refuse `sessions.list` and open-by-id without a scope — rejected: it breaks every single-user deployment that authenticates.
      - Persist the owning principal in session metadata and check it in the host — rejected: the kernel's ownership scope already stamps and checks every entry; a second mechanism could disagree with it.
    - Chosen Approach:
      - Derive a `userId` scope from the principal when the host gives none.
    - API Notes and Examples:
      ```ts
      serveAgent(agent, { transport, authenticate });                         // sessions scoped by principal
      serveAgent(agent, { transport, authenticate, ownershipFor: () => ({}) }); // explicit: shared sessions
      ```
    - Files to Create/Edit:
      - `packages/hosts/remote/src/serve.ts`; `packages/hosts/a2a/src/serve.ts`
      - Tests: `packages/hosts/remote/src/__tests__/principal-isolation.test.ts`, `packages/hosts/a2a/src/__tests__/principal-isolation.test.ts` (new)
      - `packages/hosts/remote/README.md`, `packages/hosts/a2a/README.md`, `docs/host-security.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-S1, hosts-protocol HP-S2; probes `hosts-protocol/remote1.ts`, `hosts-protocol/agui_a2a_dev.ts`
  - Test Cases to Write:
    - `remote_stored_session_is_invisible_to_another_principal` (probe remote1 S1 first): fails without the derived scope.
    - `remote_explicit_shared_ownership_keeps_sharing`.
    - `remote_agent_level_user_id_is_not_overridden`.
    - `a2a_evicted_context_is_not_adoptable` (probe first).
    - `a2a_pending_decision_after_restart_is_not_answerable_by_another_principal`.
    - (Added at execution) `a2a_explicit_shared_ownership_keeps_sharing`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a default scope; a corrected security claim
    - Docs pages to create/edit:
      - `packages/hosts/remote/README.md`, `packages/hosts/a2a/README.md`: the default and the opt-out
      - `docs/host-security.md`: the corrected paragraph
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - `remote/src/serve.ts`: new internal `principalOwnership(agent, principal)` returns `{ userId: principalKeyOf(principal) }`, or `{}` when `agent.config.ownership.userId` is set. `createServerState` stores `ownershipFor: full.ownershipFor ?? principalOwnership`, so `ServerState.ownershipFor` is now always set (internal type, not exported). `serveConnection` applies it only when the connection has a principal, and a principal exists only when `authenticate` is set, so stdio, memory and loopback connections stay unscoped as before. Every consumer already read the one `ownership` value (open, list, run, continue, resume, pending-decision resume), so nothing else changed.
      - `a2a/src/serve.ts`: `authorizeCall` uses `result.ownership ?? options.ownershipFor?.(principal) ?? principalOwnership(agent, principalKey)`. A new internal `principalKeyOf` replaces the inline key; its format matches remote's.
      - The derived scope sets only `userId`, so "adding only fields the agent's own `ownership` leaves undefined" reduces to dropping `userId` when the agent sets one. Then the derived scope is `{}`, and principals of such an agent share stored sessions under the agent's `userId`. In-process isolation still holds for them.
      - Doc comments on `ServeAgentOptions.ownershipFor`, `A2AAuthorization.ownership` and `ServeA2AOptions.ownershipFor` state the default and the `() => ({})` opt-out.
    - **Tests.**
      - New `remote/src/__tests__/principal-isolation.test.ts` has 3 tests. "Restart" is a fresh `createServerState` on the same agent and store. Without the fix, `remote_stored_session_is_invisible_to_another_principal` fails (Bob lists the session). The other two pass either way, as intended.
      - New `a2a/src/__tests__/principal-isolation.test.ts` has 3 tests, the third added at execution. Without the fix, `a2a_evicted_context_is_not_adoptable` and `a2a_pending_decision_after_restart_is_not_answerable_by_another_principal` fail.
      - Remote: 97 pass. A2A: 32 pass. `bun run --filter @arnilo/prism-hosts test`: 1043 pass. `bun run typecheck` is green.
      - Prerequisite fix: `remote/src/__tests__/frames.test.ts:81` (Task 6) passed `sessionId: string | undefined` into a `JsonValue`, which broke `bun run typecheck`. It now passes `sessionId ?? ""`.
    - **Baseline.** No export moved, and `release.mjs gate` reports compat clean. The gate's kernel budget reds were already present and stay with plan 252.
    - **Host-builder index.** Regenerated, and `--check` is fresh. The diff also carries other working-tree rows (mcp-server, ag-ui).
    - **Sweep.** No names retired.
    - **Lint.** Biome is clean on the new tests and the remote edits. `a2a/src/serve.ts` has an unsorted `@arnilo/prism` import that was already there; this task does not touch it.
    - **Docs.** `remote/README.md` (options row, isolation bullets), `a2a/README.md` (options row, ownership bullet), and `docs/host-security.md` (the corrected paragraph, which also names the A2A default). Both changelogs have a Security (behavior-changing) entry with the upgrade note.
    - **For later tasks.** Plan 262's host kit should merge the two `principalKeyOf` and `principalOwnership` copies.

- [x] Task 8: `serveMcp({ http })` is closed by default
  - Acceptance Criteria:
    - Functional:
      - `serveMcp` with `http` and no `authorize` throws `McpBridgeError` with code `ERR_PRISM_MCP_AUTHORIZE_REQUIRED` at construction (`serve.ts:45-47`). stdio and a host `transport` keep `authorize` optional (the host owns the pipe).
      - With `http` and no `allowedHosts`, the Host header must name a loopback host (`localhost`, `127.0.0.1`, `[::1]`, any port); `createPrismMcpWebHandler` itself keeps its current options (`server.ts:181-192`), and `serveMcp` passes the default. An explicit `allowedHosts` replaces the default. (`allowedHosts: []` turning the check off is HP-S5, plan 262.)
      - `ServeMcpOptions` gains `prompts?: readonly string[]`: only the listed agent commands are registered as MCP prompts (`serve.ts:72-84`); the default is none. A listed name that is not an agent command fails construction with `ERR_PRISM_MCP_UNKNOWN_PROMPT`.
      - Scenario (probe `hosts-protocol/mcp.ts`): `serveMcp(agent, { http: {} })`, then `tools/call` with `Host: evil-rebind.example`, `Origin: http://evil.example` and no credentials. Today it runs the agent and returns its text. After the fix construction throws; with `authorize` given and no `allowedHosts`, the same request answers 403 "Invalid Host header".
    - Performance: n/a.
    - Code Quality: The error codes join the package's existing `McpBridgeError` codes; the retired-names sweep is unaffected (nothing is removed).
    - Security: Matches `docs/host-security.md:170`, `:174` ("requires per-operation `authorize`"); DNS rebinding against a local server is refused by default; commands are not exposed unless named.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/mcp-server/src/serve.ts:40-100`, `:212-228`; `server.ts:40-60`, `:175-195`; `types.ts:1-90`
      - `docs/host-security.md:170`, `:174`; `packages/hosts/mcp-server/README.md`
    - Options Considered:
      - Deny every request when `authorize` is absent instead of throwing — rejected: a server that starts and refuses everything hides the misconfiguration until a client fails.
      - Keep all commands as prompts behind `authorize` — rejected: a command is host functionality the MCP client should not see unless the host chose it.
    - Chosen Approach:
      - Fail at construction, loopback Host default, prompts by allow-list.
    - API Notes and Examples:
      ```ts
      serveMcp(agent, { http: {}, authorize: ({ authInfo }) => verify(authInfo), prompts: ["summarize"] });
      ```
    - Files to Create/Edit:
      - `packages/hosts/mcp-server/src/serve.ts`, `types.ts`, `errors.ts` (tentative: wherever the codes live)
      - `packages/hosts/mcp-server/src/__tests__/serve-defaults.test.ts`: new; existing tests that call `serveMcp({ http })` without `authorize` add one
      - `examples/*.ts` and `apps/prism-agent` callers of `serveMcp({ http })`: add `authorize` (found by `graft grep "serveMcp("`)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: additive (`prompts`)
      - `packages/hosts/mcp-server/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol HP-S3; probe `hosts-protocol/mcp.ts`
  - Test Cases to Write:
    - `http_without_authorize_fails_construction` (probe first): fails today.
    - `foreign_host_header_is_refused_by_default`.
    - `explicit_allowed_hosts_replace_the_default`.
    - `commands_are_not_prompts_unless_listed`, `unknown_prompt_name_fails_construction`.
    - `stdio_without_authorize_still_starts`.
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with the updated examples.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — required option, a new default, a new option
    - Docs pages to create/edit:
      - `packages/hosts/mcp-server/README.md`: `authorize` required for HTTP, the Host default, `prompts`
      - `packages/hosts/CHANGELOG.md`, `CHANGELOG.md`: `## [Unreleased]`, Security (breaking for HTTP hosts without `authorize`)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed** (`packages/hosts/mcp-server/src/serve.ts`, `types.ts`):
      - `serveMcp` throws `McpBridgeError("ERR_PRISM_MCP_AUTHORIZE_REQUIRED: …")` when `http` is set without `authorize`, right after the one-transport check. `McpBridgeError` has no `code` field; the code is the message prefix, as `ERR_PRISM_MCP_FORBIDDEN` and `ERR_PRISM_MCP_SESSION_LIMIT` already are. No `errors.ts` was needed.
      - **Loopback Host default.** `createPrismMcpWebHandler`'s `allowedHosts` is an exact `host[:port]` match, so it cannot say "any port". `serveMcp` therefore checks in its own `handler` wrapper when `http.allowedHosts` is undefined, before the web handler is even built: the Host header, or the request URL's host when a web-standard `Request` carries none (`Host` is a forbidden header in `fetch`, so in-process requests have none), parsed with `new URL("http://" + host).hostname` against `localhost`, `127.0.0.1`, `[::1]`. Anything else, or unparsable, answers 403 `{ error: { message: "Invalid Host header" } }`, the shape `server.ts` `httpError` uses. An explicit `allowedHosts` turns the wrapper off and the web handler's exact check applies. `createPrismMcpWebHandler` is unchanged.
      - **`prompts`.** New `ServeMcpOptions.prompts?: readonly string[]`; `promptCommands` resolves the names against `agent.commands.list()` once at construction (unknown → `ERR_PRISM_MCP_UNKNOWN_PROMPT: <name> …`), and the factory registers only those. Default none.
    - **Tests.** New `serve-defaults.test.ts`, 6 tests. With the three changes reverted in place, 4 fail (`http_without_authorize_fails_construction`, `foreign_host_header_is_refused_by_default`, `commands_are_not_prompts_unless_listed`, `unknown_prompt_name_fails_construction`); `explicit_allowed_hosts_replace_the_default` and `stdio_without_authorize_still_starts` pass either way, as intended. Existing tests updated: `serve.test.ts` (`serve_mcp_lists_commands_as_prompts` passes `prompts`; the exactly-one-transport case adds `authorize`), `session-lifetime.test.ts` (both `{ http }` cases add `authorize`).
    - **Callers.** No example, `apps/prism-agent` or script calls `serveMcp({ http })`; `examples/mcp-server.ts` only shows it in a comment, now with `authorize`. `install-smoke.test.ts` uses a transport with `authorize` already.
    - **Checks.** mcp-server 65 pass; `bun run --filter @arnilo/prism-hosts test` 1049 pass, 2 skip; `docs.test.ts` + `install-smoke.test.ts` 84 pass (includes `examples_demos_run_to_completion_and_emit_no_secret`); `security:threat-suites` 52 pass; `bun run typecheck` green; biome clean on the touched files (`mcp-server/src/index.ts` export order is pre-existing and untouched).
    - **Baseline.** `release.mjs gate --update-baseline`: this task's row is additive, `./mcp-server ServeMcpOptions` gains `readonly prompts?: readonly string[]`. The rewrite also records rows from Tasks 3–7's uncommitted work (ag-ui, headless, `CreatePrismMcpWebHandlerOptions.onSessionEnd`, …); no removals. Gate reds (version ranges, tarball and kernel budgets) are pre-existing and stay with plan 252.
    - **Host-builder index** regenerated; `--check` fresh. **Limits inventory:** no mcp-server findings (the 48 findings are pre-existing). **Sweep:** 0 retired-name hits; nothing retired.
    - **Docs.** `mcp-server/README.md` (intro, a "closed by default" block under Transports with the example, Security bullet), `docs/host-security.md` (the MCP server/remote paragraph names the three defaults), both changelogs (Security, breaking for HTTP hosts without `authorize`, with the upgrade note), `ServeMcpOptions` doc comments.

- [x] Task 9: The JSON-RPC driver transport applies backpressure instead of failing on a notification burst
  - Acceptance Criteria:
    - Functional:
      - Kernel: `JsonRpcPeerOptions.onNotification` (`src/driver-kit/process/json-rpc.ts:14`) may return `Promise<void>`; `handle` awaits it (`:59-62`), so the read loop, and with it the vendor's stdout pipe, pauses until it resolves. A rejection ends the read loop as a throwing handler does today (`json-rpc.ts:119-124`: pending requests reject, `closed` rejects), and driver-process fails the run through `peer.closed` (`transports/json-rpc.ts:85-88`).
      - driver-process (`packages/hosts/driver-process/src/transports/json-rpc.ts:30-50`): once the run's frame iterator is consuming, `onNotification` resolves only when the queue is below a high-water mark of 256 frames (resuming at 128). While `open` awaits an opening request's reply (`:96-105`), notifications are buffered without waiting (the reply is behind them on the pipe), bounded by 8 MiB of frame bytes (new host setting `ProcessDriverConfig.maxBufferedFrameBytes`, minimum 1024; owner call 2026-12-08, because the strict limits-inventory gate needs a ceiling's host setting); past that the run fails with today's `vendor_request_failed: pending frame limit exceeded`. While the frame consumer has a stdin write waiting on drain (`turn.ts:50`, `:102`, `:109` → the stdin writer), `onNotification` does not wait for room either and buffers under the same 8 MiB bound (Task 1 (d): a vendor blocked writing stdout that stops reading stdin would otherwise deadlock both sides).
      - Scenarios (probes `kernel-plumbing/p4.ts`, `kernel-plumbing/p4b.ts`): one 27 KB stdout chunk carrying 400 small notifications, with 1 ms of consumer I/O per frame, fails today after one frame with `vendor_request_failed: pending frame limit exceeded`; with a microtask-only consumer, 5,000 notifications fail at frame 768. After the fix both consume every notification.
    - Performance: Memory per run is bounded by 256 frames while streaming and 8 MiB while opening; the vendor process blocks on a full pipe instead of the run failing.
    - Code Quality: The type change is additive; the existing `jsonl` and `json-rpc` transports keep their shapes.
    - Security: A vendor that floods stdout is slowed by the pipe, not allowed to grow memory without bound.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/process/json-rpc.ts:1-140`; `packages/hosts/driver-process/src/transports/json-rpc.ts:1-140`; `src/driver-kit/process/jsonl.ts` (`readJsonl`)
      - `docs/drivers.md` (process transports); Task 1 (d)
    - Options Considered:
      - Raise the 256-frame cap — rejected: any count cap fails a longer burst; the probe fails at 768 with a fast consumer.
      - Pause the readable at a high-water mark from the transport — rejected: the peer owns the reader; awaiting the handler is the same effect through the existing loop.
      - Backpressure during `open` too — rejected: the opening reply sits behind the notifications, so pausing would deadlock.
    - Chosen Approach:
      - An awaited notification handler, a high-water wait while consuming, a byte bound while opening.
    - API Notes and Examples:
      ```ts
      createJsonRpcPeer({ readable, writable, onNotification: async (method, params) => { await room(); push(frame(method, params)); } });
      ```
    - Files to Create/Edit:
      - `src/driver-kit/process/json-rpc.ts`
      - `packages/hosts/driver-process/src/transports/json-rpc.ts`
      - `packages/hosts/driver-process/src/adapter.ts`, `driver.ts`: `maxBufferedFrameBytes` config (added at execution)
      - `src/__tests__/driver-primitives.test.ts` (peer case); `packages/hosts/driver-process/src/__tests__/json-rpc-backpressure.test.ts`: new; `json-rpc.test.ts`: `json_rpc_open_frame_backlog_is_bounded` (257 frames during open) removed, replaced by the byte-bound tests
      - `scripts/limits-inventory.json`, `docs/limits.md`: the new ceiling row (hand edit)
      - `scripts/compat-baseline/arnilo__prism.txt`: the `JsonRpcPeerOptions` member type
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/drivers.md`, `packages/hosts/driver-process/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-1; probes `kernel-plumbing/p4.ts`, `kernel-plumbing/p4b.ts`; kernel-plumbing KP-2 (line limit, plan 256) is separate
  - Test Cases to Write:
    - `notification_burst_with_slow_consumer_completes` (probe p4 first): fails at frame 1 today.
    - `five_thousand_notifications_with_fast_consumer_complete` (probe p4b): fails at 768 today.
    - `notifications_before_open_reply_do_not_deadlock`.
    - `flood_past_open_byte_bound_fails_the_run`.
    - `paused_read_with_pending_stdin_write_does_not_deadlock`.
    - `peer_awaits_async_on_notification` (kernel).
    - Driver conformance (`src/testing/driver-conformance.ts`) passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a driver-kit option type; driver run behavior under bursts
    - Docs pages to create/edit:
      - `docs/drivers.md`: `onNotification` may be async and is awaited
      - `packages/hosts/driver-process/README.md`: the frame bounds
      - `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - **What changed.**
      - Kernel (`src/driver-kit/process/json-rpc.ts`): `onNotification` is typed `=> void | Promise<void>` and `handle` awaits it, so the read loop stops pulling `readJsonl` until it resolves. A rejection ends the loop like a throw (pending requests reject, `closed` rejects). Documented on the option and in `docs/drivers.md`.
      - driver-process transport (`transports/json-rpc.ts`): the queue holds `{ item, bytes }`. `onNotification` pushes, then returns a room promise only when the frame iterator is consuming, no `open` is in flight, no `send` write is in flight, and 256 frames wait; `take()` resolves it at ≤128. `open` and `send`'s notify writes (`writes()`) count themselves and release a paused reader on entry. `close`, `peer.closed`, `fail` and the iterator's `finally` (a consumer that breaks) release too. Every push is checked against `maxBufferedBytes` (`ctx.config.maxBufferedFrameBytes ?? 8 MiB`); the 256-frame count cap is gone. Notification bytes are the re-serialized envelope (`Buffer.byteLength(JSON.stringify)`); invalid items count their ≤256-char preview; request results count 0.
      - Not covered by the write guard: `send`'s *request* writes (`peer.request` is fire-and-forget, so the consumer does not wait on them) and the peer's own `respond` writes for server→client requests. Neither blocks the frame consumer, so the consumer keeps draining and a paused reader resumes at 128.
    - **Owner call (2026-12-08).** The strict limits-inventory gate refuses a ceiling without a host setting, so the 8 MiB bound became `ProcessDriverConfig.maxBufferedFrameBytes` (config schema `integer, minimum 1024, default 8388608`), inventoried as a ceiling, `processDriver(adapter)({ maxBufferedFrameBytes })`.
    - **Tests.** `json-rpc-backpressure.test.ts`, 9 tests: probes p4 and p4b as transport tests; `notifications_before_open_reply_do_not_deadlock`; `paused_read_with_pending_stdin_write_does_not_deadlock` (a vendor that reads stdin only after writing all stdout through a 1 KiB pipe); `vendor_blocks_on_full_pipe_while_consumer_is_slow` (the vendor stays < 400 lines ahead); `flood_past_open_byte_bound_fails_the_run` (9,000 × 1 KiB during open); `host_set_buffered_frame_bytes_lowers_the_open_bound`; `open_notifications_under_byte_bound_are_kept` (300 during open, over the old cap); `burst_after_prompt_with_real_process_completes` (2,000). Kernel: `peer_awaits_async_on_notification`, `peer_rejecting_on_notification_rejects_closed_and_pending`. Each guard was removed in place and checked: no open guard → the open test hangs; no write guard → the stdin test hangs; no pause → the pipe test fails (vendor 1,899 lines ahead). The first versions of the two deadlock tests passed without their guards (the consumer drained too fast, and the stdin signal fired early); they were rewritten until they failed.
    - **Trap.** The transport reads `ctx.config`; a hand-built test `ctx` needs `config: {}`. The git-ignored probes p4/p4b now need the same to run.
    - **Checks.** driver-process + host-builder 217 pass; `driver-primitives` 14 pass; `docs.test.ts` 69 pass; `security:threat-suites` 52 pass; `bun run typecheck` green; biome clean on the touched files.
    - **Baseline.** One row, patched by hand (`--update-baseline` would sweep other tasks' rows): `./driver-kit JsonRpcPeerOptions` `onNotification` return type `void` → `void | Promise<void>`, additive. The gate's other reds (version ranges, tarball and kernel budgets) are pre-existing and stay with plan 252.
    - **Limits.** New row `DEFAULT_MAX_BUFFERED_FRAME_BYTES` (ceiling) in `scripts/limits-inventory.json` and `docs/limits.md`; the inventory has 48 findings, none from driver-process (49 before, including this task's unlisted constant). Running `--emit-docs` clobbered other hand-edited rows; the page was rebuilt from HEAD plus this plan's rows (do not run `--emit-docs`).
    - **Host-builder index** regenerated; `--check` fresh. **Sweep:** nothing retired.
    - **Docs.** `docs/drivers.md` (async `onNotification`), `driver-process/README.md` (config table row, the frame bounds paragraph), both changelogs (Fixed).

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/session-close-last-handle.test.ts src/__tests__/driver-primitives.test.ts`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/limits-inventory.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run security:threat-suites`
- `bun run test`
- `bun scripts/release.mjs gate`

Results (run 2026-12-08 after Task 9, with the uncommitted work of plans 220.1 and 241–247 in the tree):

- Green: `build:core`; `typecheck`; `session-close-last-handle` + `driver-primitives` (21 pass); `@arnilo/prism-hosts` (1057 pass, 2 skip); `@arnilo/prism-agent`; `host-builder-index --check` (fresh); `docs.test.ts` (69 pass); `security:threat-suites` (52 pass).
- `@arnilo/prism-tools`: one failure, `hard_deny_decision_budget` (1,000 decisions took 110 ms, budget 50). It also fails alone on an idle machine, and `packages/tools/coding` has no uncommitted change, so it is red at HEAD and not from this plan.
- `limits-inventory.mjs`: 48 findings, none from this plan's packages (unlisted memory and guardrail constants, three `pending` memory rows, stale defaults).
- `bun run test`: 41 failures in 4 of 9 stages, none naming a file this plan changed: kernel, export-surface and tarball budgets (plan 252); non-null budget (memory, coding, providers, `src` from other plans); limits inventory; dead-export candidates and the `node:test` import (plan 220.1's memory-bench work); biome lint SARIF, live matrix, package-truth evidence, host-builder eval criteria and tarball budget; timing budgets (`contextBudget-10k-history` p95, guardrail linear scan, envelope max-page).
- `release.mjs gate`: no compat finding. Version ranges, tarball and kernel budgets stay with plan 252.

## Compromises Made

- Task 6: every outbound remote frame is serialized twice, once by the dispatcher to measure it and once by the transport to write it. Removing the second pass means changing `RemoteTransport.send` to accept pre-serialized text, which is an exported interface change. The bound check is the point of the task, so the extra pass stays. Priority P3.
- Task 9: the JSON-RPC transport re-serializes every notification envelope (`JSON.stringify`) to count its bytes against `maxBufferedFrameBytes`, because the peer hands over parsed values, not the line. Priority P3. Passing the line's byte length to `onNotification` would be another driver-kit option change.
- Task 9: the reader does not pause while a `send` notify write or an opening request is in flight, so during those windows memory is bounded only by `maxBufferedFrameBytes` (8 MiB), not by 256 frames. Pausing there can deadlock (Task 1 (d)). Priority P3.
- Tasks 4, 6, 8, 9: generated files (`docs/limits.md`, `scripts/limits-inventory.json`, the compat baselines) were patched by hand, because the generators also rewrite other plans' uncommitted rows. Priority P2. Owner: plan 252 regenerates them.

Recorded in plans/backlog.md.

## Further Actions

- Recorded by Task 1 (2026-12-08), for the backlog handoff at plan end:
  - Channels (`packages/hosts/channels/src/runtime-turn.ts:537`, `:304`) and evals (`packages/hosts/evals/src/experiment.ts:235`, `scenario-runner.ts:137`) open a session handle per turn, trial, or scenario and never close it. Plan 248 does not cover this. Hand it to plan 263 (channel adapter kit) and an evals backlog entry. Priority: high, because the leak grows with every turn.
  - A2A: concurrent first opens of one `contextId` orphan a handle (`a2a/src/serve.ts:174-194`), and an eviction can close a handle between `entries()` and `reserve` (`:579-582`, `:455`). Hand to plan 262 (host kit moves A2A). Priority: medium.
  - Remote client `settled` does not match `runId` (`remote/src/session-proxy.ts:111-113`). Priority: low.
- `hard_deny_decision_budget` (`packages/tools/coding/src/__tests__/hard-deny.test.ts:272`) fails at HEAD on this machine (110 ms for 1,000 decisions against 50 ms, idle). Either the hook regressed or the budget does not fit the machine. Priority: P2.
- After Phase 20 commits, re-run `bun run test` on a quiet tree and confirm the hosts and driver suites stay green beside the other plans' fixes. Priority: P2.

Recorded in plans/backlog.md.

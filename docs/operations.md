# Operations runbook: high availability, failover, and fencing

## What it does

This page is the operator runbook for the high-availability story proven by plan 027 Task 6: two replicas can serve, inspect, cancel, resume, and reconcile durable ACP/workflow/saga/outbox/export operations after either replica dies. Correctness never depends on a dead process's in-memory registry — it comes from the durable `LeaseStore` (owner, token, fencing counter, expiry, renewal), the `CheckpointStore` (version CAS plus monotonic fencing token), and idempotent side-effect sinks such as the ERP outbox (`ON CONFLICT DO NOTHING` on a stable message id). The two-process proof is `scripts/phase27-ha-worker.mjs` orchestrated by `scripts/phase27-ha.test.mjs`, which records exact commands, process IDs, injected failures, timings, and durable final states in `docs/_evidence/phase27-ha-evidence.json`.

## When to use it

- Before running any multi-replica deployment of the server, workflow coordinator, saga runner, ACP host, or enterprise dispatcher — read the local-registry limitations and the lease/fence model.
- When an operator or on-call engineer sees a hung lease, an uncertain commit, or a split-brain suspicion: follow "Failover procedure" and "Uncertain commits" below before touching anything.
- When sizing leases: the failover ceiling is lease TTL plus the peer's acquisition poll interval; the drill asserts `failoverMs <= ttlMs + 5000`.

## Inputs / request

- A `LeaseStore` and `CheckpointStore` backed by the same durable store (PostgreSQL through `createPostgresPersistence`, or the corresponding production adapter). Lease keys carry an ownership scope (tenant/account/user) that is part of the trust boundary.
- Operations that need a leader: `acquireLease({ namespace, key, ownerId, ttlMs })` returns a lease with `token` and monotonic `fencingToken`, or `null` while another owner holds it.
- Durable progress: `saveCheckpoint({ namespace, key, version, expectedVersion, fencingToken, value })` — versions strictly increase, `expectedVersion` must match the current version, and a lower or absent fencing token can never replace a fenced record.
- Idempotent side effects: give every external effect a stable id (ERP outbox `messageId` is the designed carrier) so replay is safe.

## Outputs / response / events

- A lease record: `{ namespace, key, ownerId, token, fencingToken, acquiredAt, expiresAt, updatedAt }`. Expired rows retain their fencing counter; the next owner inherits `fencingToken + 1`. The in-memory store deletes expired rows once it holds 1,024 of them; an evicted key's next owner starts at fencing 1. Durable adapters keep the counter.
- A checkpoint record: `{ namespace, key, version, fencingToken?, value, createdAt, updatedAt }`. Cursor/value changes are CAS-committed; a peer can replay an unfinished step but can never skip ahead or move the cursor backward.
- Failover timing: the drill reports `failoverMs` (wall time between the owner's death and the peer's acquisition) and asserts it against the frozen ceiling.

## Request/response example

```ts
const lease = await stores.leases.tryAcquireLease({
  namespace: "erp.ops", key: "invoice-42", ownerId: "worker-b", ttlMs: 30_000,
});
if (!lease) return "another replica owns invoice-42";
await stores.checkpoints.saveCheckpoint({
  namespace: "erp.ops", key: "invoice-42",
  version: 3, expectedVersion: 2, fencingToken: lease.fencingToken,
  value: { cursor: 2, steps: ["reserve", "charge"] },
});
// Side effect with a stable id (idempotent replay):
await outbox.append(client, { tenantId, messageId: "pay-t/invoice-42/charge", topic: "erp.payment.requested", payload });
await stores.leases.releaseLease({ namespace: "erp.ops", key: "invoice-42", ownerId: "worker-b", token: lease.token });
```

## Implementation example

```sh
# Protected two-replica drill (requires PRISM_TEST_POSTGRES_URL; Docker image
# postgres:16-alpine is the local stand-in). Recorded evidence lands in
# docs/_evidence/phase27-ha-evidence.json.
`PRISM_TEST_POSTGRES_URL` set to the protected connection string (locally a disposable `postgres:16-alpine` container): `bun test scripts/phase27-ha.test.mjs`
```

The drill: worker A acquires, heartbeats, commits the charge effect into the
outbox, and is SIGKILLed inside the window between the effect commit and its
final cursor save. Worker B (separate process, own pool, no access to A's
registry) reads the durable state, waits out the lease expiry, acquires,
replays the uncertain commit idempotently (outbox count stays 1), finishes,
and releases. A stale-fence/stale-revision write and an old-token renewal are
rejected; two simultaneous acquisitions yield exactly one owner; a foreign
tenant's reads, writes, and lease takeover all fail closed.

## Extension and configuration notes

- Lease TTL is the availability knob: too short spams contention, too long
  delays failover. The frozen drill ceiling is `ttlMs + 5000` ms; renew at
  `ttlMs / 3` (this drill follows that pattern).
- Local in-memory registries (workflow active-run map, coordinator active
  map, A2A live-task registry, ACP session registry, coding-agent sessions,
  RPC active runs) are optional fast paths only. On restart, every component
  reloads authority, status, and cursors from durable stores; a killed
  replica's registry is never required to make progress.
- Running one session from several processes needs no lease: on the SQLite and
  Postgres stores every linear append is tip-checked (plan 230 Task 2), so when
  two replicas run the same session, the one whose tip is stale fails its run
  with `error.code: "session_conflict"` and writes nothing from that append on.
  Retry that run on the same session object: it moves to the store's current
  leaf and continues after the other writer. Hosts that persist a `leafId`
  (channels, remote) and re-open with it get the same conflict when another
  replica moved the session on. The JSONL store checks within one process only,
  so do not share a JSONL directory between replicas.
- SIEM/alerting: emit owner/fence/lease-age/state metadata only — never tenant
  payloads, tokens, or credentials. Metrics to watch: lease-acquire latency,
  fence counter jumps (a jump means a takeover happened), and outbox pending
  depth.

## Rolling restart

Hosts take a shared kit lifecycle (`createHostLifecycle({ drainTimeoutMs, ready })`). HTTP hosts mount its
`respond` before their own routing so load balancers and orchestrators can probe `GET /healthz` and
`GET /readyz`; ACP, the scheduler, channels and the CLI kit drain the same object without an HTTP route.

1. Start the replacement replica and wait for its `GET /readyz` to answer `200` (the host's `ready()` probe,
   when supplied, reports store connectivity; health/readiness do no store I/O themselves).
2. Send `SIGTERM` to the old replica. Its lifecycle starts draining: `/readyz` answers `503` with
   `detail: "draining"` so the load balancer removes it, `/healthz` stays `200` while the process is alive,
   and new runs/resumes are refused with `503` and `Retry-After: 5` (or the protocol's busy error).
3. In-flight runs finish within `drainTimeoutMs` (default 30,000 ms). Anything still running is aborted with
   error code `host_draining` and awaited for one more `drainTimeoutMs`; in-flight SSE/WebSocket streams stay
   open until their run settles or the drain aborts them. `close()` calls `drain()` before closing
   listeners/connections when the host has a lifecycle.
4. Set the supervisor's stop timeout above twice the drain bound (for example systemd `TimeoutStopSec` above
   `2 * drainTimeoutMs`, or 65 s for the default) so the process can complete the second wait before `SIGKILL`.
   For a zero-downtime deploy, keep the old replica serving existing connections during step 3 and let the
   replacement take new traffic.

## Retention sweep

Stored retention policies and session expiries delete nothing by themselves. Run the sweep from a host timer or a
job, on one store object that your host opened:

```ts
let running = false;
const timer = setInterval(async () => {
  if (running) return;
  running = true;
  try {
    const result = await persistence.lifecycle.sweep({ limit: 500, signal: shutdown.signal });
    log.info("retention sweep", { ...result });
  } catch (error) {
    log.error("retention sweep failed", { code: (error as { code?: string }).code });
  } finally {
    running = false;
  }
}, 3_600_000);
```

- Start with a small `limit`. When `deleted` equals `limit`, call it again sooner. Each deleted session is one
  transaction, and deletes get slower as `prism_session_entries` grows.
- Several replicas can sweep at the same time without harm, but each archive write is then done more than once. Take a
  lease first when you use archives.
- Alert on `failed > 0`. `failures` has the session id, the policy id and a code. `ERR_PRISM_LIFECYCLE_ARCHIVE_FAILED`,
  `ERR_PRISM_LIFECYCLE_ARCHIVE_DIGEST` and `ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN` mean that the session was kept because
  its archive was not written. The store does not pass on the archive's own error, so log it in the archive.
- Pass the shutdown signal, stop the timer and wait for the sweep before you close the store.
- The policies, the archive and the costs are in the
  [SQLite](../packages/extensions/store-sqlite/README.md#retention-policies) and
  [Postgres](../packages/extensions/store-postgres/README.md#retention-policies) store READMEs.

## Store timeouts and metrics

The Postgres store takes `statementTimeoutMs`, `lockTimeoutMs`, `queryTimeoutMs` and `readUrl` in its config. None has a
default: without them, the settings of the server and of the database role apply. The SQLite store has `busyTimeoutMs`
(5,000 ms). What each one does and does not stop is in the
[Postgres](../packages/extensions/store-postgres/README.md#timeouts) and
[SQLite](../packages/extensions/store-sqlite/README.md#busy-timeout) store READMEs.

- Order them: `lockTimeoutMs` < `statementTimeoutMs` < `queryTimeoutMs`. The store refuses a `queryTimeoutMs` that is not
  above `statementTimeoutMs`.
- Migrations, retention and the scans of data keys ignore these timeouts. A blocked migration waits until the lock is
  free, so watch the start of a new version.
- Behind PgBouncer in transaction mode, set the timeouts on the database role, not in the store.
- Use `readUrl` only when lists and searches may be a little old. Alert on the lag of the replica.

Both stores answer `persistence.metrics()`: counters since the store was opened. Read it from your own timer and send
the numbers to your metrics system:

```ts
const timer = setInterval(() => {
  const { pool, queries } = persistence.metrics();
  if (pool) gauge("prism.store.pool.waiting", pool.waiting);
  for (const [operation, { count, errors, totalMs, maxMs }] of Object.entries(queries)) {
    counter("prism.store.calls", count, { operation });
    counter("prism.store.errors", errors, { operation });
    counter("prism.store.ms", totalMs, { operation });
    gauge("prism.store.max_ms", maxMs, { operation });
  }
}, 15_000);
```

- The counters only grow and start at 0 with each process. `maxMs` is the slowest call since the start, not in the last
  interval. The average of an interval is the change of `totalMs` divided by the change of `count`.
- Alert on `pool.waiting` above 0 for several reads: the pool is too small, or a slow statement holds connections.
- Alert on the error rate of `append` and `policyDecisions.append`. A conflict of two writers counts as an error too, so
  a few on `append` are normal when several replicas run one session.
- `operation` is a method name, so the number of series is small and fixed.

## Security and performance notes

- Fencing is enforced at the store: a stale owner's write fails with
  `ERR_PRISM_CHECKPOINT_CONFLICT` (stale version, failed CAS, or stale
  fencing token), and a stale token's renewal returns `null`. There is
  intentionally no "force unlock" operation — deleting a lease row manually
  bypasses fencing and can cause split-brain writes; never do it.
- Tenant ownership is checked on every durable read/write: a foreign checkpoint read or delete is a miss (never an existence oracle), a foreign checkpoint write fails as `ERR_PRISM_CHECKPOINT_CONFLICT`, and lease acquisition still fails closed with an ownership-mismatch error.
- An uncertain commit (side effect landed, cursor not advanced) is resolved
  by replaying the effect with its stable id — never by guessing. Reload
  durable state before any retry; retries that skip the reload risk
  overwriting a peer's fenced progress.
- Failover is bounded but not instantaneous: the peer cannot acquire until
  the lease expires, so recovery time is at least the remaining TTL.
  Performance is linear in record size; the drill records contention/latency
  with bounded, jittered acquisition polls (no hot loops) and reports the
  measured numbers in the evidence JSON.

## Live probe (plans/064 Task 9)

The outbound webhook notifier has an operator-gated live probe against a receiver you own:

```bash
PRISM_TEST_WEBHOOK_URL=https://ops.example.com/hooks/prism \
PRISM_TEST_WEBHOOK_SECRET=<at-least-32-byte-shared-key> bun run --filter @arnilo/prism-extensions test
```

Probes: one signed delivery to your receiver (verify `x-prism-signature: sha256=<hex>` over the raw body) and a retry-after-5xx leg over a local loopback receiver (500 then 200, signature verified, retries recorded). Bounded to 1 real request + ≤ 2 loopback requests. Registered in `scripts/live-matrix.json` as `core/webhooks-live`.

## Related APIs

- `LeaseStore` / `CheckpointStore` — the durable contracts this runbook relies on.
- `createPostgresPersistence` — the PostgreSQL adapter used by the drill.
- An outbox keyed by a stable message id — the idempotent side-effect carrier the drill uses to make replay safe.
- [`@arnilo/prism-extensions/workflows`](../packages/extensions/workflows/README.md) — owns the `CheckpointStore` and `LeaseStore` service contracts; workflow runs use the same fencing/cursor semantics.
- `scripts/phase27-ha-worker.mjs` / `scripts/phase27-ha.test.mjs` — the reproducible drill; `docs/_evidence/phase27-ha-evidence.json` — the recorded run.
- [Signed, hash-chained audit export](../packages/extensions/governance/README.md) — the cursor/CAS pattern applied to audit exports.
// ponytail: dependency-free, runner-agnostic conformance suite for the SessionStore adapter
// contract. One entry point, `storeConformance`, covers the kernel memory store, the JSONL store,
// and every durable adapter. Each leg is named so a failure names what broke. Throws plain Error;
// no test runner.

import { randomUUID } from "node:crypto";
import { createSessionIndex } from "../agent/sessions.js";
import { createAgent } from "../agent-session/create-agent.js";
import {
  HARD_MAX_SESSION_SEARCH_LIMIT,
  HARD_MAX_SESSION_SEARCH_QUERY_BYTES,
  isSessionAppendConflict,
  isUnsupportedStoreCapability,
  resolveSessionSearchQuery,
  SESSION_LINKS_DATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  type SessionEntry,
  type SessionLinks,
  SessionNotFoundError,
  type SessionQueryLimits,
  type SessionSearchKind,
  type SessionStore,
  type SessionStoreCapability,
} from "../contracts.js";
import { askEveryTool } from "../hooks/ask.js";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "../models/events.js";
import { providerPackage } from "../provider-kit/package.js";
import { entriesInScope, sessionStoreCapabilities } from "../session-stores.js";
import { type PrincipalIsolationAdapter, principalIsolationConformance } from "./principal-isolation-conformance.js";

export type StoreConformanceFactory = () => SessionStore | Promise<SessionStore>;

/** Every leg `storeConformance` runs, in order. A failure message starts with `[<leg>]`. */
export const STORE_CONFORMANCE_STEPS = [
  "append-and-read",
  "append-signal",
  "branch-and-fork",
  "tip-check",
  "tail-read",
  "append-many",
  "package-state",
  "package-state-log",
  "external-state",
  "suspended-run",
  "run-checkpoint",
  "session-limits",
  "unknown-entry-kind",
  "search",
  "title",
  "query-limits",
  "list-and-delete",
  "list-suspended",
  "owner-scope",
  "principal-isolation",
  "session-links",
  "tool-results",
  "restart",
] as const;

export type StoreConformanceStep = (typeof STORE_CONFORMANCE_STEPS)[number];

export interface StoreConformanceOptions {
  /** Stable session id used for the conformance run; defaults to "conformance". */
  readonly sessionId?: string;
  /** Secondary session id for session-isolation probes; defaults to `${sessionId}-other`. */
  readonly otherSessionId?: string;
  /**
   * The optional `agent.sessions` capabilities the store claims (`listSessions`, `deleteSession`,
   * `searchSessions`, ...). Defaults to what the store implements. A claimed capability the store
   * does not implement fails; an unclaimed one must answer `agent.sessions` with
   * `UnsupportedStoreCapabilityError`. `toolResults` is behind no `agent.sessions` call, so its leg is skipped
   * for a store that does not claim it.
   */
  readonly capabilities?: readonly SessionStoreCapability[];
  /**
   * A factory for a second instance over the same backing data. When given, the `restart` leg re-reads
   * every earlier leg's writes through it. One reopen covers all groups, not one per assertion.
   */
  readonly reopen?: StoreConformanceFactory;
  /** When true, appends concurrent children of the same parent (fork allowed). */
  readonly exerciseConcurrentParentAppend?: boolean;
  /**
   * The `queryLimits` the factory built the store with (plan 239 Task 5). The `query-limits` leg proves the
   * store honors them: a list page of exactly `maxListLimit` is accepted, one more is refused.
   */
  readonly queryLimits?: SessionQueryLimits;
}

/** The lifecycle retention call the `owner-scope` leg uses when a durable store exposes `lifecycle`. */
type RetentionApply = (input: {
  readonly tenantId: string;
  readonly policy: { readonly id: string; readonly createdAt: string; readonly maxAgeDays: number };
}) => Promise<{ readonly deleted: readonly string[] }>;

/** Merge-capable adapters (SQLite, Postgres) keep the title in the session record, not only on entries. */
type MergeSessionMetadata = (sessionId: string, patch: Readonly<Record<string, unknown>>) => boolean | Promise<boolean>;

/**
 * Assert that a `SessionStore` implementation satisfies the full adapter contract: append/list order,
 * `get`, append-conflict rules (duplicate id, `expectedParentId`, `idempotencyKey`), branch and fork
 * isolation, `package_state`, `suspended_run` and unknown-kind entry round-trips, the append-only `package_state` record
 * log, `searchSessions`, the session title,
 * `agent.sessions` list/delete over the store's declared capabilities, and durable survival when a
 * `reopen` factory is given. Throws on the first violation; returns silently when the store conforms.
 */
export async function storeConformance(factory: StoreConformanceFactory, options: StoreConformanceOptions = {}): Promise<void> {
  const store = await factory();
  const sessionId = options.sessionId ?? "conformance";
  const otherSessionId = options.otherSessionId ?? `${sessionId}-other`;
  const claimed = new Set<SessionStoreCapability>(options.capabilities ?? sessionStoreCapabilities(store));
  for (const capability of claimed) {
    if (!implementsCapability(store, capability)) {
      throw new Error(`[capabilities] the store claims ${capability} but does not implement it`);
    }
  }
  if ((typeof store.putToolResult === "function") !== (typeof store.readToolResult === "function")) {
    throw new Error("[capabilities] a store must implement both putToolResult and readToolResult, or neither");
  }
  const sessions = createSessionIndex(store);
  const title = "conformance title";
  const token = "zzconformancesearchtoken";
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  const tenantA = `tenant-${suffix}-a`;
  const tenantB = `tenant-${suffix}-b`;
  const mine = `index-mine-${suffix}`;
  const newer = `index-new-${suffix}`;
  const doomed = `index-doomed-${suffix}`;
  const theirs = `index-theirs-${suffix}`;
  const foreign = `index-foreign-${suffix}`;
  const now = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  const entry = (id: string, parentId: string | undefined, at: number, extra: Partial<SessionEntry> = {}): SessionEntry => ({
    id,
    parentId,
    sessionId,
    timestamp: now(at),
    kind: "label",
    label: id,
    ...extra,
  });
  const stamp = (id: string, at: number, tenantId: string): SessionEntry => ({
    id: `${id}-e1`,
    sessionId: id,
    timestamp: now(at),
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: "index conformance" }] },
    metadata: { tenantId },
  });
  const tip = async () => (await store.list(sessionId)).at(-1)?.id;
  const chainOf = async (leafId: string) => {
    const chain = await store.readBranchPath!({ sessionId, leafId });
    return chain.items.map((item) => item.id);
  };

  await leg("append-and-read", async () => {
    const root = entry("root", undefined, 0);
    await store.append(root);
    const child = entry("child", root.id, 1);
    await store.append(child);
    assertIds(await store.list(sessionId), ["root", "child"], "append/list round-trip dropped entries");

    if (typeof store.get === "function") {
      const fetched = await store.get(root.id);
      if (fetched?.label !== root.id) throw new Error("get must return the appended entry by id");
    }
    const summary = await sessions.get(sessionId);
    if (summary?.sessionId !== sessionId || typeof summary.leafId !== "string") {
      throw new Error("agent.sessions.get must summarize the appended session");
    }
    if (summary.messageCount !== 0) throw new Error(`agent.sessions.get counted ${summary.messageCount} messages in a label-only session`);

    await reject(
      () => store.append(entry("root", undefined, 2)),
      /Duplicate session entry id: root/,
      "store must reject a duplicate entry id",
    );

    const before = (await store.list(sessionId)).length;
    await reject(
      () => store.append(entry("orphan", "missing", 3), { expectedParentId: "missing" }),
      (error) => isSessionAppendConflict(error) && error.conflict.expectedParentId === "missing",
      "store must throw SessionAppendConflictError when expectedParentId does not exist",
    );
    if ((await store.list(sessionId)).length !== before) {
      throw new Error("A rejected append (missing parent) wrote entries; append must be atomic");
    }

    await store.append(entry("idem-a", undefined, 4), { idempotencyKey: "k1" });
    await reject(
      () => store.append(entry("idem-dup", undefined, 5), { idempotencyKey: "k1" }),
      (error) => isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate === true,
      "store must deduplicate an exact retry sharing an idempotencyKey",
    );
    const linearA = entry("linear-a", undefined, 6);
    await store.append(linearA, { idempotencyKey: "run-1" });
    await store.append(entry("linear-b", linearA.id, 7), { idempotencyKey: "run-1", expectedParentId: linearA.id });
    if (!(await store.list(sessionId)).some((row) => row.id === "linear-b")) {
      throw new Error("Distinct linear appends sharing an idempotencyKey were collapsed; only same-position retries dedup");
    }

    if (typeof store.readBranchPath === "function") {
      assertChain(await chainOf("child"), ["root", "child"], "readBranchPath must return the ancestor chain root→leaf in order");
    }

    if (options.exerciseConcurrentParentAppend) {
      const forkRoot = entry("fork-root", undefined, 8);
      await store.append(forkRoot);
      const results = await Promise.allSettled([
        store.append(entry("fork-a", forkRoot.id, 9), { expectedParentId: forkRoot.id }),
        store.append(entry("fork-b", forkRoot.id, 9), { expectedParentId: forkRoot.id }),
      ]);
      if (results.every((result) => result.status === "rejected")) {
        throw new Error("Concurrent append to an existing parent rejected both writers; at least one fork child must succeed");
      }
      const written = await store.list(sessionId);
      if (!written.some((row) => row.id === "fork-a") && !written.some((row) => row.id === "fork-b")) {
        throw new Error("Concurrent parent append wrote no child entries");
      }
    }
  });

  await leg("append-signal", async () => {
    // Plan 272 Task 15. Its own session id, so the probe entries never touch the other legs' branches.
    const signalSession = `${sessionId}-signal`;
    const at = (id: string, parentId: string | undefined, n: number): SessionEntry => ({
      ...entry(id, parentId, n),
      sessionId: signalSession,
    });
    const reason = new Error("append aborted");
    await reject(
      () => store.append(at("signal-1", undefined, 7), { signal: AbortSignal.abort(reason), idempotencyKey: "signal-key" }),
      (error) => error === reason,
      "an append with an aborted signal must reject with the signal's reason",
    );
    assertIds(await store.list(signalSession), [], "an append with an aborted signal must write nothing");
    // Neither the id nor the idempotency key was used.
    const live = new AbortController();
    await store.append(at("signal-1", undefined, 7), { signal: live.signal, idempotencyKey: "signal-key" });
    live.abort(reason);
    assertIds(await store.list(signalSession), ["signal-1"], "an abort after the append must keep the entry");

    // An abort while the append is in flight: it may reject or finish, but a rejection means nothing was written.
    const racing = new AbortController();
    const pending = store.append(at("signal-2", "signal-1", 8), { signal: racing.signal, expectedParentId: "signal-1" });
    racing.abort(reason);
    const [outcome] = await Promise.allSettled([pending]);
    assertIds(
      await store.list(signalSession),
      outcome.status === "fulfilled" ? ["signal-1", "signal-2"] : ["signal-1"],
      "an append aborted in flight must reject only when it wrote nothing",
    );
  });

  await leg("branch-and-fork", async () => {
    const branchA = entry("branch-a", "root", 10);
    await store.append(branchA, { expectedParentId: "root" });
    const branchB = entry("branch-b", "root", 11);
    await store.append(branchB, { expectedParentId: "root" });
    if (typeof store.readBranchPath === "function") {
      assertChain(await chainOf("branch-a"), ["root", "branch-a"], "sibling branches must stay isolated");
      assertChain(await chainOf("branch-b"), ["root", "branch-b"], "sibling branches must stay isolated");
    }

    await store.append({ id: "isolation-entry", sessionId: otherSessionId, timestamp: now(12), kind: "label", label: "isolated" });
    if ((await store.list(sessionId)).some((row) => row.id === "isolation-entry")) {
      throw new Error("SessionStore leaked entries across session ids");
    }

    // Fork: copy a branch under a new session id (plan 149 `fork`); the source session must stay untouched.
    const sourceBefore = (await store.list(sessionId)).map((row) => row.id);
    const forkSessionId = `${sessionId}-fork`;
    const source = (await store.list(sessionId)).filter((row) => row.id === "root" || row.id === "branch-a");
    let parentId: string | undefined;
    const copies = source.map((row) => {
      const copy: SessionEntry = {
        ...row,
        id: `copy-${row.id}`,
        sessionId: forkSessionId,
        ...(parentId === undefined ? {} : { parentId }),
      };
      parentId = copy.id;
      return copy;
    });
    for (const copy of copies) await store.append(copy);
    assertIds(await store.list(sessionId), sourceBefore, "forking a branch into a new session id must leave the source untouched");
    assertIds(await store.list(forkSessionId), ["copy-root", "copy-branch-a"], "a forked session must carry the branch copy");
    if (typeof store.readBranchPath === "function") {
      assertChain(await chainOf("branch-a"), ["root", "branch-a"], "forking must leave the source branch path untouched");
    }
  });

  await leg("tip-check", async () => {
    // Plan 230 Task 2. Its own session id, so the linear marks never touch the other legs' branches.
    const tipSession = `${sessionId}-tip`;
    const at = (id: string, parentId: string | undefined, n: number): SessionEntry => ({
      ...entry(id, parentId, n),
      sessionId: tipSession,
    });
    await store.append(at("tip-root", undefined, 13));
    await store.append(at("tip-a", "tip-root", 14), { expectedParentId: "tip-root", tip: true });
    // Sibling appends without `tip` stay branches: accepted, and they never block a tip append.
    await store.append(at("tip-side", "tip-root", 15), { expectedParentId: "tip-root" });
    // A store that does not claim the guard accepts a stale-tip append as a branch, as before; nothing more to check.
    if (!claimed.has("tipCheck")) return;
    const before = (await store.list(tipSession)).length;
    await reject(
      () => store.append(at("tip-b", "tip-root", 16), { expectedParentId: "tip-root", tip: true }),
      (error) =>
        isSessionAppendConflict(error) &&
        error.conflict.expectedParentId === "tip-root" &&
        error.conflict.idempotencyDuplicate !== true &&
        typeof error.conflict.currentLeafId === "string",
      "a tip append at a parent that already has a linear child must throw SessionAppendConflictError with the current leaf",
    );
    if ((await store.list(tipSession)).length !== before)
      throw new Error("A rejected tip append wrote entries; the check and the insert must be atomic");
    // A deliberate branch at the same parent is still accepted.
    await store.append(at("tip-branch", "tip-root", 17), { expectedParentId: "tip-root" });
    // The linear chain continues from its own tip, and a branch root's first tip append is accepted.
    await store.append(at("tip-a2", "tip-a", 18), { expectedParentId: "tip-a", tip: true });
    await store.append(at("tip-branch2", "tip-branch", 19), { expectedParentId: "tip-branch", tip: true });
    // An exact retry under one idempotency key is deduplicated before the tip check.
    await store.append(at("tip-k1", "tip-a2", 20), { expectedParentId: "tip-a2", tip: true, idempotencyKey: "tip-run" });
    await reject(
      () => store.append(at("tip-k1-retry", "tip-a2", 21), { expectedParentId: "tip-a2", tip: true, idempotencyKey: "tip-run" }),
      (error) => isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate === true,
      "an exact idempotent retry must be deduplicated before the tip check",
    );
    const sessions = await store.list(tipSession);
    for (const id of ["tip-a", "tip-side", "tip-branch", "tip-a2", "tip-branch2", "tip-k1"]) {
      if (!sessions.some((row) => row.id === id)) throw new Error(`tip-check leg lost entry ${id}`);
    }
    if (sessions.some((row) => row.id === "tip-b" || row.id === "tip-k1-retry")) throw new Error("tip-check leg wrote a rejected entry");
  });

  await leg("tail-read", async () => {
    // Plan 230 Task 3: `readBranchPath({ from: "compaction" })`. A store may ignore `from` and return the whole branch.
    const read = store.readBranchPath?.bind(store);
    if (!read) return;
    const tailSession = `${sessionId}-tail`;
    const say = (id: string, parentId: string | undefined, n: number): SessionEntry => ({
      ...entry(id, parentId, n),
      sessionId: tailSession,
      kind: "message",
      label: undefined,
      message: { role: "user", content: [{ type: "text", text: id }] },
    });
    const compact = (id: string, parentId: string, n: number, data: Record<string, unknown>): SessionEntry => ({
      ...entry(id, parentId, n),
      sessionId: tailSession,
      kind: "compaction",
      label: undefined,
      summary: `summary ${id}`,
      data: data as SessionEntry["data"],
    });
    const branch: SessionEntry[] = [
      say("tail-0", undefined, 30),
      say("tail-1", "tail-0", 31),
      compact("tail-c0", "tail-1", 32, { throughEntryId: "tail-0", keepEntryIds: ["tail-1"] }),
      say("tail-2", "tail-c0", 33),
      say("tail-3", "tail-2", 34),
      say("tail-4", "tail-3", 35),
      say("tail-5", "tail-4", 36),
      {
        ...entry("tail-6", "tail-5", 37),
        sessionId: tailSession,
        kind: "package_state",
        label: undefined,
        data: { schemaVersion: 1, package: "p", key: "k", value: 1 },
      },
      compact("tail-c1", "tail-6", 38, { throughEntryId: "tail-4", keepEntryIds: ["tail-2", "tail-5"] }),
      say("tail-7", "tail-c1", 39),
      say("tail-8", "tail-7", 40),
    ];
    for (const item of branch) await store.append(item, item.parentId === undefined ? undefined : { expectedParentId: item.parentId });
    const whole = branch.map((item) => item.id);
    const ids = async (leafId: string) => (await read({ sessionId: tailSession, leafId, from: "compaction" })).items.map((item) => item.id);
    const accept = (got: readonly string[], tail: readonly string[], full: readonly string[], message: string) => {
      if (got.join(",") !== tail.join(",") && got.join(",") !== full.join(",")) {
        throw new Error(`${message}: got [${got.join(", ")}], want [${tail.join(", ")}] (or the whole branch)`);
      }
    };
    // The walk stops at the newest compaction's throughEntryId; the older pinned entry comes first.
    const tail = ["tail-2", "tail-4", "tail-5", "tail-6", "tail-c1", "tail-7", "tail-8"];
    accept(await ids("tail-8"), tail, whole, "a tail read must stop at the newest compaction's throughEntryId, pinned entries first");
    // At an earlier leaf the older compaction bounds the walk; its throughEntryId is the root here.
    assertChain(await ids("tail-3"), whole.slice(0, 5), "a tail read at an earlier leaf must stop at that branch's newest compaction");
    // No compaction on the branch: the whole branch.
    assertChain(await ids("tail-1"), ["tail-0", "tail-1"], "a tail read of a branch with no compaction must return the whole branch");
  });

  await leg("append-many", async () => {
    // Plan 230 Task 5: `appendMany` writes every entry or none. Its own session id.
    const appendMany = store.appendMany?.bind(store);
    if (!appendMany) return;
    const manySession = `${sessionId}-many`;
    const at = (id: string, parentId: string | undefined, n: number, extra: Partial<SessionEntry> = {}): SessionEntry => ({
      ...entry(id, parentId, n),
      sessionId: manySession,
      ...extra,
    });
    await appendMany([]);
    const checkpoint = { version: 1, branchLength: 2, packageState: [], externalState: [], pinnedEntryIds: ["many-1"] };
    const first = [
      at("many-0", undefined, 50),
      at("many-1", "many-0", 51, {
        kind: "message",
        label: undefined,
        message: { role: "user", content: [{ type: "text", text: "many" }] },
      }),
      at("many-2", "many-1", 52, {
        kind: "compaction",
        label: undefined,
        summary: "many summary",
        data: { throughEntryId: "many-0", keepEntryIds: ["many-1"], checkpoint } as SessionEntry["data"],
      }),
      at("many-3", "many-2", 53),
    ];
    await appendMany(first);
    const written = await store.list(manySession);
    assertIds(written, ["many-0", "many-1", "many-2", "many-3"], "appendMany must write the batch in order");
    const compaction = written.find((row) => row.id === "many-2");
    if (JSON.stringify(compaction?.data) !== JSON.stringify(first[2]?.data) || compaction?.summary !== "many summary") {
      throw new Error("appendMany must round-trip a compaction entry's data, checkpoint included");
    }
    if (typeof store.readBranchPath === "function") {
      const chain = await store.readBranchPath({ sessionId: manySession, leafId: "many-3" });
      assertIds(chain.items, ["many-0", "many-1", "many-2", "many-3"], "appendMany must write a readable branch");
    }
    // A batch may continue from an entry the session already holds.
    await appendMany([at("many-4", "many-3", 54), at("many-5", "many-4", 55)]);
    const atomic = async (batch: readonly SessionEntry[], match: RegExp | ((error: unknown) => boolean), message: string) => {
      const before = (await store.list(manySession)).length;
      await reject(() => appendMany(batch), match, message);
      if ((await store.list(manySession)).length !== before) throw new Error(`${message}; a rejected batch wrote entries`);
    };
    await atomic(
      [at("many-6", "many-5", 56), at("many-7", "many-missing", 57)],
      (error) => isSessionAppendConflict(error) && error.conflict.expectedParentId === "many-missing",
      "appendMany must reject a batch whose parent is not in the session, writing nothing",
    );
    await atomic(
      [at("many-8", "many-5", 58), at("many-0", "many-8", 59)],
      /Duplicate session entry id/,
      "appendMany must reject a taken id, writing nothing",
    );
    await atomic(
      [at("many-9", "many-5", 60), { ...at("many-10", "many-9", 61), sessionId: otherSessionId }],
      /one session/,
      "appendMany must reject a batch spanning sessions",
    );
    // Batch entries are not tip-checked, so the session's first linear append after a batch is accepted.
    if (claimed.has("tipCheck")) await store.append(at("many-tip", "many-5", 62), { expectedParentId: "many-5", tip: true });
  });

  await leg("package-state", async () => {
    const first: SessionEntry = {
      id: "package-state-1",
      parentId: await tip(),
      sessionId,
      timestamp: now(20),
      kind: "package_state",
      data: { schemaVersion: 1, package: "@acme/om", key: "ledger", value: { enabled: true, notes: ["a", 1, null] } },
    };
    await store.append(first);
    const stored = (await store.list(sessionId)).find((row) => row.id === first.id);
    if (stored?.kind !== "package_state" || JSON.stringify(stored.data) !== JSON.stringify(first.data)) {
      throw new Error("session store must preserve a package_state entry byte-for-byte");
    }

    const second: SessionEntry = {
      id: "package-state-2",
      parentId: first.id,
      sessionId,
      timestamp: now(21),
      kind: "package_state",
      data: { schemaVersion: 1, package: "@acme/om", key: "ledger", value: { enabled: false } },
    };
    await store.append(second);
    const latest = readLatestPackageState(await store.list(sessionId), "@acme/om", "ledger");
    if (!latest.found || JSON.stringify(latest.value) !== JSON.stringify({ enabled: false })) {
      throw new Error("the latest package_state entry per package and key must win");
    }
  });

  await leg("package-state-log", async () => {
    const values = [{ step: 1 }, { step: 2 }, { step: 3 }];
    let leaf = "package-state-2";
    for (const [index, value] of values.entries()) {
      const id = `package-state-log-${index + 1}`;
      await store.append({
        id,
        parentId: leaf,
        sessionId,
        timestamp: now(22 + index),
        kind: "package_state",
        data: { schemaVersion: 1, package: "@acme/om", key: "ledger", value, op: "append" },
      });
      leaf = id;
    }
    const appended = await store.list(sessionId);
    if (JSON.stringify(readPackageStateLog(appended, "@acme/om", "ledger")) !== JSON.stringify(values)) {
      throw new Error("appended package_state records must survive in order");
    }
    const latest = readLatestPackageState(appended, "@acme/om", "ledger");
    if (!latest.found || JSON.stringify(latest.value) !== JSON.stringify({ enabled: false })) {
      throw new Error("an appended package_state record must not replace the value a set wrote");
    }

    // Fork: copy the branch up to the last record under a new session id. The copy carries the log, and a
    // record appended there stays there.
    const byId = new Map(appended.map((row) => [row.id, row]));
    const chain: SessionEntry[] = [];
    for (let cursor: string | undefined = leaf; cursor !== undefined; ) {
      const row = byId.get(cursor);
      if (!row) break;
      chain.unshift(row);
      cursor = row.parentId;
    }
    const forkSessionId = `${sessionId}-log-fork`;
    let copyParent: string | undefined;
    for (const row of chain) {
      const copy: SessionEntry = {
        ...row,
        id: `logcopy-${row.id}`,
        sessionId: forkSessionId,
        ...(copyParent === undefined ? {} : { parentId: copyParent }),
      };
      await store.append(copy);
      copyParent = copy.id;
    }
    await store.append({
      id: "package-state-log-fork-4",
      parentId: copyParent,
      sessionId: forkSessionId,
      timestamp: now(26),
      kind: "package_state",
      data: { schemaVersion: 1, package: "@acme/om", key: "ledger", value: { step: 4 }, op: "append" },
    });
    if (readPackageStateLog(await store.list(forkSessionId), "@acme/om", "ledger").length !== values.length + 1) {
      throw new Error("a forked branch must carry the records and keep later ones to itself");
    }
    if (readPackageStateLog(await store.list(sessionId), "@acme/om", "ledger").length !== values.length) {
      throw new Error("a record appended on a fork must not appear on the parent");
    }
  });

  await leg("external-state", async () => {
    const records = [
      { seq: 1, data: [{ line: 1, text: "a" }, "b"] },
      { seq: 2, data: [null, { nested: [1, 2] }] },
    ];
    let leaf = await tip();
    for (const record of records) {
      const id = `external-state-${record.seq}`;
      await store.append({
        id,
        parentId: leaf,
        sessionId,
        timestamp: now(30 + record.seq),
        kind: "external_state",
        data: { vendor: "acme-loop", key: "transcript", seq: record.seq, data: record.data },
      });
      leaf = id;
    }
    const stored = (await store.list(sessionId)).filter((row) => row.kind === "external_state");
    if (
      JSON.stringify(stored.map((row) => row.data)) !==
      JSON.stringify(records.map((r) => ({ vendor: "acme-loop", key: "transcript", seq: r.seq, data: r.data })))
    ) {
      throw new Error("session store must preserve external_state entries byte-for-byte and in append order");
    }
    if (typeof store.readBranchPath === "function") {
      const chain = (await store.readBranchPath({ sessionId, leafId: leaf })).items.map((row) => row.id);
      if (!chain.includes("external-state-1") || chain.at(-1) !== "external-state-2") {
        throw new Error("external_state entries must be part of the branch path");
      }
    }
  });

  await leg("suspended-run", async () => {
    const suspended: SessionEntry = {
      id: "suspended-run",
      parentId: await tip(),
      sessionId,
      timestamp: now(30),
      kind: "suspended_run",
      data: { schemaVersion: 1, runId: "run-suspended", hookIds: ["host:tool.call"], loop: { name: "default", revision: "1" } },
    };
    await store.append(suspended);
    const stored = (await store.list(sessionId)).find((row) => row.id === suspended.id);
    const data = stored?.data as { readonly runId?: unknown; readonly hookIds?: readonly string[] } | undefined;
    if (stored?.kind !== "suspended_run" || data?.runId !== "run-suspended" || data.hookIds?.[0] !== "host:tool.call") {
      throw new Error("session store must preserve a suspended_run entry and its data payload");
    }
    if (typeof store.readBranchPath === "function") {
      const chain = await chainOf("suspended-run");
      if (chain.at(-1) !== "suspended-run") throw new Error("a suspended_run entry parented to the leaf must be the branch tip");
    }

    await store.append(entry("after-suspend", "suspended-run", 31));
    if (typeof store.readBranchPath === "function") {
      const chain = await chainOf("after-suspend");
      if (chain.at(-1) !== "after-suspend" || chain.includes("suspended-run") === false) {
        throw new Error("an entry appended after a suspended_run must hide it as the branch tip");
      }
    }
  });

  // Plan 231 Task 3: a turn checkpoint is an ordinary branch entry whose data round-trips unchanged.
  await leg("run-checkpoint", async () => {
    const data = {
      schemaVersion: 1,
      runId: "run-checkpointed",
      status: "running",
      counters: { turns: 2, toolRounds: 1 },
      deadlineAt: "2026-01-01T00:00:00.000Z",
      loopState: { name: "default", revision: "1", snapshot: { phase: 1, items: ["a", null] } },
    };
    const checkpoint: SessionEntry = {
      id: "run-checkpoint",
      parentId: await tip(),
      sessionId,
      runId: "run-checkpointed",
      timestamp: now(32),
      kind: "run_checkpoint",
      data,
    };
    await store.append(checkpoint);
    const stored = (await store.list(sessionId)).find((row) => row.id === checkpoint.id);
    if (stored?.kind !== "run_checkpoint" || stored.runId !== "run-checkpointed" || JSON.stringify(stored.data) !== JSON.stringify(data)) {
      throw new Error("session store must preserve a run_checkpoint entry, its runId and its data payload unchanged");
    }
    if (typeof store.readBranchPath === "function") {
      const chain = await chainOf("run-checkpoint");
      if (chain.at(-1) !== "run-checkpoint") throw new Error("a run_checkpoint entry must be part of the branch path");
    }
  });

  // Plan 239 Task 8: session-limits counters entry round-trips unchanged and stays part of the branch path.
  await leg("session-limits", async () => {
    const data = {
      schemaVersion: 1,
      runs: 2,
      totalTokens: 1500,
      cost: 0.05,
      currency: "USD",
    };
    const limitsEntry: SessionEntry = {
      id: "session-limits",
      parentId: await tip(),
      sessionId,
      timestamp: now(33),
      kind: "session_limits",
      data,
    };
    await store.append(limitsEntry);
    const stored = (await store.list(sessionId)).find((row) => row.id === limitsEntry.id);
    if (stored?.kind !== "session_limits" || JSON.stringify(stored.data) !== JSON.stringify(data)) {
      throw new Error("session store must preserve a session_limits entry and its data payload unchanged");
    }
    if (typeof store.readBranchPath === "function") {
      const chain = await chainOf("session-limits");
      if (chain.at(-1) !== "session-limits") throw new Error("a session_limits entry must be part of the branch path");
    }
  });

  // unknown_entry_kind_round_trips (docs/compatibility.md, store rules): an entry of a kind this build does not
  // know, written by a later minor, is persisted and returned unchanged, and never makes the session unreadable.
  const unknownEntry = {
    id: "unknown-kind",
    parentId: undefined as string | undefined,
    sessionId,
    timestamp: now(35),
    kind: "conformance_future_kind",
    data: { note: "from a later minor", nested: { n: 1, list: ["a", null] } },
    metadata: { origin: "conformance" },
  } satisfies SessionEntry;
  await leg("unknown-entry-kind", async () => {
    const parentId = await tip();
    const written: SessionEntry = { ...unknownEntry, parentId };
    unknownEntry.parentId = parentId;
    await store.append(written);
    const rows = await store.list(sessionId);
    const stored = rows.find((row) => row.id === written.id);
    if (!stored) throw new Error("unknown_entry_kind_round_trips: a session store must persist an entry of an unknown kind");
    if (JSON.stringify(stripUndefined(stored)) !== JSON.stringify(stripUndefined(written))) {
      throw new Error(`unknown_entry_kind_round_trips: an unknown-kind entry must come back unchanged; got ${JSON.stringify(stored)}`);
    }
    if (typeof store.get === "function" && (await store.get(written.id))?.kind !== written.kind) {
      throw new Error("unknown_entry_kind_round_trips: get must return an unknown-kind entry");
    }
    if (typeof store.readBranchPath === "function") {
      const chain = await chainOf(written.id);
      if (chain.at(-1) !== written.id)
        throw new Error("unknown_entry_kind_round_trips: an unknown-kind entry must be part of the branch path");
    }
  });

  await leg("search", async () => {
    if (!claimed.has("searchSessions")) {
      await reject(() => sessions.search({ limit: 5 }), isUnsupportedStoreCapability, unclaimed("searchSessions", "search"));
      return;
    }
    await assertSessionStoreSearchSessions(store, token, options.queryLimits);
  });

  await leg("title", async () => {
    const titled: SessionEntry = {
      id: "title-entry",
      parentId: await tip(),
      sessionId,
      timestamp: now(40),
      kind: "metadata",
      metadata: { [SESSION_TITLE_METADATA_KEY]: title },
      data: { source: "conformance" },
    };
    await store.append(titled);
    const stored = (await store.list(sessionId)).find((row) => row.id === titled.id);
    if (stored?.metadata?.[SESSION_TITLE_METADATA_KEY] !== title) {
      throw new Error("session store must preserve entry metadata, including the title key");
    }

    const merge = (store as { mergeSessionMetadata?: MergeSessionMetadata }).mergeSessionMetadata;
    if (typeof merge === "function") {
      const written = await merge.call(store, sessionId, { [SESSION_TITLE_METADATA_KEY]: title });
      if (written === false) throw new Error("mergeSessionMetadata must report the title write for a present session");
    }

    if (claimed.has("listSessions")) {
      const summary = (await sessions.list({ limit: 100 })).items.find((item) => item.sessionId === sessionId);
      if (summary?.title !== title) throw new Error("listSessions must surface the session title");
    } else {
      await reject(() => sessions.list({ limit: 5 }), isUnsupportedStoreCapability, unclaimed("listSessions", "list"));
    }
  });

  if (options.queryLimits?.maxListLimit !== undefined && claimed.has("listSessions")) {
    const maxListLimit = options.queryLimits.maxListLimit;
    await leg("query-limits", async () => {
      await store.listSessions!({ limit: maxListLimit });
      let refused = false;
      try {
        await store.listSessions!({ limit: maxListLimit + 1 });
      } catch (error) {
        refused = error instanceof TypeError;
      }
      if (!refused) throw new Error(`listSessions must refuse a limit above queryLimits.maxListLimit (${maxListLimit})`);
    });
  }

  await leg("list-and-delete", async () => {
    await store.append(stamp(mine, 50, tenantA));
    await store.append(stamp(newer, 51, tenantA));
    await store.append(stamp(doomed, 52, tenantA));
    await store.append(stamp(theirs, 53, tenantB));
    await store.append(stamp(foreign, 54, tenantB));

    if (claimed.has("listSessions")) {
      const ids = (await store.listSessions!({ tenantId: tenantA, limit: 100 })).items.map((item) => item.sessionId);
      for (const expected of [mine, newer, doomed]) {
        if (!ids.includes(expected))
          throw new Error(`listSessions must return the scope's session ${expected}; got ${JSON.stringify(ids)}`);
      }
      if (ids.includes(theirs) || ids.includes(foreign)) {
        throw new Error(`listSessions leaked a session outside the scope; got ${JSON.stringify(ids)}`);
      }
      if (ids.indexOf(newer) > ids.indexOf(mine)) throw new Error("listSessions must page newest-first");
      const page = await store.listSessions!({ tenantId: tenantA, limit: 1 });
      if (page.items.length !== 1) throw new Error("listSessions must honor limit");
      if (JSON.stringify(page.items).includes("index conformance")) throw new Error("listSessions must not carry a transcript");

      const scoped = createSessionIndex(store, { ownership: { tenantId: tenantA } });
      const scopedIds = (await scoped.list({ limit: 100 })).items.map((item) => item.sessionId);
      if (scopedIds.includes(theirs) || scopedIds.includes(foreign)) throw new Error("agent.sessions.list leaked a foreign-scope session");
      if ((await scoped.get(foreign)) !== undefined) throw new Error("agent.sessions.get must fail closed for a foreign-scope session");
      if (typeof store.readBranchPath === "function") {
        const chain = await store.readBranchPath({ sessionId: foreign, leafId: `${foreign}-e1` });
        if (entriesInScope(chain.items, { tenantId: tenantA })) {
          throw new Error("a foreign-scope readBranchPath chain must fail the kernel's ownership-scope guard");
        }
      }
      await reject(
        () => scoped.delete(theirs),
        (error) => error instanceof SessionNotFoundError,
        "agent.sessions.delete must answer SessionNotFoundError for a foreign-scope session",
      );
    } else {
      await reject(() => sessions.list({ limit: 5 }), isUnsupportedStoreCapability, unclaimed("listSessions", "list"));
    }

    if (claimed.has("deleteSession")) {
      if (await store.deleteSession!(theirs, { tenantId: tenantA }))
        throw new Error("deleteSession must refuse a session outside the scope");
      if ((await store.list(theirs)).length === 0) throw new Error("a refused deleteSession removed entries");
      if (!(await store.deleteSession!(doomed, { tenantId: tenantA }))) throw new Error("deleteSession must delete an in-scope session");
      if ((await store.list(doomed)).length !== 0) throw new Error("deleteSession must remove every entry");
      if (await store.deleteSession!(doomed, { tenantId: tenantA }))
        throw new Error("deleteSession of an absent session must resolve false");
      if ((await store.list(mine)).length === 0) throw new Error("deleteSession must not touch another session");
    } else {
      await reject(() => sessions.delete(mine), isUnsupportedStoreCapability, unclaimed("deleteSession", "delete"));
    }
  });

  await leg("list-suspended", async () => {
    if (!claimed.has("listSuspended")) {
      await reject(
        () => sessions.list({ suspended: true }),
        (error) => isUnsupportedStoreCapability(error) && error.capability === "listSuspended",
        "listSuspended on a store without the capability must throw UnsupportedStoreCapabilityError('listSuspended')",
      );
      return;
    }
    const suspendedEntry: SessionEntry = {
      id: "cap-suspended",
      parentId: await tip(),
      sessionId,
      timestamp: now(56),
      kind: "suspended_run",
    };
    await store.append(suspendedEntry);
    const listed = await sessions.list({ suspended: true, limit: 100 });
    const summary = listed.items.find((item) => item.sessionId === sessionId);
    if (!summary) throw new Error("listSuspended must include a session whose tip is suspended_run");
    if (summary.suspended !== true) throw new Error("a listSuspended summary must carry suspended: true");
    const packaged: SessionEntry = {
      id: "cap-suspend-package-state",
      parentId: suspendedEntry.id,
      sessionId,
      timestamp: now(57),
      kind: "package_state",
      data: { package: "@acme/suspend", key: "marker", op: "set", value: { held: true } },
    };
    await store.append(packaged);
    const preserved = await sessions.list({ suspended: true, limit: 100 });
    if (!preserved.items.some((item) => item.sessionId === sessionId)) {
      throw new Error("a package_state entry after suspended_run must preserve the suspended marker");
    }
    const after: SessionEntry = {
      id: "cap-after-suspend",
      parentId: suspendedEntry.id,
      sessionId,
      timestamp: now(58),
      kind: "label",
      label: "after suspend",
    };
    await store.append(after);
    const cleared = await sessions.list({ suspended: true, limit: 100 });
    if (cleared.items.some((item) => item.sessionId === sessionId)) {
      throw new Error("a non-package_state entry after suspended_run must clear the suspended marker");
    }
  });

  // Plan 246 Task 1: scoped reads see the sessions the kernel writes (entries stamped in `metadata`), and a
  // session whose entries disagree on an owner key is in no scope for that key (the `entriesInScope` rule).
  const ownerTenantA = `tenant-${suffix}-oa`;
  const ownerTenantB = `tenant-${suffix}-ob`;
  const ownerA = `owner-a-${suffix}`;
  const ownerToken = `zzownerscope${suffix}`;
  await leg("owner-scope", async () => {
    const ownerB = `owner-b-${suffix}`;
    const mixed = `owner-mixed-${suffix}`;
    const stamped = (session: string, n: number, tenantId: string): SessionEntry => ({
      id: `${session}-e${n}`,
      parentId: n > 1 ? `${session}-e${n - 1}` : undefined,
      sessionId: session,
      timestamp: now(80 + n),
      kind: "message",
      message: { role: "user", content: [{ type: "text", text: `owner scope ${ownerToken}` }] },
      metadata: { tenantId },
    });
    await store.append(stamped(ownerA, 1, ownerTenantA));
    await store.append(stamped(ownerA, 2, ownerTenantA));
    await store.append(stamped(ownerB, 1, ownerTenantB));
    await store.append(stamped(mixed, 1, ownerTenantA));
    await store.append(stamped(mixed, 2, ownerTenantB));
    const exactly = (got: readonly string[], want: readonly string[], what: string) => {
      if (JSON.stringify([...got].sort()) !== JSON.stringify([...want].sort())) {
        throw new Error(`${what} must return exactly ${JSON.stringify(want)}; got ${JSON.stringify(got)}`);
      }
    };

    if (claimed.has("searchSessions")) {
      for (const [tenantId, want] of [
        [ownerTenantA, ownerA],
        [ownerTenantB, ownerB],
      ] as const) {
        const hits = (await store.searchSessions!({ tenantId, query: ownerToken, limit: 10 })).items.map((hit) => hit.sessionId);
        exactly(hits, [want], `searchSessions({ tenantId: ${tenantId} }) over kernel-stamped sessions`);
      }
      const scoped = createSessionIndex(store, { ownership: { tenantId: ownerTenantA } });
      exactly(
        (await scoped.search({ query: ownerToken, limit: 10 })).items.map((hit) => hit.sessionId),
        [ownerA],
        "an ownership-scoped agent.sessions.search",
      );
    }
    if (claimed.has("listSessions")) {
      for (const [tenantId, want] of [
        [ownerTenantA, ownerA],
        [ownerTenantB, ownerB],
      ] as const) {
        const ids = (await store.listSessions!({ tenantId, limit: 100 })).items.map((item) => item.sessionId);
        exactly(ids, [want], `listSessions({ tenantId: ${tenantId} }) over kernel-stamped sessions`);
      }
    }
    if (claimed.has("deleteSession")) {
      if (await store.deleteSession!(ownerB, { tenantId: ownerTenantA }))
        throw new Error("deleteSession must refuse another tenant's session");
      for (const tenantId of [ownerTenantA, ownerTenantB]) {
        if (await store.deleteSession!(mixed, { tenantId })) {
          throw new Error("deleteSession must refuse a session whose entries disagree on the scope's owner");
        }
      }
      if ((await store.list(mixed)).length !== 2) throw new Error("a refused deleteSession removed entries");
    }
    const lifecycle = (store as { lifecycle?: { applyRetention?: RetentionApply } }).lifecycle;
    if (typeof lifecycle?.applyRetention === "function") {
      const result = await lifecycle.applyRetention({
        tenantId: ownerTenantB,
        policy: { id: "owner-scope", createdAt: now(0), maxAgeDays: 0 },
      });
      exactly(result.deleted, [ownerB], "applyRetention({ tenantId }) over kernel-stamped sessions");
      if ((await store.list(ownerA)).length !== 2 || (await store.list(mixed)).length !== 2) {
        throw new Error("tenant retention must not delete another tenant's or a mixed session");
      }
    }
  });

  await leg("principal-isolation", async () => {
    const result = await principalIsolationConformance(
      storePrincipalIsolationAdapter({
        storeFor: () => store,
        snapshot: (id) => store.list(id),
        capabilities: claimed,
        suffix,
        queryLimits: options.queryLimits,
      }),
    );
    if (!result.ok) {
      throw new Error(result.failures.map((f) => f.message ?? f.name).join("; "));
    }
  });

  await leg("session-links", async () => {
    // Links ride on the session's first `metadata` entry; a store indexes them but the entry stays the source of truth.
    const linked = (id: string, at: number, tenantId: string, links: SessionLinks): SessionEntry => ({
      id: `${id}-links`,
      sessionId: id,
      timestamp: now(at),
      kind: "metadata",
      data: { [SESSION_LINKS_DATA_KEY]: links },
      metadata: { tenantId },
    });
    const parentId = `link-parent-${suffix}`;
    const wf = `wf-${suffix}`;
    const agentId = `agent-${suffix}`;
    const delegation = `del-${suffix}`;
    const actorAgent = `driver-${suffix}`;
    const childA = `link-a-${suffix}`;
    const childB = `link-b-${suffix}`;
    const childForeign = `link-foreign-${suffix}`;
    const plain = `link-plain-${suffix}`;
    await store.append(stamp(parentId, 70, tenantA));
    await store.append(
      linked(childA, 71, tenantA, {
        sessionId: parentId,
        agentId,
        workflowRunId: wf,
        delegationId: delegation,
        actor: { kind: "external", agent: actorAgent, vendor: "acme" },
      }),
    );
    await store.append(linked(childB, 72, tenantA, { sessionId: parentId, workflowRunId: `${wf}-2` }));
    await store.append(linked(childForeign, 73, tenantB, { sessionId: parentId, workflowRunId: wf }));
    await store.append(stamp(plain, 74, tenantA));
    // A fork copies the branch under a new session id; the copied links entry must carry them over.
    const forked = `link-fork-${suffix}`;
    await store.append({
      ...linked(childA, 75, tenantA, {}),
      id: `${forked}-links`,
      sessionId: forked,
      data: {
        [SESSION_LINKS_DATA_KEY]: {
          sessionId: parentId,
          agentId,
          workflowRunId: wf,
          delegationId: delegation,
          actor: { kind: "external", agent: actorAgent, vendor: "acme" },
        },
      },
    });

    const scoped = createSessionIndex(store, { ownership: { tenantId: tenantA } });
    const idsOf = (page: { readonly items: readonly { readonly sessionId: string }[] }) => page.items.map((item) => item.sessionId).sort();
    const expectIds = (actual: readonly string[], expected: readonly string[], what: string) => {
      if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) {
        throw new Error(`${what}: expected ${JSON.stringify([...expected].sort())}; got ${JSON.stringify(actual)}`);
      }
    };
    // `foreign`: the other tenant's child also matches this filter, so an unscoped query must return it too.
    const filters: readonly {
      readonly name: string;
      readonly filter: Record<string, string>;
      readonly expected: readonly string[];
      readonly foreign?: boolean;
    }[] = [
      { name: "parentSessionId", filter: { parentSessionId: parentId }, expected: [childA, childB, forked], foreign: true },
      { name: "workflowRunId", filter: { workflowRunId: wf }, expected: [childA, forked], foreign: true },
      { name: "agentId", filter: { agentId }, expected: [childA, forked] },
      { name: "delegationId", filter: { delegationId: delegation }, expected: [childA, forked] },
      { name: "actorKind", filter: { actorKind: "external" }, expected: [childA, forked] },
      { name: "actorAgent", filter: { actorAgent }, expected: [childA, forked] },
      { name: "combined filters", filter: { parentSessionId: parentId, workflowRunId: `${wf}-2` }, expected: [childB] },
      { name: "no match", filter: { workflowRunId: `${wf}-none` }, expected: [] },
    ];

    if (claimed.has("listSessions")) {
      for (const { name, filter, expected } of filters) {
        expectIds(idsOf(await scoped.list({ ...filter, limit: 100 })), expected, `listSessions by ${name}`);
      }
      const unscopedWorkflow = idsOf(await store.listSessions!({ workflowRunId: wf, limit: 100 }));
      if (!unscopedWorkflow.includes(childForeign)) throw new Error("an unscoped listSessions must see every tenant's linked sessions");
      const summary = (await scoped.list({ workflowRunId: wf, delegationId: delegation, limit: 100 })).items.find(
        (item) => item.sessionId === childA,
      );
      if (
        summary?.parentSessionId !== parentId ||
        summary.agentId !== agentId ||
        summary.workflowRunId !== wf ||
        summary.delegationId !== delegation ||
        summary.actor?.kind !== "external" ||
        summary.actor.agent !== actorAgent ||
        summary.actor.vendor !== "acme"
      ) {
        throw new Error(`listSessions must surface the persisted links; got ${JSON.stringify(summary)}`);
      }
      const plainSummary = (await scoped.list({ limit: 100 })).items.find((item) => item.sessionId === plain);
      if (
        !plainSummary ||
        plainSummary.parentSessionId !== undefined ||
        plainSummary.workflowRunId !== undefined ||
        plainSummary.actor !== undefined
      ) {
        throw new Error("a session opened without links must list with absent links");
      }
      const got = await scoped.get(childA);
      if (got?.workflowRunId !== wf || got.parentSessionId !== parentId) throw new Error("sessions.get must surface the persisted links");
      await reject(
        () => scoped.list({ workflowRunId: "x".repeat(257) }),
        (error) => error instanceof TypeError,
        "listSessions must reject an over-long link filter",
      );
      await reject(
        () => scoped.list({ actorKind: "bogus" as "prism" }),
        (error) => error instanceof TypeError,
        "listSessions must reject an unknown actorKind",
      );
    }

    if (claimed.has("searchSessions")) {
      // Unscoped: SQL stores scope search by the session row's owner columns, which an entry-only append leaves empty.
      // The link values are unique to this run, so the result set is exact.
      for (const { name, filter, expected, foreign } of filters) {
        expectIds(
          idsOf(await store.searchSessions!({ ...filter, limit: 100 })),
          foreign ? [...expected, childForeign] : expected,
          `searchSessions by ${name}`,
        );
      }
    }
  });

  const results = {
    session: `results-a-${suffix}`,
    twin: `results-b-${suffix}`,
    ref: `prism-result:${randomUUID().replaceAll("-", "")}`,
    // Larger than an effect record may hold, with multi-byte text and an escaped NUL.
    body: JSON.stringify({ toolCallId: "call-1", name: "big", value: `é漢\u0000${"x".repeat(600 * 1024)}` }),
  };
  await leg("tool-results", async () => {
    const access = claimed.has("toolResults") ? toolResultAccess(store) : undefined;
    if (!access) return;
    const { session, twin, ref, body } = results;
    const doomedResults = `results-c-${suffix}`;
    const absent = `results-none-${suffix}`;
    const mineOnly = { tenantId: tenantA };
    const put = async (target: string, text: string, ownership = mineOnly) =>
      access.put({ ref, sessionId: target, toolCallId: "call-1", body: text, ownership });
    const read = async (target: string, ownership = mineOnly, key = ref) => access.read({ ref: key, sessionId: target, ownership });
    const rejects = (run: () => Promise<void>, message: string) => reject(run, () => true, message);
    for (const id of [session, twin, doomedResults]) await store.append(stamp(id, 90, tenantA));

    await rejects(() => put(absent, body), "putToolResult must reject an absent session");
    if ((await read(absent)) !== undefined) throw new Error("readToolResult of an absent session must answer undefined");
    await rejects(() => put(session, body, { tenantId: tenantB }), "putToolResult must reject a session of another owner");
    if ((await read(session)) !== undefined) throw new Error("a refused putToolResult stored its body");

    await put(session, body);
    if ((await read(session)) !== body) throw new Error("readToolResult must return the stored body unchanged");
    if ((await read(twin)) !== undefined) throw new Error("readToolResult must not answer with the result of another session");
    if ((await read(session, { tenantId: tenantB })) !== undefined) {
      throw new Error("readToolResult must answer undefined to another owner");
    }
    for (const unknown of [`prism-result:${"0".repeat(32)}`, "prism-result:../../etc/passwd", ""]) {
      if ((await read(session, mineOnly, unknown)) !== undefined) {
        throw new Error(`readToolResult must answer undefined for the unknown ref ${JSON.stringify(unknown)}`);
      }
    }
    await rejects(() => put(session, "second"), "a second put of one ref in one session must reject");
    if ((await read(session)) !== body) throw new Error("a refused second put replaced the stored body");

    await put(twin, "twin");
    if ((await read(twin)) !== "twin" || (await read(session)) !== body) {
      throw new Error("the same ref in two sessions must keep two bodies");
    }

    await assertToolResultOwners(store, access, { stamp, tenantA, tenantB, suffix });

    if (!claimed.has("deleteSession")) return;
    await put(doomedResults, "doomed");
    if (!(await store.deleteSession?.(doomedResults, mineOnly))) throw new Error("deleteSession must delete a session with tool results");
    if ((await read(doomedResults)) !== undefined) throw new Error("readToolResult must answer undefined for a deleted session");
    await store.append({ ...stamp(doomedResults, 91, tenantA), id: `${doomedResults}-e2` });
    if ((await read(doomedResults)) !== undefined) throw new Error("a new session under a deleted id must not see the deleted results");
    if ((await read(session)) !== body) throw new Error("deleteSession must keep the tool results of other sessions");
  });

  const resultSurvives = async (reopened: SessionStore) => {
    if (!claimed.has("toolResults")) return;
    const { ref, session, body } = results;
    const stored = await toolResultAccess(reopened)?.read({ ref, sessionId: session, ownership: { tenantId: tenantA } });
    if (stored !== body) throw new Error("a stored tool result must survive reopen");
  };

  const reopen = options.reopen;
  if (reopen) {
    await leg("restart", async () => {
      const before = (await store.list(sessionId)).map((row) => row.id);
      const reopened = await reopen();
      const after = await reopened.list(sessionId);
      assertIds(after, before, "Session entries did not survive reopen");
      if (!after.some((row) => row.id === "suspended-run")) throw new Error("a suspended_run entry must survive reopen");
      if (!after.some((row) => row.id === "after-suspend")) {
        throw new Error("the entry that hid the suspended run must survive reopen");
      }
      if (typeof reopened.readBranchPath === "function") {
        const chain = (await reopened.readBranchPath({ sessionId, leafId: "after-suspend" })).items.map((row) => row.id);
        if (chain.at(-1) !== "after-suspend" || !chain.includes("suspended-run")) {
          throw new Error("a suspended_run entry and the entry that hides it must survive reopen as one branch");
        }
      }
      const unknownAfter = after.find((row) => row.id === unknownEntry.id);
      if (!unknownAfter || JSON.stringify(stripUndefined(unknownAfter)) !== JSON.stringify(stripUndefined(unknownEntry))) {
        throw new Error("unknown_entry_kind_round_trips: an unknown-kind entry must survive reopen unchanged");
      }
      if (after.find((row) => row.id === "title-entry")?.metadata?.[SESSION_TITLE_METADATA_KEY] !== title) {
        throw new Error("entry metadata must survive reopen");
      }
      const latest = readLatestPackageState(after, "@acme/om", "ledger");
      if (!latest.found || JSON.stringify(latest.value) !== JSON.stringify({ enabled: false })) {
        throw new Error("the latest package_state entry per package and key must still win after reopen");
      }
      if (JSON.stringify(readPackageStateLog(after, "@acme/om", "ledger")) !== JSON.stringify([{ step: 1 }, { step: 2 }, { step: 3 }])) {
        throw new Error("appended package_state records must survive reopen in order");
      }

      await reject(
        () => reopened.append(entry("reopen-dup", undefined, 60), { idempotencyKey: "k1" }),
        (error) => isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate === true,
        "Restarted store must still deduplicate an exact idempotency retry",
      );
      if (claimed.has("tipCheck")) {
        await reject(
          () =>
            reopened.append(
              { ...entry("reopen-tip", "tip-root", 61), sessionId: `${sessionId}-tip` },
              { expectedParentId: "tip-root", tip: true },
            ),
          (error) => isSessionAppendConflict(error) && error.conflict.expectedParentId === "tip-root",
          "a restarted store must still know the linear child of a parent (tip check)",
        );
      }

      if (claimed.has("listSessions")) {
        const summary = (await reopened.listSessions!({ limit: 100 })).items.find((item) => item.sessionId === sessionId);
        if (summary?.title !== title) throw new Error("listSessions must still surface the session title after reopen");
        const scopedIds = (await reopened.listSessions!({ tenantId: tenantA, limit: 100 })).items.map((item) => item.sessionId);
        if (!scopedIds.includes(mine)) throw new Error("a scoped session listing must survive reopen");
      }
      if (claimed.has("searchSessions")) {
        const hits = (await reopened.searchSessions!({ query: token, limit: 5 })).items;
        if (hits.length === 0) throw new Error("searchSessions must still find a match after reopen");
        const scopedHits = (await reopened.searchSessions!({ tenantId: ownerTenantA, query: ownerToken, limit: 10 })).items;
        if (scopedHits.length !== 1 || scopedHits[0]?.sessionId !== ownerA) {
          throw new Error("a scoped search over kernel-stamped sessions must survive reopen");
        }
      }
      await resultSurvives(reopened);
      if (claimed.has("deleteSession")) {
        if (!(await reopened.deleteSession!(mine, { tenantId: tenantA })))
          throw new Error("deleteSession must still delete an in-scope session after reopen");
      }
    });
  }
}

/**
 * Bounded search: invalid limit/query/kind rejection via `resolveSessionSearchQuery`, a written-message
 * query round-trip (`entryId`/`runId`/`turn`/`snippet`), the `kind` filter, one hit per session, and the
 * ownership bound.
 */
/** What {@link storePrincipalIsolationAdapter} drives. */
export interface StorePrincipalIsolationInput {
  /** The store of the principal's agent. A store that is bound to one tenant gets its tenant here. */
  readonly storeFor: (tenantId: string) => SessionStore;
  /** The stored entries of a session of either principal, read past any isolation. */
  readonly snapshot: (sessionId: string) => Promise<unknown>;
  readonly capabilities: ReadonlySet<SessionStoreCapability>;
  /** Makes the ids of one run unique. */
  readonly suffix: string;
  readonly queryLimits?: SessionQueryLimits;
}

/** The `principal-isolation` leg's adapter: two agents of different tenants over one database, asked for each other's sessions. */
export function storePrincipalIsolationAdapter(input: StorePrincipalIsolationInput): PrincipalIsolationAdapter {
  const { capabilities, suffix } = input;
  const pendingApprovalBySession = new Map<string, string>();
  let callSeq = 0;
  const listLimit = Math.min(100, input.queryLimits?.maxListLimit ?? 100);
  const searchLimit = Math.min(20, input.queryLimits?.maxSearchLimit ?? 20);
  const mockPkg = providerPackage("store-conformance-pi-mock", [
    {
      id: "mock",
      async *generate(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") {
          yield providerTextDelta("approved-done");
          yield providerDone();
          return;
        }
        const text =
          last?.role === "user"
            ? last.content
                .filter((part): part is { readonly type: "text"; readonly text: string } => part.type === "text")
                .map((part) => part.text)
                .join(" ")
            : "";
        if (text.startsWith("suspend:")) {
          yield providerToolCall(toolCallContent(`pi-call-${++callSeq}`, "gated_echo", { note: text }));
          yield providerDone();
          return;
        }
        yield providerTextDelta(`reply ${text}`);
        yield providerDone();
      },
    },
  ]);

  return {
    surface: "store",
    isNotFound: (error) => error instanceof SessionNotFoundError,
    snapshot: input.snapshot,
    skipReasons: {
      list: "store does not claim listSessions",
      search: "store does not claim searchSessions",
      delete: "store does not claim deleteSession",
    },
    open: async (principal) => {
      const ownership = { tenantId: `tenant-${suffix}-pi-${principal.id}`, userId: principal.id };
      const agent = await createAgent({
        id: `store-pi-${principal.id}`,
        model: { provider: "mock", model: "mock" },
        ownership,
        principal,
        slots: { store: input.storeFor(ownership.tenantId) },
        packages: [mockPkg],
        hooks: askEveryTool("approval required"),
        tools: {
          add: [
            {
              name: "gated_echo",
              parameters: { type: "object" },
              execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "gated_echo", value: "ok" }),
            },
          ],
        },
      });
      return {
        async create({ marker }) {
          const session = await agent.session({ id: `pi-${suffix}-${principal.id}-main`, create: true });
          try {
            const settled = await session.run(`hello ${marker}`);
            if (settled.status !== "completed") {
              throw new Error(`expected completed run for create(); got ${settled.status}`);
            }
            return session.id;
          } finally {
            await session.close();
          }
        },
        async createSuspended({ marker }) {
          const session = await agent.session({ id: `pi-${suffix}-${principal.id}-susp`, create: true });
          try {
            const settled = await session.run(`suspend:${marker}`, { interactive: false });
            const approvalId = settled.pending?.[0]?.approvalId;
            if (settled.status !== "suspended" || !approvalId) {
              throw new Error(`expected suspended run with pending decision; got ${settled.status}`);
            }
            pendingApprovalBySession.set(session.id, approvalId);
            return session.id;
          } finally {
            await session.close();
          }
        },
        ...(capabilities.has("listSessions")
          ? {
              async list() {
                return (await agent.sessions.list({ limit: listLimit })).items.map((item) => item.sessionId);
              },
            }
          : {}),
        async read(id) {
          const session = await agent.session({ id });
          try {
            return await session.entries();
          } finally {
            await session.close();
          }
        },
        async resume(id) {
          const session = await agent.session({ id });
          try {
            const approvalId = pendingApprovalBySession.get(id) ?? "missing-approval";
            let terminal: string | undefined;
            for await (const event of session.resume([{ approvalId, outcome: "allow_once" }])) {
              if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.suspended") {
                terminal = event.type;
              }
            }
            if (terminal !== "run.completed") {
              throw new Error(`expected completed resume for "${id}"; got ${String(terminal)}`);
            }
            return terminal;
          } finally {
            await session.close();
          }
        },
        ...(capabilities.has("searchSessions")
          ? {
              async search(query) {
                return (await agent.sessions.search({ query, limit: searchLimit })).items.map((item) => item.sessionId);
              },
            }
          : {}),
        async fork(id) {
          const session = await agent.session({ id });
          try {
            const forked = await session.fork();
            try {
              return forked.id;
            } finally {
              await forked.close();
            }
          } finally {
            await session.close();
          }
        },
        ...(capabilities.has("deleteSession")
          ? {
              async delete(id) {
                await agent.sessions.delete(id);
              },
            }
          : {}),
        close: () => agent.dispose(),
      };
    },
  };
}

async function assertSessionStoreSearchSessions(store: SessionStore, token: string, queryLimits?: SessionQueryLimits): Promise<void> {
  const search = store.searchSessions!;
  const maxSearchLimit = queryLimits?.maxSearchLimit ?? HARD_MAX_SESSION_SEARCH_LIMIT;
  const maxSearchQueryBytes = queryLimits?.maxSearchQueryBytes ?? HARD_MAX_SESSION_SEARCH_QUERY_BYTES;

  await reject(
    () => search({ limit: 0 }),
    (error) => error instanceof TypeError,
    "searchSessions must reject non-positive limit",
  );
  await reject(
    () => search({ limit: Number.NaN }),
    (error) => error instanceof TypeError,
    "searchSessions must reject NaN limit",
  );
  await reject(
    () => search({ limit: maxSearchLimit + 1 }),
    (error) => error instanceof TypeError,
    "searchSessions must reject oversize limit",
  );
  await reject(
    () => search({ query: "x".repeat(maxSearchQueryBytes + 1) }),
    (error) => error instanceof TypeError,
    "searchSessions must reject oversize query string",
  );
  await reject(
    () => search({ kind: "not-an-entry-kind" as SessionSearchKind }),
    (error) => error instanceof TypeError,
    "searchSessions must reject an unknown kind",
  );

  const searchSessionId = "conformance-search";
  const matchedEntry: SessionEntry = {
    id: "conformance-search-entry",
    sessionId: searchSessionId,
    timestamp: "2026-01-01T00:00:05.000Z",
    kind: "message",
    runId: "conformance-run",
    message: { role: "user", content: [{ type: "text", text: `${token} body text` }] },
  };
  await store.append(matchedEntry);
  const found = await search({ query: token, limit: 5 });
  const hit = found.items.find((item) => item.sessionId === searchSessionId);
  if (!hit) throw new Error("searchSessions must find a session by matching message text");
  if (hit.entryId !== matchedEntry.id) throw new Error(`searchSessions must point at the matched entry; got ${String(hit.entryId)}`);
  if (hit.runId !== matchedEntry.runId) throw new Error("searchSessions must carry the matched entry runId");
  if (typeof hit.snippet !== "string" || !hit.snippet.includes(token)) {
    throw new Error("searchSessions snippet must contain the matched text");
  }
  if (!Number.isSafeInteger(hit.turn) || (hit.turn as number) < 1) {
    throw new Error("searchSessions must carry a 1-based matched-entry turn index");
  }
  const annotationOnly = await search({ query: token, kind: "summary", limit: 5 });
  if (annotationOnly.items.some((item) => item.sessionId === searchSessionId)) {
    throw new Error("searchSessions kind filter must exclude non-matching entry kinds");
  }

  await store.append({
    id: "conformance-search-entry-2",
    parentId: matchedEntry.id,
    sessionId: searchSessionId,
    timestamp: "2026-01-01T00:00:06.000Z",
    kind: "summary",
    summary: `${token} recap`,
  });
  const deduped = await search({ query: token, limit: 5 });
  const sessionHits = deduped.items.filter((item) => item.sessionId === searchSessionId);
  if (sessionHits.length !== 1) throw new Error(`searchSessions must return one hit per session; got ${sessionHits.length}`);

  const empty = await search(resolveSessionSearchQuery({ workspaceRoot: "__prism_conformance_empty__", limit: 5 }));
  if (!Array.isArray(empty.items)) throw new Error("searchSessions must return a PersistencePage with an items array");

  const resolved = resolveSessionSearchQuery({ limit: 1 });
  const page = await search(resolved);
  if (page.items.length > resolved.limit) {
    throw new Error(`searchSessions must honor limit; got ${page.items.length} items for limit ${resolved.limit}`);
  }
  for (const item of page.items) {
    if (typeof item.sessionId !== "string" || !item.sessionId) throw new Error("searchSessions hits must include a non-empty sessionId");
    if ("credential" in item || "apiKey" in item || "password" in item) {
      throw new Error("searchSessions hits must not include credential fields");
    }
  }

  const unscoped = await search({ limit: 100 });
  const owned = await search({ tenantId: "__missing_tenant__", limit: 100 });
  if (owned.items.length > unscoped.items.length) {
    throw new Error("searchSessions ownership filter must not return more hits than an unscoped search");
  }
}

/** Drop `undefined` fields (a SQL row maps an absent column to `undefined`) and sort keys, for a shape comparison. */
function stripUndefined(entry: SessionEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(entry).sort()) {
    const value = (entry as unknown as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Both `toolResults` methods of a store that has both. */
function toolResultAccess(store: SessionStore) {
  const { putToolResult, readToolResult } = store;
  if (typeof putToolResult !== "function" || typeof readToolResult !== "function") return undefined;
  return { put: putToolResult.bind(store), read: readToolResult.bind(store) };
}

/** Every scope field and every entry decide who may put and read, not only the tenant or only one entry. */
async function assertToolResultOwners(
  store: SessionStore,
  access: NonNullable<ReturnType<typeof toolResultAccess>>,
  context: {
    readonly stamp: (id: string, at: number, tenantId: string) => SessionEntry;
    readonly tenantA: string;
    readonly tenantB: string;
    readonly suffix: string;
  },
): Promise<void> {
  const { stamp, tenantA, tenantB, suffix } = context;
  // A new ref for each check, so only the owner check can refuse a put.
  const result = (sessionId: string) => ({
    ref: `prism-result:${randomUUID().replaceAll("-", "")}`,
    sessionId,
    toolCallId: "call-1",
    body: "owned",
  });
  const refuses = (run: () => Promise<void>, message: string) => reject(run, () => true, message);

  for (const field of ["accountId", "userId"] as const) {
    const input = result(`results-${field}-${suffix}`);
    const owner = { tenantId: tenantA, [field]: `${field}-1` };
    const other = { tenantId: tenantA, [field]: `${field}-2` };
    await store.append({ ...stamp(input.sessionId, 92, tenantA), metadata: owner });
    await refuses(() => access.put({ ...input, ownership: other }), `putToolResult must reject another ${field} of the same tenant`);
    await access.put({ ...input, ownership: owner });
    if ((await access.read({ ...input, ownership: other })) !== undefined) {
      throw new Error(`readToolResult must answer undefined to another ${field} of the same tenant`);
    }
    if ((await access.read({ ...input, ownership: owner })) !== input.body) {
      throw new Error(`readToolResult must answer the ${field} that owns the session`);
    }
  }

  // A second owner's entry closes the session to both.
  const stored = result(`results-mixed-${suffix}`);
  const first = stamp(stored.sessionId, 93, tenantA);
  await store.append(first);
  await access.put({ ...stored, ownership: { tenantId: tenantA } });
  await store.append({ ...stamp(stored.sessionId, 94, tenantB), id: `${stored.sessionId}-e2`, parentId: first.id });
  for (const tenantId of [tenantA, tenantB]) {
    await refuses(
      () => access.put({ ...result(stored.sessionId), ownership: { tenantId } }),
      "putToolResult must reject either owner of a session with entries of two owners",
    );
    if ((await access.read({ ...stored, ownership: { tenantId } })) !== undefined) {
      throw new Error("readToolResult must answer undefined to either owner of a session with entries of two owners");
    }
  }
}

function implementsCapability(store: SessionStore, capability: SessionStoreCapability): boolean {
  switch (capability) {
    case "tipCheck":
    case "listSuspended":
      return store[capability] === true;
    case "toolResults":
      return toolResultAccess(store) !== undefined;
    default:
      return typeof store[capability] === "function";
  }
}

function unclaimed(capability: SessionStoreCapability, method: string): string {
  return `a store without ${capability} must answer agent.sessions.${method}() with UnsupportedStoreCapabilityError`;
}

/** The last `package_state` value for a `{ package, key }`, as the package-state reader resolves it. */
function readLatestPackageState(
  entries: readonly SessionEntry[],
  pkg: string,
  key: string,
): { readonly found: boolean; readonly value: unknown } {
  let found = false;
  let value: unknown;
  for (const entry of entries) {
    if (entry.kind !== "package_state") continue;
    const data = entry.data as
      | { readonly package?: unknown; readonly key?: unknown; readonly value?: unknown; readonly op?: unknown }
      | undefined;
    if (data?.package !== pkg || data.key !== key || data.op === "append") continue;
    found = true;
    value = data.value;
  }
  return { found, value };
}

/** The `op: "append"` records for one package and key, in branch order. */
function readPackageStateLog(entries: readonly SessionEntry[], pkg: string, key: string): unknown[] {
  const log: unknown[] = [];
  for (const entry of entries) {
    if (entry.kind !== "package_state") continue;
    const data = entry.data as
      | { readonly package?: unknown; readonly key?: unknown; readonly value?: unknown; readonly op?: unknown }
      | undefined;
    if (data?.package !== pkg || data.key !== key || data.op !== "append") continue;
    log.push(data.value);
  }
  return log;
}

async function leg(name: StoreConformanceStep, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    throw new Error(`[${name}] ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function assertIds(entries: readonly SessionEntry[], expected: readonly string[], message: string): void {
  assertChain(
    entries.map((entry) => entry.id),
    expected,
    message,
  );
}

function assertChain(actual: readonly string[], expected: readonly string[], message: string): void {
  if (actual.length !== expected.length || expected.some((id, index) => actual[index] !== id)) {
    throw new Error(`${message}; expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function reject(fn: () => Promise<unknown>, match: RegExp | ((error: unknown) => boolean), message: string): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch (error) {
    threw = true;
    if (match instanceof RegExp) {
      if (!match.test((error as Error).message ?? String(error))) {
        throw new Error(`${message}; error did not match ${match}: ${String(error)}`);
      }
    } else if (!match(error)) {
      throw new Error(`${message}; error did not satisfy predicate: ${String(error)}`);
    }
  }
  if (!threw) throw new Error(message);
}

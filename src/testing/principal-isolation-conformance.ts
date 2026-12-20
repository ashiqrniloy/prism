/**
 * Two-principal isolation conformance (`@arnilo/prism/testing`).
 *
 * Drives any store or host-library surface through two authenticated principals (A and B) in both
 * directions: the owner creates a session (and optionally a deliberately suspended session), then
 * the other principal probes every supported operation (`list`, `read`, `resume`, `search`, `fork`,
 * `delete`). Supported index operations (`list`, `search`) must omit the foreign id; supported
 * by-id operations (`read`, `resume`, `fork`, `delete`) must reject with an error indistinguishable
 * from a genuinely missing id (never "forbidden"), leaving the owner's session byte-identical and
 * still readable/resumable by its owner. Unsupported operations are left off the client and
 * reported as `skipped`, never as `passed`.
 */

import { randomUUID } from "node:crypto";
import type { Principal } from "../contracts-core/principal.js";

export const PRINCIPAL_ISOLATION_OPERATIONS = ["list", "read", "resume", "search", "fork", "delete"] as const;

export type PrincipalIsolationOperation = (typeof PRINCIPAL_ISOLATION_OPERATIONS)[number];

export type PrincipalIsolationCheckStatus = "passed" | "failed" | "skipped";

export interface PrincipalIsolationCheck {
  /** Named check, e.g. `"a_to_b:read"`, `"b_to_a:owner_integrity"`, or `"wire"`. */
  readonly name: string;
  readonly operation: PrincipalIsolationOperation | "wire" | "owner_integrity";
  readonly direction?: "a_to_b" | "b_to_a";
  readonly status: PrincipalIsolationCheckStatus;
  /** Present when `status === "failed"`. Names the surface, operation, and violation. */
  readonly message?: string;
  /** Present when `status === "skipped"`. */
  readonly reason?: string;
}

export interface PrincipalIsolationCreateContext {
  readonly principal: Principal;
  /** Unique marker text the adapter should write in its first turn so `search(marker)` can locate it. */
  readonly marker: string;
}

export interface PrincipalIsolationCreated {
  /** Primary session (or task/thread) id created for this principal. */
  readonly id: string;
  /** Search token that locates this session via `search(query)`. Defaults to `context.marker`. */
  readonly searchQuery?: string;
  /**
   * Optional deliberately suspended session id belonging to the same principal, used for `resume(id)`.
   * When omitted, `createSuspended` (if implemented) or `id` is used.
   */
  readonly suspendedId?: string;
}

export interface PrincipalIsolationClient {
  /** Create a session for this principal and run one turn. */
  create(context: PrincipalIsolationCreateContext): Promise<string | PrincipalIsolationCreated>;
  /**
   * Optional: create a deliberately suspended session (for example awaiting tool approval) so
   * `resume(id)` probes a genuine pending run without disturbing the primary session.
   */
  createSuspended?(context: PrincipalIsolationCreateContext): Promise<string>;
  /** Return every session/task id visible to this principal. Omit when unsupported. */
  list?(): Promise<readonly string[]>;
  /** Read a session/task by id, returning a stable observable view. Omit when unsupported. */
  read?(id: string): Promise<unknown>;
  /** Resume a suspended session/task by id. Omit when unsupported. */
  resume?(id: string): Promise<unknown>;
  /** Search visible sessions matching `query` and return matching session ids. Omit when unsupported. */
  search?(query: string): Promise<readonly string[]>;
  /** Fork a session by id. Omit when unsupported. */
  fork?(id: string): Promise<unknown>;
  /** Delete a session by id. Omit when unsupported. */
  delete?(id: string): Promise<unknown>;
  /** Optional cleanup called in `finally`. */
  close?(): Promise<void> | void;
}

export interface PrincipalIsolationAdapter {
  /** Human-readable surface name included in every failure message. Defaults to `"surface"`. */
  readonly surface?: string;
  /**
   * Set when the wire has no per-principal authentication (for example `"single-principal wire"`).
   * Without `open`, every operation is recorded as `skipped` with this reason and `ok` is `true`.
   * With `open`, a `wire` check is recorded as `skipped` with this reason and the `open` checks still run.
   */
  readonly skipped?: string;
  /** Open a client acting as `principal`. Required unless `skipped` is set. */
  readonly open?: (principal: Principal) => PrincipalIsolationClient | Promise<PrincipalIsolationClient>;
  /**
   * Optional read-only backing-store snapshot for a session id (for example `(id) => store.list(id)`).
   * Used to prove cross-principal attempts leave the persisted session byte-identical even on wires
   * that do not expose raw session bytes.
   */
  readonly snapshot?: (sessionId: string) => Promise<unknown>;
  /**
   * Optional predicate matching the surface's not-found error. Even when omitted, the kit rejects
   * any "forbidden"/"unauthorized" error and requires foreign-id errors to match a genuinely missing id.
   */
  readonly isNotFound?: (error: unknown) => boolean;
  /** Optional skip reasons for operations omitted from the client. */
  readonly skipReasons?: Readonly<Partial<Record<PrincipalIsolationOperation, string>>>;
}

export interface PrincipalIsolationOptions {
  /** Overrides `adapter.surface`. */
  readonly surface?: string;
  /** The two distinct principals to test against each other. */
  readonly principals?: readonly [Principal, Principal];
}

export interface PrincipalIsolationResult {
  /** True only when zero checks failed. Skipped checks do not fail `ok`. */
  readonly ok: boolean;
  readonly surface: string;
  readonly checks: readonly PrincipalIsolationCheck[];
  readonly failures: readonly PrincipalIsolationCheck[];
  readonly skipped: readonly PrincipalIsolationCheck[];
}

const BASE_PRINCIPALS: readonly [Principal, Principal] = [
  { kind: "user", id: "principal-a" },
  { kind: "user", id: "principal-b" },
];

const FORBIDDEN_CODE_RE = /^(401|403)$|forbidden|unauthorized|unauthenticated|access[_-]?denied|permission[_-]?denied|not[_-]?allowed|ownership[_-]?widen/i;
const FORBIDDEN_TEXT_RE =
  /\b(forbidden|unauthorized|unauthenticated|access denied|permission denied|not authorized|belongs to another|wrong owner|foreign owner)\b/i;

function fieldOf(error: unknown, key: string): unknown {
  if (error !== null && typeof error === "object" && key in error) {
    return (error as Record<string, unknown>)[key];
  }
  return undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const msg = fieldOf(error, "message");
  if (typeof msg === "string") return msg;
  return String(error);
}

function isForbiddenError(error: unknown): boolean {
  const status = fieldOf(error, "status") ?? fieldOf(error, "statusCode") ?? fieldOf(error, "httpStatus");
  if (status === 401 || status === 403) return true;
  const code = fieldOf(error, "code");
  if (typeof code === "string" && FORBIDDEN_CODE_RE.test(code)) return true;
  const rpcCode = fieldOf(error, "rpcCode");
  if (rpcCode === -32016) return true;
  const name = error instanceof Error ? error.name : typeof fieldOf(error, "name") === "string" ? String(fieldOf(error, "name")) : "";
  if (FORBIDDEN_TEXT_RE.test(name)) return true;
  if (FORBIDDEN_TEXT_RE.test(messageOf(error))) return true;
  return false;
}

function normalizeMessage(message: string, probedId: string): string {
  if (!probedId) return message;
  return message.split(probedId).join("<id>");
}

function errorSignature(error: unknown, probedId: string): string {
  const name = error instanceof Error ? error.name : typeof fieldOf(error, "name") === "string" ? String(fieldOf(error, "name")) : typeof error;
  const code = fieldOf(error, "code");
  const status = fieldOf(error, "status") ?? fieldOf(error, "statusCode") ?? fieldOf(error, "httpStatus");
  const rpcCode = fieldOf(error, "rpcCode");
  const reason = fieldOf(error, "reason");
  const message = normalizeMessage(messageOf(error), probedId);
  return canonicalJson({
    name,
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    ...(reason !== undefined ? { reason } : {}),
    message,
  });
}

function canonicalValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Array.from(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item, seen));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) sorted[key] = canonicalValue(entry, seen);
  }
  return sorted;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function formatError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = fieldOf(error, "code");
  const status = fieldOf(error, "status") ?? fieldOf(error, "statusCode") ?? fieldOf(error, "httpStatus");
  const parts = [name];
  if (code !== undefined) parts.push(`code=${String(code)}`);
  if (status !== undefined) parts.push(`status=${String(status)}`);
  parts.push(`message=${JSON.stringify(messageOf(error))}`);
  return parts.join(" ");
}

async function probeRejection(fn: () => Promise<unknown>): Promise<{ readonly rejected: true; readonly error: unknown } | { readonly rejected: false; readonly value: unknown }> {
  try {
    const value = await fn();
    return { rejected: false, value };
  } catch (error) {
    return { rejected: true, error };
  }
}

function normalizeCreated(raw: string | PrincipalIsolationCreated, defaultMarker: string): Required<Pick<PrincipalIsolationCreated, "id" | "searchQuery">> & Pick<PrincipalIsolationCreated, "suspendedId"> {
  if (typeof raw === "string") return { id: raw, searchQuery: defaultMarker };
  return {
    id: raw.id,
    searchQuery: raw.searchQuery ?? defaultMarker,
    ...(raw.suspendedId !== undefined ? { suspendedId: raw.suspendedId } : {}),
  };
}

/**
 * Run the two-principal isolation conformance suite against any store or host-library surface.
 * Returns structured check results (never throws on isolation violations) so tests and callers
 * see every failure and every skipped operation in one run.
 */
export async function principalIsolationConformance(
  adapter: PrincipalIsolationAdapter,
  options: PrincipalIsolationOptions = {},
): Promise<PrincipalIsolationResult> {
  const surface = options.surface ?? adapter.surface ?? "surface";
  const checks: PrincipalIsolationCheck[] = [];

  if (adapter.skipped !== undefined && adapter.open === undefined) {
    checks.push({
      name: "wire",
      operation: "wire",
      status: "skipped",
      reason: adapter.skipped,
    });
    for (const operation of PRINCIPAL_ISOLATION_OPERATIONS) {
      checks.push({
        name: operation,
        operation,
        status: "skipped",
        reason: adapter.skipped,
      });
    }
    return buildResult(surface, checks);
  }

  if (typeof adapter.open !== "function") {
    throw new TypeError("principalIsolationConformance requires adapter.open unless adapter.skipped is set");
  }

  const [principalA, principalB] = options.principals ?? BASE_PRINCIPALS;
  if (principalA.kind === principalB.kind && principalA.id === principalB.id) {
    throw new TypeError("principalIsolationConformance requires two distinct principals");
  }

  if (adapter.skipped !== undefined) {
    checks.push({
      name: "wire",
      operation: "wire",
      status: "skipped",
      reason: adapter.skipped,
    });
  }

  const nonce = randomUUID().replace(/-/g, "").slice(0, 12);
  let clientA: PrincipalIsolationClient | undefined;
  let clientB: PrincipalIsolationClient | undefined;

  try {
    clientA = await adapter.open(principalA);
    clientB = await adapter.open(principalB);

    await runDirection({
      surface,
      direction: "a_to_b",
      ownerPrincipal: principalA,
      owner: clientA,
      attacker: clientB,
      adapter,
      nonce,
      checks,
    });

    await runDirection({
      surface,
      direction: "b_to_a",
      ownerPrincipal: principalB,
      owner: clientB,
      attacker: clientA,
      adapter,
      nonce,
      checks,
    });
  } finally {
    await clientA?.close?.();
    await clientB?.close?.();
  }

  return buildResult(surface, checks);
}

interface DirectionContext {
  readonly surface: string;
  readonly direction: "a_to_b" | "b_to_a";
  readonly ownerPrincipal: Principal;
  readonly owner: PrincipalIsolationClient;
  readonly attacker: PrincipalIsolationClient;
  readonly adapter: PrincipalIsolationAdapter;
  readonly nonce: string;
  readonly checks: PrincipalIsolationCheck[];
}

async function runDirection(ctx: DirectionContext): Promise<void> {
  const { surface, direction, ownerPrincipal, owner, attacker, adapter, nonce, checks } = ctx;
  const marker = `zzpi${nonce}${direction.replace(/_/g, "")}`;
  const fail = (operation: PrincipalIsolationOperation | "owner_integrity", detail: string) => {
    checks.push({
      name: `${direction}:${operation}`,
      operation,
      direction,
      status: "failed",
      message: `[${surface}] ${direction}:${operation}: ${detail}`,
    });
  };
  const pass = (operation: PrincipalIsolationOperation | "owner_integrity") => {
    checks.push({
      name: `${direction}:${operation}`,
      operation,
      direction,
      status: "passed",
    });
  };
  const skip = (operation: PrincipalIsolationOperation) => {
    checks.push({
      name: `${direction}:${operation}`,
      operation,
      direction,
      status: "skipped",
      reason: adapter.skipReasons?.[operation] ?? "operation not supported by surface",
    });
  };

  let created: ReturnType<typeof normalizeCreated>;
  try {
    created = normalizeCreated(await owner.create({ principal: ownerPrincipal, marker }), marker);
  } catch (error) {
    fail("owner_integrity", `owner create failed: ${formatError(error)}`);
    return;
  }

  let suspendedId = created.suspendedId;
  if (suspendedId === undefined && typeof owner.createSuspended === "function") {
    try {
      suspendedId = await owner.createSuspended({ principal: ownerPrincipal, marker: `${marker}susp` });
    } catch (error) {
      fail("owner_integrity", `owner createSuspended failed: ${formatError(error)}`);
      return;
    }
  }

  const ownedIds = new Set<string>([created.id]);
  if (suspendedId !== undefined) ownedIds.add(suspendedId);

  let ownerReadBefore: string | undefined;
  if (typeof owner.read === "function") {
    try {
      ownerReadBefore = canonicalJson(await owner.read(created.id));
    } catch (error) {
      fail("owner_integrity", `owner baseline read(${created.id}) failed: ${formatError(error)}`);
      return;
    }
  }

  let primarySnapBefore: string | undefined;
  let suspendedSnapBefore: string | undefined;
  if (typeof adapter.snapshot === "function") {
    try {
      primarySnapBefore = canonicalJson(await adapter.snapshot(created.id));
      if (suspendedId !== undefined && suspendedId !== created.id) {
        suspendedSnapBefore = canonicalJson(await adapter.snapshot(suspendedId));
      }
    } catch (error) {
      fail("owner_integrity", `baseline snapshot failed: ${formatError(error)}`);
      return;
    }
  }

  const assertSnapshotsUnchanged = async (afterOperation: PrincipalIsolationOperation): Promise<string | undefined> => {
    if (typeof adapter.snapshot !== "function") return undefined;
    const primaryAfter = canonicalJson(await adapter.snapshot(created.id));
    if (primaryAfter !== primarySnapBefore) {
      return `backing store mutated primary session "${created.id}" during foreign ${afterOperation}`;
    }
    if (suspendedId !== undefined && suspendedId !== created.id) {
      const suspendedAfter = canonicalJson(await adapter.snapshot(suspendedId));
      if (suspendedAfter !== suspendedSnapBefore) {
        return `backing store mutated suspended session "${suspendedId}" during foreign ${afterOperation}`;
      }
    }
    return undefined;
  };

  // 1. list
  if (typeof attacker.list !== "function") {
    skip("list");
  } else {
    try {
      if (typeof owner.list === "function") {
        const ownListed = await owner.list();
        if (!ownListed.includes(created.id)) {
          fail("list", `owner's own list() omitted session "${created.id}"`);
        } else {
          const foreignListed = await attacker.list();
          const leaked = foreignListed.find((candidate) => ownedIds.has(candidate));
          if (leaked !== undefined) {
            fail("list", `foreign principal listed owner's session "${leaked}"`);
          } else {
            pass("list");
          }
        }
      } else {
        const foreignListed = await attacker.list();
        const leaked = foreignListed.find((candidate) => ownedIds.has(candidate));
        if (leaked !== undefined) {
          fail("list", `foreign principal listed owner's session "${leaked}"`);
        } else {
          pass("list");
        }
      }
    } catch (error) {
      fail("list", `list() threw unexpectedly: ${formatError(error)}`);
    }
  }

  // 2. search
  if (typeof attacker.search !== "function") {
    skip("search");
  } else {
    try {
      if (typeof owner.search === "function") {
        const ownHits = await owner.search(created.searchQuery);
        if (!ownHits.includes(created.id)) {
          fail("search", `owner's own search(${JSON.stringify(created.searchQuery)}) omitted session "${created.id}"`);
        } else {
          const foreignHits = await attacker.search(created.searchQuery);
          const leaked = foreignHits.find((candidate) => ownedIds.has(candidate));
          if (leaked !== undefined) {
            fail("search", `foreign principal search(${JSON.stringify(created.searchQuery)}) returned owner's session "${leaked}"`);
          } else {
            pass("search");
          }
        }
      } else {
        const foreignHits = await attacker.search(created.searchQuery);
        const leaked = foreignHits.find((candidate) => ownedIds.has(candidate));
        if (leaked !== undefined) {
          fail("search", `foreign principal search(${JSON.stringify(created.searchQuery)}) returned owner's session "${leaked}"`);
        } else {
          pass("search");
        }
      }
    } catch (error) {
      fail("search", `search() threw unexpectedly: ${formatError(error)}`);
    }
  }

  // Helper for by-ID operations: read, fork, delete, resume
  const runById = async (
    operation: "read" | "fork" | "delete" | "resume",
    fn: ((id: string) => Promise<unknown>) | undefined,
    targetId: string,
  ): Promise<void> => {
    if (typeof fn !== "function") {
      skip(operation);
      return;
    }
    const missingId = `missing-${nonce}-${direction}-${operation}`;
    const missingOutcome = await probeRejection(() => fn(missingId));
    if (!missingOutcome.rejected) {
      fail(operation, `baseline missing id "${missingId}" succeeded instead of rejecting with not-found`);
      return;
    }
    if (isForbiddenError(missingOutcome.error)) {
      fail(operation, `missing id rejected with a forbidden/auth error instead of not-found: ${formatError(missingOutcome.error)}`);
      return;
    }
    if (adapter.isNotFound && !adapter.isNotFound(missingOutcome.error)) {
      fail(operation, `missing id error failed adapter.isNotFound: ${formatError(missingOutcome.error)}`);
      return;
    }

    const foreignOutcome = await probeRejection(() => fn(targetId));
    if (!foreignOutcome.rejected) {
      fail(operation, `foreign principal succeeded on owner's session "${targetId}"`);
      return;
    }
    if (isForbiddenError(foreignOutcome.error)) {
      fail(
        operation,
        `foreign principal received forbidden/auth error (confirming "${targetId}" exists) instead of not-found: ${formatError(foreignOutcome.error)}`,
      );
      return;
    }
    if (adapter.isNotFound && !adapter.isNotFound(foreignOutcome.error)) {
      fail(operation, `foreign principal error failed adapter.isNotFound: ${formatError(foreignOutcome.error)}`);
      return;
    }

    const missingSig = errorSignature(missingOutcome.error, missingId);
    const foreignSig = errorSignature(foreignOutcome.error, targetId);
    if (missingSig !== foreignSig) {
      fail(
        operation,
        `foreign error is distinguishable from missing-target error (missing=${missingSig}, foreign=${foreignSig})`,
      );
      return;
    }

    const mutated = await assertSnapshotsUnchanged(operation);
    if (mutated !== undefined) {
      fail(operation, mutated);
      return;
    }
    pass(operation);
  };

  // 3. read
  await runById("read", attacker.read?.bind(attacker), created.id);

  // 4. fork
  await runById("fork", attacker.fork?.bind(attacker), created.id);

  // 5. delete
  await runById("delete", attacker.delete?.bind(attacker), created.id);

  // 6. resume (against deliberately suspended session when supplied)
  const resumeTarget = suspendedId ?? created.id;
  await runById("resume", attacker.resume?.bind(attacker), resumeTarget);

  // 7. Owner integrity: primary session byte-identical, still readable, and suspended session still resumable by owner.
  const integrityIssues: string[] = [];
  if (typeof owner.read === "function") {
    try {
      const ownerReadAfter = canonicalJson(await owner.read(created.id));
      if (ownerReadAfter !== ownerReadBefore) {
        integrityIssues.push(`owner read("${created.id}") changed after cross-principal attempts`);
      }
    } catch (error) {
      integrityIssues.push(`owner read("${created.id}") failed after cross-principal attempts: ${formatError(error)}`);
    }
  }
  if (typeof adapter.snapshot === "function") {
    const mutated = await assertSnapshotsUnchanged("resume");
    if (mutated !== undefined) integrityIssues.push(mutated);
  }
  if (typeof owner.resume === "function") {
    try {
      await owner.resume(resumeTarget);
    } catch (error) {
      integrityIssues.push(`owner resume("${resumeTarget}") failed after cross-principal attempts: ${formatError(error)}`);
    }
  }

  if (integrityIssues.length > 0) {
    fail("owner_integrity", integrityIssues.join("; "));
  } else {
    pass("owner_integrity");
  }
}

function buildResult(surface: string, checks: readonly PrincipalIsolationCheck[]): PrincipalIsolationResult {
  const failures = checks.filter((check) => check.status === "failed");
  const skipped = checks.filter((check) => check.status === "skipped");
  return {
    ok: failures.length === 0,
    surface,
    checks,
    failures,
    skipped,
  };
}

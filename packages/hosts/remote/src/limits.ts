import { RemoteError } from "./errors.js";

/** Defaults. The host sets each (`limits`); its value is the cap (plan 239 Task 5). */
export const REMOTE_LIMITS = {
  maxFrameBytes: 1024 * 1024,
  maxConnections: 64,
  keepAliveMs: 15_000,
  maxConcurrentRequests: 16,
  maxPendingRequests: 64,
  maxQueuedEvents: 1_000,
  /** An HTTP event stream whose client reads nothing for this long is closed (plan 262 Task 2). */
  maxStalledMs: 30_000,
  /** A held session handle not running for this long is closed (plan 247 Task 4). */
  idleSessionMs: 900_000,
  /** Handles one principal may hold; at the cap the least recently used idle one is closed, else `sessions.open` fails `overloaded`. */
  maxSessionsPerPrincipal: 32,
  /** Runs, resumes and continues one principal may have active at once; beyond it they answer `busy`. */
  maxActiveRunsPerPrincipal: 4,
  /** How long before a connection's credential expires the server sends `reauth_required` (half the lifetime when it is shorter). */
  reauthNoticeMs: 30_000,
} as const;

/** Smallest `maxFrameBytes` a side may set or announce. */
export const MIN_FRAME_BYTES = 1024;

export type RemoteLimitName = keyof typeof REMOTE_LIMITS;

export type RemoteLimitOptions = { readonly [K in RemoteLimitName]?: number };

export type ResolvedRemoteLimits = { readonly [K in RemoteLimitName]: number };

export function resolveRemoteLimits(options: RemoteLimitOptions = {}): ResolvedRemoteLimits {
  const resolved = {} as Record<RemoteLimitName, number>;
  for (const name of Object.keys(REMOTE_LIMITS) as RemoteLimitName[]) {
    resolved[name] = validate(name, options[name] ?? REMOTE_LIMITS[name]);
  }
  return resolved;
}

function validate(name: RemoteLimitName, value: number): number {
  const minimum = name === "maxFrameBytes" ? MIN_FRAME_BYTES : 1;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RemoteError("limit", `${name} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

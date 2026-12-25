import { A2AConfigError } from "./errors.js";

/** Defaults. The host sets each (`limits`); its value is the cap. Starting point: 0.12's caps. */
export const A2A_LIMITS = {
  /** Bytes of one JSON-RPC request body. */
  maxRequestBytes: 64 * 1024,
  /** Bytes of one non-streaming JSON-RPC response body. */
  maxResponseBytes: 1024 * 1024,
  /** Bytes of one SSE response. */
  maxStreamBytes: 10 * 1024 * 1024,
  /** Frames on one SSE response. */
  maxStreamEvents: 10_000,
  /** Wall-clock length of one SSE response; the task keeps running and can be resubscribed. */
  maxStreamMs: 120_000,
  /** Idle milliseconds before a served SSE response sends a keep-alive comment. */
  keepAliveMs: 15_000,
  /** Bytes of one SSE frame `connectA2A` accepts; a larger frame fails `a2a_transport`. */
  maxFrameBytes: 1024 * 1024,
  /** Wall-clock length of one task segment (a run or a resume); past it the run is aborted and the task fails. */
  taskTimeoutMs: 120_000,
  /** `TASK_STATE_WORKING` tasks one principal may hold at once. */
  maxConcurrentTasks: 16,
  /** SSE responses (`SendStreamingMessage`, `SubscribeToTask`) following one task at once; past it 429. */
  maxSubscribersPerTask: 8,
  /** Tasks the in-process registry keeps; a new task evicts the same principal's oldest settled one, never another's. */
  maxTasks: 1_024,
  /** Contexts (open sessions) kept at once; the least recently used idle one is closed first. */
  maxContexts: 256,
  /** Parts in one inbound message. */
  maxParts: 32,
  /** Messages a `GetTask` `historyLength` may return. */
  maxHistory: 100,
  /** Push notification configs one task may hold. */
  maxPushConfigsPerTask: 8,
  /** Push requests in flight at once, over all tasks. Above 1, one principal holds at most all but one of them. */
  maxConcurrentPushes: 16,
  /** Notifications of one principal's tasks waiting to be sent or sent again; past it a new one is dropped and logged. */
  maxQueuedPushes: 256,
  /** Attempts per push notification. */
  pushMaxAttempts: 3,
  /** Milliseconds one push attempt may take. */
  pushTimeoutMs: 10_000,
  /** Milliseconds before the second push attempt; the wait doubles for each later one. */
  pushRetryDelayMs: 500,
} as const;

export type A2ALimitName = keyof typeof A2A_LIMITS;
export type A2ALimitOptions = { readonly [K in A2ALimitName]?: number };
export type ResolvedA2ALimits = { readonly [K in A2ALimitName]: number };

export function resolveA2ALimits(options: A2ALimitOptions = {}): ResolvedA2ALimits {
  const resolved = {} as Record<A2ALimitName, number>;
  for (const name of Object.keys(A2A_LIMITS) as A2ALimitName[]) {
    const value = options[name] ?? A2A_LIMITS[name];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new A2AConfigError(`limits.${name} must be a positive safe integer`);
    }
    resolved[name] = value;
  }
  return resolved;
}

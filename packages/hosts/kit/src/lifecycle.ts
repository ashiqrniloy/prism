/** A host's readiness result: callers only learn `ok`, plus the host's own `detail` text. */
export interface HostLifecycleReadyStatus {
  readonly ok: boolean;
  readonly detail?: string;
}

export interface HostLifecycleOptions {
  /** Milliseconds tracked work may finish after drain starts, and again after remaining work is aborted. Default 30,000. */
  readonly drainTimeoutMs?: number;
  /** Optional readiness probe; its detail string is the only extra text `/readyz` exposes. */
  readonly ready?: () => Promise<boolean | HostLifecycleReadyStatus> | boolean | HostLifecycleReadyStatus;
  /** Health route path. Default `/healthz`. */
  readonly healthPath?: string;
  /** Readiness route path. Default `/readyz`. */
  readonly readyPath?: string;
}

export interface HostLifecycleDrainResult {
  /** Tracked work that finished without being aborted while draining. */
  readonly finished: number;
  /** Tracked work aborted after the first drain bound. */
  readonly aborted: number;
}

export interface HostLifecycle {
  /** Tracks one run's settlement promise and how to abort it. One Set insert and delete per run. */
  track(work: Promise<unknown>, abort: () => void): void;
  /** False once `drain()` starts. */
  admit(): boolean;
  readonly draining: boolean;
  /** Refuses new admissions, waits for work, aborts the rest, and waits again. Idempotent. */
  drain(): Promise<HostLifecycleDrainResult>;
  /** Answers `GET /healthz` and `GET /readyz` before host routing; undefined for any other request. */
  respond(request: Request): Response | Promise<Response> | undefined;
}

interface TrackedWork {
  readonly abort: () => void;
  aborted: boolean;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
const HEALTH_PATH = "/healthz";
const READY_PATH = "/readyz";

/**
 * One process-lifecycle object for a host: admission control, tracked in-flight runs, bounded drain and
 * health/readiness responses. Health and readiness do no I/O unless the host's `ready` probe does.
 */
export function createHostLifecycle(options: HostLifecycleOptions = {}): HostLifecycle {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 1) {
    throw new TypeError("drainTimeoutMs must be a positive safe integer");
  }
  const healthPath = pathOption(options.healthPath, HEALTH_PATH, "healthPath");
  const readyPath = pathOption(options.readyPath, READY_PATH, "readyPath");
  if (healthPath === readyPath) throw new TypeError("healthPath and readyPath must differ");
  const ready = options.ready;
  const active = new Set<TrackedWork>();
  const emptyWaiters = new Set<() => void>();
  let draining = false;
  let finished = 0;
  let aborted = 0;
  let drainResult: Promise<HostLifecycleDrainResult> | undefined;

  const settle = (work: TrackedWork) => {
    if (!active.delete(work)) return;
    if (draining && !work.aborted) finished += 1;
    if (active.size === 0) {
      for (const wake of [...emptyWaiters]) wake();
      emptyWaiters.clear();
    }
  };

  const waitForEmpty = (): Promise<boolean> => {
    if (active.size === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const done = (value: boolean) => {
        clearTimeout(timer);
        emptyWaiters.delete(onEmpty);
        resolve(value);
      };
      const onEmpty = () => done(true);
      emptyWaiters.add(onEmpty);
      timer = setTimeout(() => done(false), drainTimeoutMs);
    });
  };

  async function runDrain(): Promise<HostLifecycleDrainResult> {
    draining = true;
    let empty = await waitForEmpty();
    while (empty && active.size > 0) empty = await waitForEmpty();
    if (!empty) {
      const remaining = [...active];
      for (const work of remaining) {
        if (work.aborted) continue;
        work.aborted = true;
        aborted += 1;
        try {
          work.abort();
        } catch {
          // An abort is the host's best effort; every remaining run is still aborted and awaited.
        }
      }
      await waitForEmpty();
    }
    return { finished, aborted };
  }

  function readyResponse(value: boolean | HostLifecycleReadyStatus): Response {
    const ok = typeof value === "boolean" ? value : value?.ok === true;
    const detail = typeof value === "object" && value !== null && typeof value.detail === "string" ? value.detail : undefined;
    if (ok) {
      return Response.json(detail === undefined ? { status: "ok" } : { status: "ok", detail }, {
        headers: { "cache-control": "no-store" },
      });
    }
    return Response.json({ status: "not_ready", detail: detail ?? "not ready" }, { status: 503, headers: { "cache-control": "no-store" } });
  }

  return {
    track(work, abort) {
      const tracked: TrackedWork = { abort, aborted: false };
      active.add(tracked);
      void Promise.resolve(work).then(
        () => settle(tracked),
        () => settle(tracked),
      );
    },
    admit() {
      return !draining;
    },
    get draining() {
      return draining;
    },
    drain() {
      drainResult ??= runDrain();
      return drainResult;
    },
    respond(request) {
      if (request.method !== "GET") return undefined;
      let pathname: string;
      try {
        pathname = new URL(request.url).pathname;
      } catch {
        return undefined;
      }
      if (pathname === healthPath) {
        return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
      }
      if (pathname !== readyPath) return undefined;
      if (draining) {
        return Response.json({ status: "draining", detail: "draining" }, { status: 503, headers: { "cache-control": "no-store" } });
      }
      if (!ready) return readyResponse(true);
      let result: Promise<boolean | HostLifecycleReadyStatus> | boolean | HostLifecycleReadyStatus;
      try {
        result = ready();
      } catch {
        return readyResponse({ ok: false, detail: "ready check failed" });
      }
      if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(result).then(
          (value) => readyResponse(value),
          () => readyResponse({ ok: false, detail: "ready check failed" }),
        );
      }
      return readyResponse(result as boolean | HostLifecycleReadyStatus);
    },
  };
}

function pathOption(value: string | undefined, fallback: string, name: string): string {
  const path = value ?? fallback;
  if (typeof path !== "string" || !path.startsWith("/") || path.length === 1 || path.includes("?") || path.includes("#")) {
    throw new TypeError(`${name} must be an absolute path`);
  }
  return path;
}

import { randomUUID } from "node:crypto";
import { type Logger, MediaContentError } from "@arnilo/prism";
import { type PinnedFetchOptions, pinnedFetch } from "@arnilo/prism/net";
import { delay, ignore } from "@arnilo/prism/util";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { A2A_PROTOCOL_VERSION, TERMINAL_STATES } from "./codec.js";
import { A2AError } from "./errors.js";
import type { ResolvedA2ALimits } from "./limits.js";
import { type A2APushOptions, createPushConfigReader, type PushConfig } from "./push-config.js";
import { A2A_PUSH_SIGNATURE_HEADER, signPush } from "./push-signature.js";
import { type TaskRecord, WorkingCounts } from "./registry.js";
import { snapshot } from "./task-runner.js";

/** How long a finished task's configs can still be read. */
const TERMINAL_GRACE_MS = 5 * 60_000;

export interface PushSender {
  /** Validates a peer's config, and that the signing key resolves, before anything is started for it. */
  prepare(value: unknown): Promise<PushConfig>;
  /** Refuses when the task already holds `maxPushConfigsPerTask`. */
  requireRoom(record: TaskRecord): void;
  /** Sends the task to each of its webhooks. Returns at once; a failure is logged, never thrown. */
  notify(record: TaskRecord): void;
  /** Drops the configs of a task the registry evicted. A delivery already under way goes on. */
  forget(record: TaskRecord): void;
  /** Stops every waiting and running delivery. */
  close(): Promise<void>;
}

export interface PushSenderEnv {
  readonly options: A2APushOptions;
  readonly limits: ResolvedA2ALimits;
  /** Resolves `options.signingKey`. */
  readonly signingKey: () => Promise<string>;
  readonly logger: () => Logger | undefined;
  readonly lifecycle?: HostLifecycle;
  /** Address lookup, for tests. Default: the system resolver. */
  readonly resolver?: PinnedFetchOptions["resolver"];
}

interface Delivery {
  readonly id: string;
  readonly taskId: string;
  readonly body: string;
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly settle: () => void;
}

/** One webhook with a delivery waiting or under way. Its deliveries run one at a time, so states arrive in order. */
interface Lane {
  readonly config: PushConfig;
  readonly principalKey: string;
  waiting?: Delivery;
  /** A delivery is under way: an attempt runs, or the next one waits for its time or for a slot. */
  busy: boolean;
  /** Set while the next attempt waits for a slot; called once it has one. */
  retry?: () => void;
}

/** Delivers signed task snapshots off the task's own path, a bounded number at a time. */
export function createPushSender(env: PushSenderEnv): PushSender {
  const { limits, options } = env;
  const reader = createPushConfigReader(options, limits.pushTimeoutMs, env.resolver);
  const lanes = new Map<PushConfig, Lane>();
  const open = new Set<Delivery>();
  /** Attempts in flight, and deliveries waiting for a first or a further one, per principal. */
  const running = new WorkingCounts();
  const waiting = new WorkingCounts();
  /** One slot is kept from each principal, so a caller with silent webhooks cannot hold them all. */
  const maxPerPrincipal = Math.max(1, limits.maxConcurrentPushes - 1);
  /** Keyed by the configs, not the record: a timer must not keep an evicted task and its artifacts alive. */
  const graceTimers = new Map<TaskRecord["pushConfigs"], ReturnType<typeof setTimeout>>();
  let inFlight = 0;
  let closed = false;
  let key: Promise<string> | undefined;

  function signingKey(): Promise<string> {
    if (!key) {
      key = env.signingKey();
      key.catch(() => {
        key = undefined;
      });
    }
    return key;
  }

  function warn(delivery: Pick<Delivery, "taskId">, config: PushConfig, reason: string): void {
    // Only fixed text and ids: a webhook's path or query may hold a secret.
    try {
      env.logger()?.warn("a2a push notification not delivered", { taskId: delivery.taskId, configId: config.id, reason });
    } catch (error) {
      ignore("a throwing host logger must not break the task that reports its state")(error);
    }
  }

  function newDelivery(record: TaskRecord, body: string): Delivery {
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    return { id: randomUUID(), taskId: record.id, body, controller: new AbortController(), done, settle };
  }

  function bodyOf(record: TaskRecord): string {
    const body = JSON.stringify({ task: snapshot(record) });
    // The receiver still learns the state; it can read a task this large itself.
    return Buffer.byteLength(body) <= limits.maxResponseBytes ? body : JSON.stringify({ task: snapshot(record, undefined, false) });
  }

  function notify(record: TaskRecord): void {
    if (closed || record.pushConfigs.size === 0) return;
    const body = bodyOf(record);
    for (const config of record.pushConfigs.values()) enqueue(record, config, body);
    if (TERMINAL_STATES.has(record.state)) forgetLater(record.pushConfigs);
    pump();
  }

  function forgetLater(configs: TaskRecord["pushConfigs"]): void {
    const timer = setTimeout(() => forgetConfigs(configs), TERMINAL_GRACE_MS);
    timer.unref?.();
    graceTimers.set(configs, timer);
  }

  function forgetConfigs(configs: TaskRecord["pushConfigs"]): void {
    clearTimeout(graceTimers.get(configs));
    graceTimers.delete(configs);
    configs.clear();
  }

  function enqueue(record: TaskRecord, config: PushConfig, body: string): void {
    const lane = lanes.get(config) ?? { config, principalKey: record.principalKey, busy: false };
    if (lane.waiting) {
      // Each body is the whole task, so a newer one takes the place of one that has not been sent.
      finish(lane.waiting);
    } else if (waiting.count(record.principalKey) >= limits.maxQueuedPushes) {
      warn({ taskId: record.id }, config, "queue_full");
      return;
    } else waiting.add(record.principalKey);
    const delivery = newDelivery(record, body);
    lane.waiting = delivery;
    lanes.set(config, lane);
    open.add(delivery);
    env.lifecycle?.track(delivery.done, () => delivery.controller.abort());
  }

  function finish(delivery: Delivery): void {
    open.delete(delivery);
    delivery.settle();
  }

  /** The next lane to serve: the principal with the fewest attempts running goes first, and none passes its share. */
  function nextLane(): Lane | undefined {
    let best: Lane | undefined;
    for (const lane of lanes.values()) {
      if (!lane.retry && (lane.busy || !lane.waiting)) continue;
      const count = running.count(lane.principalKey);
      if (count < maxPerPrincipal && (!best || count < running.count(best.principalKey))) best = lane;
    }
    return best;
  }

  function pump(): void {
    while (inFlight < limits.maxConcurrentPushes) {
      const lane = nextLane();
      if (!lane) return;
      waiting.remove(lane.principalKey);
      running.add(lane.principalKey);
      inFlight += 1;
      const { retry, waiting: delivery } = lane;
      if (retry) {
        lane.retry = undefined;
        retry();
      } else if (delivery) {
        lane.waiting = undefined;
        lane.busy = true;
        void serve(lane, delivery);
      }
    }
  }

  function freeSlot(lane: Lane): void {
    inFlight -= 1;
    running.remove(lane.principalKey);
  }

  /** Gives the slot back for the wait before the next attempt, then takes one again. */
  async function backOff(lane: Lane, ms: number, stop: AbortSignal): Promise<void> {
    freeSlot(lane);
    waiting.add(lane.principalKey);
    pump();
    await delay(ms, stop).catch(ignore("an aborted wait ends the delivery"));
    await new Promise<void>((resolve) => {
      lane.retry = resolve;
      pump();
    });
  }

  /** Runs one delivery; it holds a slot on entry. */
  async function serve(lane: Lane, delivery: Delivery): Promise<void> {
    try {
      const failure = await deliver(lane, delivery);
      if (failure) warn(delivery, lane.config, failure);
    } finally {
      freeSlot(lane);
      lane.busy = false;
      if (!lane.waiting) lanes.delete(lane.config);
      finish(delivery);
      pump();
    }
  }

  /** Every attempt of one delivery. Answers why it failed, or nothing when it arrived or was called off. */
  async function deliver(lane: Lane, delivery: Delivery): Promise<string | undefined> {
    const { config } = lane;
    const stop = AbortSignal.any([config.controller.signal, delivery.controller.signal]);
    let failure = "";
    for (let attempt = 1; attempt <= limits.pushMaxAttempts && !stop.aborted; attempt += 1) {
      const outcome = await attemptOnce(config, delivery, stop);
      if (outcome.ok) return undefined;
      failure = outcome.reason;
      if (!outcome.retry || attempt === limits.pushMaxAttempts) break;
      await backOff(lane, limits.pushRetryDelayMs * 2 ** (attempt - 1), stop);
    }
    if (config.controller.signal.aborted) return undefined;
    return stop.aborted ? "aborted" : failure;
  }

  async function attemptOnce(
    config: PushConfig,
    delivery: Delivery,
    stop: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string; retry: boolean }> {
    try {
      const response = await pinnedFetch(
        config.url,
        {
          method: "POST",
          headers: {
            "content-type": "application/a2a+json",
            "a2a-version": A2A_PROTOCOL_VERSION,
            "x-prism-event-id": delivery.id,
            [A2A_PUSH_SIGNATURE_HEADER]: signPush(delivery.body, await signingKey()),
            ...(config.authorization === undefined ? {} : { authorization: config.authorization }),
            ...(config.token === undefined ? {} : { "x-a2a-notification-token": config.token }),
          },
          body: delivery.body,
          signal: AbortSignal.any([stop, AbortSignal.timeout(limits.pushTimeoutMs)]),
        },
        {
          errorPrefix: "A2A push",
          allowLoopback: options.allowLoopback === true,
          ...(env.resolver ? { resolver: env.resolver } : {}),
        },
      );
      await response.body?.cancel().catch(ignore("only the status of a webhook's answer is used"));
      if (response.ok) return { ok: true };
      return { ok: false, reason: `http_${response.status}`, retry: response.status === 429 || response.status >= 500 };
    } catch (error) {
      if (error instanceof MediaContentError && (error.code === "ssrf_denied" || error.code === "redirect")) {
        return { ok: false, reason: error.code, retry: false };
      }
      return { ok: false, reason: "network", retry: true };
    }
  }

  return {
    async prepare(value) {
      const config = await reader.read(value);
      await signingKey();
      return config;
    },
    requireRoom(record) {
      if (record.pushConfigs.size >= limits.maxPushConfigsPerTask) {
        throw new A2AError("overloaded", "Too many push notification configs for the task", 429);
      }
    },
    notify,
    forget: (record) => forgetConfigs(record.pushConfigs),
    async close() {
      closed = true;
      for (const timer of graceTimers.values()) clearTimeout(timer);
      graceTimers.clear();
      const remaining = [...open];
      for (const delivery of remaining) delivery.controller.abort();
      await Promise.all(remaining.map((delivery) => delivery.done));
    },
  };
}

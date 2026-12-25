import { closedError, overflowError, throwIfEventReadAborted } from "./event-records.js";

/** The subscriber group that every wake reaches. A run's group is named by the store's own wake key, never by this. */
export const EVERY_EVENT_WAKE = "*";

/**
 * The open subscriptions of one event source, grouped by wake key and counted against `maxSubscribers`. A store that
 * hears of appends calls {@link wake}; one that only polls never does, and each subscription wakes on its own timer.
 */
export class EventWakeHub {
  private readonly subscribers = new Map<string, Set<EventWakeSubscription>>();
  private count = 0;
  private isClosed = false;

  constructor(
    private readonly maxSubscribers: number,
    /** Runs when the last subscription ends, not on {@link close}. */
    private readonly onIdle: () => void = () => {},
  ) {}

  get size(): number {
    return this.count;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  assertOpen(): void {
    if (this.isClosed) throw closedError();
  }

  open(key: string, signal?: AbortSignal): EventWakeSubscription {
    this.assertOpen();
    throwIfEventReadAborted(signal);
    if (this.count >= this.maxSubscribers) throw overflowError();
    const subscription = new EventWakeSubscription(signal, () => this.remove(key, subscription));
    let group = this.subscribers.get(key);
    if (!group) {
      group = new Set();
      this.subscribers.set(key, group);
    }
    group.add(subscription);
    this.count += 1;
    return subscription;
  }

  /** Wakes one run's subscribers and those of every event. */
  wake(key: string): void {
    for (const name of [key, EVERY_EVENT_WAKE]) for (const subscriber of this.subscribers.get(name) ?? []) subscriber.notify();
  }

  wakeAll(): void {
    for (const group of this.subscribers.values()) for (const subscriber of group) subscriber.notify();
  }

  /** Ends every subscription with the closed error and refuses new ones. */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    const open = [...this.subscribers.values()].flatMap((group) => [...group]);
    this.subscribers.clear();
    this.count = 0;
    for (const subscriber of open) subscriber.fail(closedError());
  }

  private remove(key: string, subscription: EventWakeSubscription): void {
    const group = this.subscribers.get(key);
    if (!group?.delete(subscription)) return;
    if (group.size === 0) this.subscribers.delete(key);
    this.count -= 1;
    if (this.count === 0) this.onIdle();
  }
}

/** A wake carries no data (the subscriber re-reads from its cursor), so wakes collapse into one pending flag. */
export class EventWakeSubscription implements AsyncIterator<void> {
  private pending = false;
  private waiting: { resolve: (value: IteratorResult<void>) => void; reject: (reason?: unknown) => void } | undefined;
  private failure: unknown;
  private done = false;
  private readonly abort: () => void;

  constructor(
    private readonly signal: AbortSignal | undefined,
    private readonly onFinish: () => void,
  ) {
    this.abort = () => this.fail(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal?.aborted) this.abort();
    else signal?.addEventListener("abort", this.abort, { once: true });
  }

  notify(): void {
    if (this.done) return;
    if (this.waiting) {
      const waiting = this.waiting;
      this.waiting = undefined;
      waiting.resolve({ value: undefined, done: false });
      return;
    }
    this.pending = true;
  }

  fail(error: unknown): void {
    if (this.done) return;
    this.failure = error;
    this.finish();
  }

  /** Throws why the subscription ended. For a consumer that has something to do before it waits again. */
  throwIfEnded(): void {
    if (this.failure !== undefined) throw this.failure;
    if (this.done) throw closedError();
  }

  async next(): Promise<IteratorResult<void>> {
    if (this.failure !== undefined) throw this.failure;
    if (this.done) return { value: undefined, done: true };
    if (this.pending) {
      this.pending = false;
      return { value: undefined, done: false };
    }
    return new Promise<IteratorResult<void>>((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  async return(): Promise<IteratorResult<void>> {
    this.finish();
    return { value: undefined, done: true };
  }

  /**
   * Resolves at the next wake, or after `delay` ms. `keepAlive` lets the timer hold the process open: a source that
   * only polls has no socket to do that, and a waiting consumer would otherwise end with the process.
   */
  async wait(delay: number, keepAlive: boolean): Promise<void> {
    const timer = setTimeout(() => this.notify(), delay);
    if (!keepAlive) timer.unref?.();
    try {
      if ((await this.next()).done) throw closedError();
    } finally {
      clearTimeout(timer);
    }
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    this.signal?.removeEventListener("abort", this.abort);
    this.onFinish();
    const waiting = this.waiting;
    this.waiting = undefined;
    if (this.failure === undefined) waiting?.resolve({ value: undefined, done: true });
    else waiting?.reject(this.failure);
  }
}

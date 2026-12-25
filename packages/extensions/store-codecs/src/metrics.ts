/** Counters of one store method since the store was opened. Times are wall time of the whole call, in milliseconds. */
export interface StoreOperationMetrics {
  readonly count: number;
  /** Calls that failed for any reason, also a conflict, a refused input or an abort. */
  readonly errors: number;
  readonly totalMs: number;
  readonly maxMs: number;
}

/** The connections of one pool at this moment. */
export interface StorePoolMetrics {
  readonly total: number;
  readonly idle: number;
  /** Callers that wait for a free connection. */
  readonly waiting: number;
}

/** What `persistence.metrics()` answers. It holds method names and numbers only: no ids, no SQL, no tenant. */
export interface StoreMetrics {
  /** Absent on SQLite, which has one connection. */
  readonly pool?: StorePoolMetrics;
  /** Only with a read pool. */
  readonly readPool?: StorePoolMetrics;
  /** By method, `append` or `checkpoints.saveCheckpoint`. A method that was never called is absent. */
  readonly queries: Readonly<Record<string, StoreOperationMetrics>>;
}

/**
 * Counts the calls of a store's methods and of the methods of its companion stores (`events`, `leases`, …).
 *
 * `wrap` returns a store with the same members: a method that answers at once still does, an absent method stays
 * absent, and flags and nested values are copied, because the kernel reads capabilities from them. Calls inside the
 * store are not counted twice. `close` and methods that answer an iterable (`events.subscribe`, `events.tail`) are not
 * counted: they have no duration.
 */
export function createStoreCallCounter(): {
  wrap<T extends object>(store: T): T;
  read(): Record<string, StoreOperationMetrics>;
} {
  const counters = new Map<string, { count: number; errors: number; totalMs: number; maxMs: number }>();

  function record(operation: string, startedAt: number, failed: boolean): void {
    const ms = performance.now() - startedAt;
    let counter = counters.get(operation);
    if (!counter) {
      counter = { count: 0, errors: 0, totalMs: 0, maxMs: 0 };
      counters.set(operation, counter);
    }
    counter.count += 1;
    if (failed) counter.errors += 1;
    counter.totalMs += ms;
    if (ms > counter.maxMs) counter.maxMs = ms;
  }

  function counted(operation: string, owner: object, method: (...args: unknown[]) => unknown) {
    const call = (...args: unknown[]): unknown => {
      const startedAt = performance.now();
      let result: unknown;
      try {
        result = method.apply(owner, args);
      } catch (error) {
        record(operation, startedAt, true);
        throw error;
      }
      if (result instanceof Promise) {
        // The caller gets the store's own promise; this branch only counts, and it handles the rejection it sees.
        result.then(
          () => record(operation, startedAt, false),
          () => record(operation, startedAt, true),
        );
      } else if (!(typeof result === "object" && result !== null && Symbol.asyncIterator in result)) {
        record(operation, startedAt, false);
      }
      return result;
    };
    // The declared parameters stay visible, as on the method itself.
    return Object.defineProperties(call, { name: { value: method.name }, length: { value: method.length } });
  }

  function wrapMembers<T extends object>(store: T, prefix: string): T {
    return Object.fromEntries(
      Object.entries(store).map(([name, value]) => {
        if (typeof value === "function") return [name, name === "close" ? value : counted(prefix + name, store, value)];
        const companion = prefix === "" && typeof value === "object" && value !== null;
        return [name, companion ? wrapMembers(value, `${name}.`) : value];
      }),
    ) as T;
  }

  return {
    wrap: (store) => wrapMembers(store, ""),
    read: () => Object.fromEntries([...counters].map(([operation, counter]) => [operation, { ...counter }])),
  };
}

/** Counters behind `budgets`: the store contract a host implements, and the in-memory store. */

/** What was charged to one budget, for one tenant, account or user, in one window. */
export interface GovernanceBudgetCounters {
  /** In the budget's currency. Stays 0 for a budget without `maxCost`. */
  readonly cost: number;
  readonly tokens: number;
  readonly runs: number;
  /** Model calls that had no usable price. */
  readonly unpriced: number;
}

/** What to add. Every value is a finite number of at least 0; an omitted counter does not change. */
export type GovernanceBudgetDelta = Partial<GovernanceBudgetCounters>;

/** Epoch milliseconds; `end` is exclusive. */
export interface GovernanceBudgetWindow {
  readonly start: number;
  readonly end: number;
}

/**
 * The `governance.budgets` service. A key is opaque text that already names the budget, the scope and the
 * window, so a new window is a new key and nothing is ever reset. A rejected call denies the request.
 */
export interface GovernanceBudgetStore {
  /** The counters of a key, or `undefined` when nothing was added to it. */
  get(key: string): Promise<GovernanceBudgetCounters | undefined>;
  /** Adds in one atomic step per key and returns the counters after this add. The key may be dropped once `window.end` has passed. */
  add(key: string, delta: GovernanceBudgetDelta, options: { readonly window: GovernanceBudgetWindow }): Promise<GovernanceBudgetCounters>;
}

const EMPTY: GovernanceBudgetCounters = Object.freeze({ cost: 0, tokens: 0, runs: 0, unpriced: 0 });
const COUNTERS = ["cost", "tokens", "runs", "unpriced"] as const;

/** `delta` on top of `base`. */
export function addBudgetDelta(base: GovernanceBudgetCounters | undefined, delta: GovernanceBudgetDelta): GovernanceBudgetCounters {
  const next = { ...(base ?? EMPTY) };
  for (const name of COUNTERS) {
    const value = delta[name];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0) throw new RangeError(`governance budget ${name} must be a finite number of at least 0`);
    next[name] += value;
  }
  return Object.freeze(next);
}

/** Counters in this process, gone with it. Pass one store to several agents to let them share budgets. */
export function createMemoryGovernanceBudgetStore(): GovernanceBudgetStore {
  const rows = new Map<string, { readonly end: number; readonly counters: GovernanceBudgetCounters }>();
  let nextEnd = Number.POSITIVE_INFINITY;

  /** Drops ended windows. Scans only when at least one has ended. */
  const prune = (now: number): void => {
    if (now < nextEnd) return;
    nextEnd = Number.POSITIVE_INFINITY;
    for (const [key, row] of rows) {
      if (row.end <= now) rows.delete(key);
      else nextEnd = Math.min(nextEnd, row.end);
    }
  };

  return {
    async get(key) {
      return rows.get(key)?.counters;
    },
    async add(key, delta, { window }) {
      const counters = addBudgetDelta(rows.get(key)?.counters, delta);
      prune(Date.now());
      rows.set(key, { end: window.end, counters });
      nextEnd = Math.min(nextEnd, window.end);
      return counters;
    },
  };
}

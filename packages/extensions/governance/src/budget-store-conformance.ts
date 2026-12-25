import type { GovernanceBudgetCounters, GovernanceBudgetStore } from "./budget-store.js";

export type GovernanceBudgetStoreFactory = () => GovernanceBudgetStore | Promise<GovernanceBudgetStore>;

const HOUR = 3_600_000;
const PARALLEL_ADDS = 50;

function check(condition: boolean, problem: string): asserts condition {
  if (!condition) throw new Error(`governance budget store: ${problem}`);
}

function checkCounters(actual: GovernanceBudgetCounters | undefined, expected: GovernanceBudgetCounters, where: string): void {
  check(actual !== undefined, `${where} has no counters`);
  // A SQL store may hold the cost as a double or a decimal.
  check(Math.abs(actual.cost - expected.cost) < 1e-9, `${where} has the wrong cost`);
  for (const name of ["tokens", "runs", "unpriced"] as const) check(actual[name] === expected[name], `${where} has the wrong ${name}`);
}

/**
 * The behavior every `GovernanceBudgetStore` must have. Needs no test runner: it throws on the first
 * failure. Run it against a real database, because the atomic add is what budgets rely on. It writes
 * keys that start with `conformance:` and removes nothing.
 */
export async function governanceBudgetStoreConformance(factory: GovernanceBudgetStoreFactory): Promise<void> {
  const store = await factory();
  const start = Math.floor(Date.now() / HOUR) * HOUR;
  // Ends an hour from now or later, so the store may not drop the keys while the check runs.
  const options = { window: { start, end: start + 2 * HOUR } };
  const prefix = `conformance:${crypto.randomUUID()}`;
  const [a, b, shared] = [`${prefix}:a`, `${prefix}:b`, `${prefix}:shared`];

  check((await store.get(a)) === undefined, "an unknown key must be undefined");

  checkCounters(await store.add(a, { cost: 0.1, tokens: 10 }, options), { cost: 0.1, tokens: 10, runs: 0, unpriced: 0 }, "the first add");
  const total = { cost: 0.3, tokens: 10, runs: 1, unpriced: 2 };
  checkCounters(await store.add(a, { cost: 0.2, runs: 1, unpriced: 2 }, options), total, "an add that omits tokens");
  checkCounters(await store.get(a), total, "a read after two adds");
  check((await store.get(b)) === undefined, "keys must be independent");

  const results = await Promise.all(Array.from({ length: PARALLEL_ADDS }, () => store.add(shared, { runs: 1, tokens: 3 }, options)));
  check(
    new Set(results.map((row) => row.runs)).size === PARALLEL_ADDS,
    "each parallel add must return the counters right after itself, so no two may return the same count",
  );
  checkCounters(
    await store.get(shared),
    { cost: 0, tokens: 3 * PARALLEL_ADDS, runs: PARALLEL_ADDS, unpriced: 0 },
    "a key with parallel adds",
  );

  for (const cost of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    let rejected = false;
    try {
      await store.add(a, { cost }, options);
    } catch {
      rejected = true;
    }
    check(rejected, `an add of ${cost} must be rejected`);
  }
  checkCounters(await store.get(a), total, "a read after rejected adds");
}

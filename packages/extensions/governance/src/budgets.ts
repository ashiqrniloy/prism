/**
 * `budgets`: spend and run caps per tenant, account or user. A request is refused in `model.request`
 * when its budget is spent, and usage is charged from the two events that report one model call each:
 * `turn.completed` and the kernel's `model.call` package event. `run.completed` sums both, so charging
 * it too would count everything twice.
 */
import type { HookContext, HookRejection, ModelRequestTransformResult, OwnershipScope, PackageAPI, Usage } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import {
  addBudgetDelta,
  type GovernanceBudgetCounters,
  type GovernanceBudgetDelta,
  type GovernanceBudgetStore,
  type GovernanceBudgetWindow,
} from "./budget-store.js";
import type { GovernanceBudget, GovernanceBudgetPeriod, GovernanceConfig } from "./config.js";

/** The service that holds shared counters. */
export const GOVERNANCE_BUDGETS_SERVICE = "governance.budgets";

export const GOVERNANCE_BUDGET_CODE = "ERR_PRISM_GOVERNANCE_BUDGET";

/** Runs after hooks that change the request's model or refuse the run. */
const LAST = { id: "budgets", priority: -1_000_000 } as const;

/** How long one check, or the save of one charge, waits for the store. A store that hangs must not hold a run or a dispose. */
const STORE_TIMEOUT_MS = 5_000;

/** `work`, or a rejection once it took {@link STORE_TIMEOUT_MS} or `signal` aborted. */
function bounded<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
    };
    const aborted = (): void => {
      stop();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      stop();
      reject(new Error("the budget store did not answer in time"));
    }, STORE_TIMEOUT_MS);
    work.finally(stop).then(resolve, reject);
    if (signal?.aborted) aborted();
    else signal?.addEventListener("abort", aborted, { once: true });
  });
}

const PERIOD_LENGTH = { hour: 3_600_000, day: 86_400_000 } as const;

/** `unpriced`: a model call in this window had no price. `unavailable`: the store did not answer. */
export type GovernanceBudgetProblem = "spent" | "unpriced" | "unavailable";

/** Why a budget refused a request. Its message is the refusal's text; it never says how much was spent. */
export class GovernanceBudgetError extends Error {
  readonly code = GOVERNANCE_BUDGET_CODE;
  constructor(
    readonly budgetId: string,
    /** ISO time at which the next window starts. */
    readonly windowEnd: string,
    problem: GovernanceBudgetProblem = "spent",
  ) {
    super(
      problem === "unavailable"
        ? `${GOVERNANCE_BUDGET_CODE}: budget ${budgetId} cannot be checked: its store failed`
        : `${GOVERNANCE_BUDGET_CODE}: budget ${budgetId} is spent until ${windowEnd}${problem === "unpriced" ? ": a model call had no price" : ""}`,
    );
    this.name = "GovernanceBudgetError";
  }
}

/** The window that holds `now`. Calendar windows are UTC; a fixed length counts from the epoch, so every process agrees. */
export function budgetWindow(period: GovernanceBudgetPeriod, now: number): GovernanceBudgetWindow {
  if (period === "month") {
    const date = new Date(now);
    const [year, month] = [date.getUTCFullYear(), date.getUTCMonth()];
    return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
  }
  const length = typeof period === "string" ? PERIOD_LENGTH[period] : period.ms;
  const start = Math.floor(now / length) * length;
  return { start, end: start + length };
}

/** One counter key. JSON keeps a missing part (`null`) apart from any real id, and ids apart from each other. */
function budgetKey(budget: GovernanceBudget, scope: OwnershipScope | undefined, window: GovernanceBudgetWindow): string {
  return JSON.stringify([
    "v1",
    budget.id,
    budget.scope,
    scope?.tenantId ?? null,
    budget.scope === "account" ? (scope?.accountId ?? null) : null,
    budget.scope === "user" ? (scope?.userId ?? null) : null,
    typeof budget.window === "string" ? budget.window : budget.window.ms,
    window.start,
    budget.maxCost?.currency ?? null,
  ]);
}

const modelName = (model: { readonly provider: string; readonly model: string }): string => `${model.provider}/${model.model}`;

function applies(budget: GovernanceBudget, scope: OwnershipScope | undefined, model?: string): boolean {
  const { tenants, models } = budget.appliesTo ?? {};
  if (tenants && (scope?.tenantId === undefined || !tenants.includes(scope.tenantId))) return false;
  return !models || (model !== undefined && models.includes(model));
}

interface BudgetHost {
  readonly budgets: readonly GovernanceBudget[];
  readonly store: GovernanceBudgetStore;
  readonly observing: boolean;
  /** Whose counters a session charges. The owner of a run must not change while it runs. */
  readonly scopeFor: (context: HookContext) => OwnershipScope | undefined;
  /** Records one refusal; in observe mode, one that was not enforced. */
  readonly recordRefusal: (
    target: { readonly kind: "model" | "run"; readonly id: string },
    context: HookContext,
    budget: { readonly id: string; readonly index: number },
  ) => Promise<void>;
}

/** The charges to one key that the store has not taken yet. */
interface PendingCharge {
  readonly budget: GovernanceBudget;
  readonly window: GovernanceBudgetWindow;
  owed: GovernanceBudgetCounters | undefined;
  /** Set while a charge is being saved. */
  saving?: Promise<void>;
}

/** One finished model call, as an event reports it. */
interface FinishedCall {
  readonly model: string;
  /** False when the call failed or was stopped. */
  readonly ok: boolean;
  readonly usage?: Usage;
}

/** What a call adds to `budget`, or `undefined` for nothing. A finished call without usage has no price either. */
function chargeOf(budget: GovernanceBudget, { ok, usage }: FinishedCall): GovernanceBudgetDelta | undefined {
  if (!usage) return ok && budget.maxCost ? { unpriced: 1 } : undefined;
  const reported = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  const tokens = Number.isFinite(reported) ? Math.max(reported, 0) : 0;
  if (!budget.maxCost) return { tokens };
  if (usage.cost !== undefined && usage.currency === budget.maxCost.currency && Number.isFinite(usage.cost) && usage.cost >= 0) {
    return { tokens, cost: usage.cost };
  }
  // The kernel estimates a failed turn without usage. It has no price, and one provider outage must not lock a tenant out.
  return usage.estimated && !ok ? { tokens } : { tokens, unpriced: 1 };
}

export function installBudgets(prism: PackageAPI<GovernanceConfig>, host: BudgetHost): void {
  const { store, observing, scopeFor, recordRefusal } = host;
  const budgets = host.budgets.map((budget, index) => ({ budget, index }));
  const spendBudgets = budgets.filter(({ budget }) => budget.maxCost !== undefined || budget.maxTotalTokens !== undefined);
  const runBudgets = budgets.filter(({ budget }) => budget.maxRuns !== undefined);

  const noted = new Set<string>();
  const warnOnce = (message: string): void => {
    if (noted.has(message)) return;
    noted.add(message);
    prism.status.note("warn", message);
  };
  const storeFailed = (budget: GovernanceBudget): void => {
    // Not the store's own text: it can hold a connection string or a key with another tenant's id.
    warnOnce(`governance budget ${budget.id}: its store failed${observing ? "" : "; requests are denied until it answers"}`);
  };

  /** Without the id its scope names, every such caller of the tenant shares one counter. */
  const warnUnnamed = (budget: GovernanceBudget, scope: OwnershipScope | undefined): void => {
    if (budget.scope !== "tenant" && scope?.tenantId !== undefined && scope[`${budget.scope}Id`] === undefined)
      warnOnce(`governance budget ${budget.id}: a caller has no ${budget.scope} id; callers without one share a counter per tenant`);
  };

  const refuse = async (
    context: HookContext,
    target: { readonly kind: "model" | "run"; readonly id: string },
    entry: { readonly budget: GovernanceBudget; readonly index: number },
    window: GovernanceBudgetWindow,
    problem: GovernanceBudgetProblem,
  ): Promise<HookRejection | undefined> => {
    await recordRefusal(target, context, { id: entry.budget.id, index: entry.index });
    if (observing) return undefined;
    return context.reject(new GovernanceBudgetError(entry.budget.id, new Date(window.end).toISOString(), problem).message);
  };

  if (spendBudgets.length > 0) installSpend();
  if (runBudgets.length > 0) installRuns();

  function installSpend(): void {
    // Observe handlers are not awaited, so a request could overtake the charge of the turn before it.
    const pending = new Map<string, PendingCharge>();

    /** Saves what `entry` owes. A charge the store refused stays owed until the next call. */
    const flush = (key: string, entry: PendingCharge, budget: GovernanceBudget): Promise<void> => {
      entry.saving ??= (async () => {
        // Yields first, so `saving` is set before the end of this function clears it.
        await undefined;
        while (entry.owed) {
          const delta = entry.owed;
          entry.owed = undefined;
          try {
            await bounded(store.add(key, delta, { window: entry.window }));
          } catch {
            entry.owed = addBudgetDelta(delta, entry.owed ?? {});
            storeFailed(budget);
            break;
          }
        }
        entry.saving = undefined;
        if (!entry.owed && pending.get(key) === entry) pending.delete(key);
      })();
      return entry.saving;
    };

    /** Waits for the save under way, then tries once more to save what the store refused earlier. */
    const save = async (key: string, entry: PendingCharge, budget: GovernanceBudget): Promise<void> => {
      await entry.saving;
      if (entry.owed) await flush(key, entry, budget);
    };

    const charge = (call: FinishedCall, context: HookContext): void => {
      const scope = scopeFor(context);
      const now = Date.now();
      for (const { budget } of spendBudgets) {
        if (!applies(budget, scope, call.model)) continue;
        warnUnnamed(budget, scope);
        const delta = chargeOf(budget, call);
        if (!delta) continue;
        if (delta.unpriced) warnOnce(`governance budget ${budget.id}: ${call.model} has no price in ${budget.maxCost?.currency}`);
        const window = budgetWindow(budget.window, now);
        const key = budgetKey(budget, scope, window);
        let entry = pending.get(key);
        if (!entry) {
          // Nobody reads an ended window again, so its unsaved charges are not worth keeping.
          for (const [other, { window: old }] of pending) if (old.end <= now) pending.delete(other);
          entry = { budget, window, owed: undefined };
          pending.set(key, entry);
        }
        entry.owed = addBudgetDelta(entry.owed, delta);
        void flush(key, entry, budget);
      }
    };

    /** Why `budget` refuses a request now, once this process's own charges to it are saved. */
    const problemOf = async (budget: GovernanceBudget, key: string): Promise<GovernanceBudgetProblem | undefined> => {
      const entry = pending.get(key);
      if (entry) await save(key, entry, budget);
      if (entry?.owed) return "unavailable";
      const spent = addBudgetDelta(undefined, (await store.get(key)) ?? {});
      if (budget.maxCost && spent.cost >= budget.maxCost.amount) return "spent";
      if (budget.maxTotalTokens !== undefined && spent.tokens >= budget.maxTotalTokens) return "spent";
      if (budget.maxCost && (budget.unpriced ?? "fail") === "fail" && spent.unpriced > 0) return "unpriced";
      return undefined;
    };

    prism.hooks.on(
      "model.request",
      async (value, context) => {
        // An earlier handler may have answered with the request and the secrets it used.
        const { model } = "request" in value ? (value as unknown as ModelRequestTransformResult).request : value;
        const scope = scopeFor(context);
        const now = Date.now();
        const checks = await Promise.all(
          spendBudgets
            .filter(({ budget }) => applies(budget, scope, modelName(model)))
            .map(async (entry) => {
              const window = budgetWindow(entry.budget.window, now);
              try {
                const problem = await bounded(problemOf(entry.budget, budgetKey(entry.budget, scope, window)), context.signal);
                return { entry, window, problem };
              } catch {
                // A stopped run sends nothing more, so it needs no decision.
                if (context.signal?.aborted) return { entry, window, problem: undefined };
                storeFailed(entry.budget);
                return { entry, window, problem: "unavailable" as const };
              }
            }),
        );
        for (const { entry, window, problem } of checks) {
          // Observing, a store failure only warns: there is no decision to record.
          if (!problem || (observing && problem === "unavailable")) continue;
          const rejection = await refuse(context, { kind: "model", id: model.model }, entry, window, problem);
          if (rejection) return rejection;
        }
        return undefined;
      },
      LAST,
    );

    prism.hooks.on("turn.completed", ({ metadata, usage, error }, context) => {
      // A turn a steer interrupted has no error, but it did not finish either.
      const ok = error === undefined && metadata.stopReason !== "abort";
      charge({ model: modelName(metadata.model), ok, ...(usage ? { usage } : {}) }, context);
    });

    prism.hooks.on("package.event", (event, context) => {
      if (event.package !== "kernel" || event.name !== "model.call") return;
      const call = event.data as unknown as {
        readonly provider: string;
        readonly model: string;
        readonly outcome: string;
        readonly usage?: Usage;
      };
      charge({ model: modelName(call), ok: call.outcome === "ok", ...(call.usage ? { usage: call.usage } : {}) }, context);
    });

    prism.onDispose(async () => {
      const saves = Promise.all([...pending].map(([key, entry]) => save(key, entry, entry.budget)));
      await bounded(saves).catch(ignore("what is still unsaved is reported below"));
      for (const { budget, owed, saving } of pending.values()) {
        if (owed || saving) warnOnce(`governance budget ${budget.id}: a charge was not saved before the package was disposed, and is lost`);
      }
    });
  }

  function installRuns(): void {
    // `run.input` also fires for a steer and for a resume, which are not new runs.
    const starting = new Set<string>();
    /** The run each session has open, by session id. */
    const live = new Map<string, { readonly runId: string; readonly traceId: string | undefined }>();
    prism.hooks.on("run.started", ({ sessionId, runId, traceId, resumed }, context) => {
      live.set(sessionId, { runId, traceId });
      // A run opened with `chargeTo` is part of its parent's, and carries that run's trace id. The parent link alone
      // proves nothing: whoever opens a session can name any.
      const parent = context.session?.parentSessionId === undefined ? undefined : live.get(context.session.parentSessionId);
      const isPart = parent?.traceId !== undefined && parent.traceId === traceId;
      if (resumed !== true && !isPart) starting.add(runId);
    });
    const forget = ({ sessionId, runId }: { readonly sessionId?: string; readonly runId?: string }): void => {
      if (runId !== undefined) starting.delete(runId);
      if (sessionId !== undefined && live.get(sessionId)?.runId === runId) live.delete(sessionId);
    };
    prism.hooks.on("run.completed", forget);
    prism.hooks.on("run.failed", forget);
    prism.hooks.on("run.suspended", forget);

    prism.hooks.on(
      "run.input",
      async (_messages, context) => {
        if (!starting.delete(context.runId)) return undefined;
        const scope = scopeFor(context);
        const now = Date.now();
        const target = { kind: "run", id: context.runId } as const;
        const rows = runBudgets
          .filter(({ budget }) => applies(budget, scope))
          .map((entry) => {
            warnUnnamed(entry.budget, scope);
            const window = budgetWindow(entry.budget.window, now);
            return { entry, window, key: budgetKey(entry.budget, scope, window), max: entry.budget.maxRuns as number };
          });
        /** Rows with a decision already: one that was refused, or whose store failed. */
        const decided = new Set<(typeof rows)[number]>();
        const check = async (row: (typeof rows)[number], isFull: () => Promise<boolean>): Promise<HookRejection | undefined> => {
          let problem: GovernanceBudgetProblem;
          try {
            if (!(await bounded(isFull(), context.signal)) || decided.has(row)) return undefined;
            problem = "spent";
          } catch {
            // A stopped run sends nothing more, so it needs no decision.
            if (context.signal?.aborted) return undefined;
            storeFailed(row.entry.budget);
            decided.add(row);
            if (observing) return undefined;
            problem = "unavailable";
          }
          decided.add(row);
          return refuse(context, target, row.entry, row.window, problem);
        };
        // Read every budget before counting, so a run one budget refuses does not use up another.
        for (const row of rows) {
          const rejection = await check(row, async () => ((await store.get(row.key))?.runs ?? 0) >= row.max);
          if (rejection) return rejection;
        }
        // The count after the add decides, so runs that start together cannot pass the cap.
        for (const row of rows) {
          const rejection = await check(row, async () => (await store.add(row.key, { runs: 1 }, { window: row.window })).runs > row.max);
          if (rejection) return rejection;
        }
        return undefined;
      },
      LAST,
    );
  }
}

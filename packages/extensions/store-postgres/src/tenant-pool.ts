/**
 * How a store with row-level security runs each call under one tenant. `guard` decides the tenant when a method is
 * called and remembers it for that call; the pool of `pool()` then sets it in each transaction the call opens. The store
 * modules between the two do not know about it. SQL that runs outside a guarded call has no tenant and is refused.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";
import { inTransaction, TRANSACTION_SCOPE, type TransactionScope } from "./driver.js";
import { PostgresRowLevelSecurityError, TENANT_SETTING } from "./rls.js";

/** One tenant, every tenant through the admin pool, or data that has no tenant. */
type Access = { readonly tenantId: string } | "admin" | "open";

/**
 * `record`: the call writes or selects by an owner, so it must name the tenant itself. `admin`: it crosses tenants.
 * `hold`: a hold can be placed under any scope. `open`: it reads no tenant data. Every other method takes the current
 * tenant, and refuses a call that names another one.
 */
const RULES: Readonly<Record<string, "record" | "admin" | "hold" | "open">> = {
  append: "record",
  appendMany: "record",
  appendSession: "record",
  appendRun: "record",
  appendEvent: "record",
  appendToolCall: "record",
  appendUsage: "record",
  putToolResult: "record",
  "evaluations.append": "record",
  "experiments.append": "record",
  "feedback.append": "record",
  "events.append": "record",
  "checkpoints.saveCheckpoint": "record",
  "leases.tryAcquireLease": "record",
  "policyDecisions.append": "record",
  "lifecycle.putRetentionPolicy": "record",
  "lifecycle.setTenantQuota": "record",
  "lifecycle.applyRetention": "record",
  "lifecycle.putLegalHold": "hold",
  "lifecycle.releaseLegalHold": "hold",
  "lifecycle.listLegalHolds": "hold",
  "lifecycle.exportUnderHold": "hold",
  "lifecycle.sweep": "admin",
  "events.sweep": "admin",
  "dataKeys.reencrypt": "admin",
  "dataKeys.destroyTenantKeys": "admin",
  "dataKeys.evict": "open",
  queryMigrations: "open",
};
/** Methods that answer an async iterable at once. */
const ITERABLES = new Set(["events.subscribe", "events.tail"]);

const refused = (message: string) => new PostgresRowLevelSecurityError(message, "ERR_PRISM_PERSISTENCE_RLS_SCOPE");

/** The tenants the arguments name, `undefined` for a place that should name one and does not. */
function namedTenants(operation: string, args: readonly unknown[]): unknown[] {
  const at = (value: unknown, key: string) => (value as Record<string, unknown> | null | undefined)?.[key];
  switch (operation) {
    // The stamp in each entry's metadata: one that differs would take the session out of every tenant.
    case "append":
      return [at(at(args[0], "metadata"), "tenantId")];
    case "appendMany":
      return (args[0] as readonly unknown[]).map((entry) => at(at(entry, "metadata"), "tenantId"));
    case "deleteSession":
    case "dataKeys.codec.encode":
    case "dataKeys.codec.decode":
      return [at(args[1], "tenantId")];
    // Its second argument is metadata of the host.
    case "mergeSessionMetadata":
      return [];
    default: {
      const input = args[0];
      if (typeof input !== "object" || input === null) return [];
      // An event read, an inline retention policy and a policy decision name their owner one level down.
      const places = [at(input, "tenantId"), ...["ownership", "policy", "identity"].map((key) => at(at(input, key), "tenantId"))];
      const given = places.filter((tenant) => tenant !== undefined && tenant !== null);
      return given.length > 0 ? given : [undefined];
    }
  }
}

export interface TenantAccess {
  /** `pool`, with each statement and each transaction under the tenant of the current call. */
  pool(pool: Pool): Pool;
  /** `store`, with the current tenant of the host behind every method. */
  guard<T extends object>(store: T): T;
  /** `store` for one tenant. It never uses the admin pool. */
  scoped<T extends object>(store: T, tenantId: string): T;
}

export function createTenantAccess(currentTenant: () => string | undefined, admin: Pool | undefined): TenantAccess {
  const access = new AsyncLocalStorage<Access>();

  function adminAccess(operation: string, scoped: boolean): Access {
    if (scoped) throw refused(`${operation} crosses tenants, so a store for one tenant refuses it`);
    if (admin) return "admin";
    throw new PostgresRowLevelSecurityError(
      `${operation} crosses tenants and needs adminConnectionString`,
      "ERR_PRISM_PERSISTENCE_RLS_ADMIN",
    );
  }

  /** Decides what a call may see, before anything is sent. */
  function accessOf(operation: string, args: readonly unknown[], scope: string | undefined): Access {
    const rule = RULES[operation];
    if (rule === "open" || (operation === "appendMany" && (args[0] as readonly unknown[]).length === 0)) return "open";
    if (rule === "admin") return adminAccess(operation, scope !== undefined);
    const current = scope ?? currentTenant();
    const named = namedTenants(operation, args);
    if (rule === "hold" && (named[0] === undefined || (current !== undefined && named[0] !== current))) {
      return adminAccess(`${operation} for no tenant or another tenant`, scope !== undefined);
    }
    if (rule === "record" && named.includes(undefined)) throw refused(`${operation} needs a tenantId on what it is given`);
    const tenants = new Set([...named, current].filter((tenant) => tenant !== undefined));
    if (tenants.size === 0) throw refused(`${operation} has no tenant: set the current tenant or name one`);
    if (tenants.size > 1) throw refused(`${operation} names another tenant than the current one`);
    const [tenantId] = tenants;
    if (typeof tenantId !== "string" || tenantId === "") throw refused(`${operation} needs a tenant that is not empty`);
    return { tenantId };
  }

  function guardMethod(operation: string, owner: object, method: (...args: unknown[]) => unknown, scope: string | undefined) {
    const call = ITERABLES.has(operation)
      ? (...args: unknown[]) => {
          const as = accessOf(operation, args, scope);
          return iterateAs(as, access.run(as, () => method.apply(owner, args)) as AsyncIterable<unknown>);
        }
      : operation === "dataKeys.evict"
        ? (...args: unknown[]) => method.apply(owner, args)
        : async (...args: unknown[]) => access.run(accessOf(operation, args, scope), () => method.apply(owner, args));
    // The declared parameters stay visible, as on the method itself.
    return Object.defineProperties(call, { name: { value: method.name }, length: { value: method.length } });
  }

  /** Each step of an iteration runs for the tenant of the call, whoever asks for the step. */
  function iterateAs(as: Access, iterable: AsyncIterable<unknown>): AsyncIterable<unknown> {
    return {
      [Symbol.asyncIterator]() {
        const iterator = iterable[Symbol.asyncIterator]();
        return {
          next: () => access.run(as, () => iterator.next()),
          return: (value?: unknown) =>
            access.run(as, async () => (iterator.return ? iterator.return(value) : { done: true as const, value })),
        };
      },
    };
  }

  function guardMembers<T extends object>(store: T, prefix: string, scope: string | undefined): T {
    return Object.fromEntries(
      Object.entries(store).map(([name, value]) => {
        if (typeof value === "function") return [name, guardMethod(prefix + name, store, value, scope)];
        return [name, typeof value === "object" && value !== null ? guardMembers(value, `${prefix}${name}.`, scope) : value];
      }),
    ) as T;
  }

  return {
    guard: (store) => guardMembers(store, "", undefined),
    scoped(store, tenantId) {
      if (typeof tenantId !== "string" || tenantId === "") throw refused("scoped needs a tenantId");
      return guardMembers(store, "", tenantId);
    },
    pool(pool) {
      const current = (): Access => {
        const as = access.getStore();
        if (as === undefined) throw refused("a statement ran outside a call of the store");
        return as;
      };
      const target = () => (current() === "admin" && admin ? admin : pool);
      const scope: TransactionScope = {
        listenPool: pool,
        async begin(client: PoolClient) {
          const as = current();
          if (typeof as === "object") await client.query(`SELECT set_config('${TENANT_SETTING}', $1, true)`, [as.tenantId]);
        },
        error: withoutRowPolicyError,
      };
      const facade = {
        [TRANSACTION_SCOPE]: scope,
        get options() {
          return target().options;
        },
        connect: async () => target().connect(),
        query: async (text: string, values?: unknown[]) =>
          typeof current() === "object" ? inTransaction(facade, (client) => client.query(text, values)) : target().query(text, values),
      } as unknown as Pool;
      return facade;
    },
  };
}

/**
 * A write that met a row of another tenant. PostgreSQL uses the same code when the role lacks a right on the table, which
 * is a mistake in the setup; that error stays as it is.
 */
function withoutRowPolicyError(error: unknown): unknown {
  const { code, routine } = (error ?? {}) as { code?: unknown; routine?: unknown };
  if (code !== "42501" || routine === "aclcheck_error") return error;
  return refused("the write was refused: the id belongs to a row that the current tenant cannot see");
}

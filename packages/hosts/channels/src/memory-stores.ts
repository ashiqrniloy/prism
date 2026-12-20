import type { OwnershipScope } from "@arnilo/prism";
import type { CheckpointStore, LeaseRecord, LeaseStore } from "./checkpoint-contract.js";

const DEFAULT_PAGE = 100;

function decodeOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid checkpoint cursor");
  return offset;
}

export function createMemoryCheckpointStore(): CheckpointStore {
  const records = new Map<string, any>();
  const keyOf = (ns: string, key: string, scope?: OwnershipScope) =>
    `${ns}:${scope?.tenantId ?? "-"}:${scope?.accountId ?? "-"}:${scope?.userId ?? "-"}:${key}`;

  return {
    async saveCheckpoint(input) {
      const id = keyOf(input.namespace, input.key, input);
      const existing = records.get(id);
      if (input.expectedVersion !== undefined && input.expectedVersion !== (existing?.version ?? 0)) {
        const err = new Error(`Checkpoint CAS failed (expected ${input.expectedVersion}, got ${existing?.version ?? 0})`);
        err.name = "CheckpointConflictError";
        throw err;
      }
      const record = {
        namespace: input.namespace,
        key: input.key,
        tenantId: input.tenantId,
        accountId: input.accountId,
        userId: input.userId,
        category: input.category,
        version: input.version,
        fencingToken: input.fencingToken,
        value: input.value,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      records.set(id, record);
      return record;
    },
    async loadCheckpoint(input) {
      const id = keyOf(input.namespace, input.key, input);
      return records.get(id) ?? null;
    },
    async listCheckpoints(query = {}) {
      // Same semantics as the durable stores: an omitted ownership field matches any value, pages are
      // ordered by `updatedAt` (newest first unless `order: "asc"`), bounded by `limit`, offset cursors.
      const categories =
        query.category === undefined ? undefined : new Set(Array.isArray(query.category) ? query.category : [query.category]);
      const direction = query.order === "asc" ? 1 : -1;
      const matches = Array.from(records.values())
        .filter((r) => query.namespace === undefined || r.namespace === query.namespace)
        .filter((r) => query.keyPrefix === undefined || r.key.startsWith(query.keyPrefix))
        .filter((r) => categories === undefined || (r.category !== undefined && categories.has(r.category)))
        .filter(
          (r) =>
            (query.tenantId === undefined || r.tenantId === query.tenantId) &&
            (query.accountId === undefined || r.accountId === query.accountId) &&
            (query.userId === undefined || r.userId === query.userId),
        )
        .sort((a, b) => direction * a.updatedAt.localeCompare(b.updatedAt) || a.key.localeCompare(b.key));
      const offset = decodeOffset(query.cursor);
      // Host-set: the caller's `limit` is the page size (plan 239), as in the workflows memory store's default.
      const limit = Math.max(1, Math.floor(query.limit ?? DEFAULT_PAGE));
      const items = matches.slice(offset, offset + limit);
      const next = offset + items.length;
      return { items, ...(next < matches.length ? { nextCursor: String(next) } : {}) };
    },
    async deleteCheckpoint(input) {
      const id = keyOf(input.namespace, input.key, input);
      return records.delete(id);
    },
  };
}

export function createMemoryLeaseStore(): LeaseStore {
  const records = new Map<string, LeaseRecord>();
  const keyOf = (ns: string, key: string, scope?: OwnershipScope) =>
    `${ns}:${scope?.tenantId ?? "-"}:${scope?.accountId ?? "-"}:${scope?.userId ?? "-"}:${key}`;

  return {
    async getLease(input) {
      const id = keyOf(input.namespace, input.key, input);
      const current = records.get(id);
      if (!current) return null;
      if (Date.parse(current.expiresAt) <= Date.now()) {
        records.delete(id);
        return null;
      }
      return current;
    },
    async tryAcquireLease(input) {
      const id = keyOf(input.namespace, input.key, input);
      const current = records.get(id);
      const now = Date.now();
      if (current && Date.parse(current.expiresAt) > now) {
        return null;
      }
      const timestamp = new Date(now).toISOString();
      const record: LeaseRecord = {
        namespace: input.namespace,
        key: input.key,
        ownerId: input.ownerId,
        token: crypto.randomUUID(),
        fencingToken: (current?.fencingToken ?? 0) + 1,
        acquiredAt: timestamp,
        expiresAt: new Date(now + input.ttlMs).toISOString(),
        updatedAt: timestamp,
        tenantId: input.tenantId,
        accountId: input.accountId,
        userId: input.userId,
      };
      records.set(id, record);
      return record;
    },
    async renewLease(input) {
      const id = keyOf(input.namespace, input.key, input);
      const current = records.get(id);
      if (!current || current.token !== input.token) return null;
      const now = Date.now();
      const timestamp = new Date(now).toISOString();
      const updated: LeaseRecord = {
        ...current,
        expiresAt: new Date(now + input.ttlMs).toISOString(),
        updatedAt: timestamp,
      };
      records.set(id, updated);
      return updated;
    },
    async releaseLease(input) {
      const id = keyOf(input.namespace, input.key, input);
      const current = records.get(id);
      if (!current || current.token !== input.token) return false;
      records.delete(id);
      return true;
    },
  };
}

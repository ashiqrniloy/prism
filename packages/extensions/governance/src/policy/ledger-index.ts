/**
 * Per-owner index shared by the reference ledger stores. Records are kept per ownership key
 * (`tenantId` + `accountId` + `userId`) in `createdAt`, then `id` order, so an owner query walks only
 * that owner's list and a cursor is found by binary search instead of a sort of the whole ledger.
 */

import type { OwnershipScope } from "@arnilo/prism";
import { PolicyError } from "./errors.js";
import { ownershipMatches, requireOwnership } from "./prepare.js";
import type { PolicyDecisionQuery, PolicyDecisionRecord } from "./types.js";

export interface LedgerPage {
  items: PolicyDecisionRecord[];
  nextCursor?: string;
  total: number;
}

export interface LedgerIndex {
  has(id: string): boolean;
  /** Insert in order; an append older than the owner's last record goes in its place. */
  add(record: PolicyDecisionRecord): void;
  query(query: PolicyDecisionQuery, maxPageSize: number): LedgerPage;
}

function compareRecords(a: PolicyDecisionRecord, b: PolicyDecisionRecord): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function ownerKey(record: OwnershipScope): string {
  return JSON.stringify([record.tenantId ?? null, record.accountId ?? null, record.userId ?? null]);
}

/** First position whose record does not sort before `record`. */
function lowerBound(list: readonly PolicyDecisionRecord[], record: PolicyDecisionRecord): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareRecords(list[mid] as PolicyDecisionRecord, record) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function pageLimit(limit: number | undefined, max: number): number {
  if (limit === undefined) return max;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new PolicyError(`limit must be 1..${max}`, "ERR_PRISM_POLICY_BOUNDS");
  }
  return limit;
}

function hasFilter(query: PolicyDecisionQuery): boolean {
  return query.policyId !== undefined || query.policyVersion !== undefined || query.outcome !== undefined;
}

function matchesQuery(record: PolicyDecisionRecord, query: PolicyDecisionQuery): boolean {
  if (query.policyId !== undefined && record.policyId !== query.policyId) return false;
  if (query.policyVersion !== undefined && record.policyVersion !== query.policyVersion) return false;
  if (query.outcome !== undefined && record.outcome !== query.outcome) return false;
  return true;
}

export function createLedgerIndex(): LedgerIndex {
  const byId = new Map<string, PolicyDecisionRecord>();
  const byOwner = new Map<string, PolicyDecisionRecord[]>();
  const ownersByTenant = new Map<string, Set<string>>();

  return {
    has: (id) => byId.has(id),

    add(record) {
      if (byId.has(record.id)) throw new PolicyError("Duplicate policy decision id", "ERR_PRISM_POLICY_DUPLICATE");
      const key = ownerKey(record);
      let list = byOwner.get(key);
      if (!list) {
        list = [];
        byOwner.set(key, list);
        const tenant = record.tenantId ?? "";
        let owners = ownersByTenant.get(tenant);
        if (!owners) ownersByTenant.set(tenant, (owners = new Set()));
        owners.add(key);
      }
      const last = list.at(-1);
      if (last === undefined || compareRecords(last, record) <= 0) list.push(record);
      else list.splice(lowerBound(list, record), 0, record);
      byId.set(record.id, record);
    },

    query(query, maxPageSize) {
      query.signal?.throwIfAborted();
      const ownership = requireOwnership(query, { scope: query.scope });
      const limit = pageLimit(query.limit, maxPageSize);
      const scopeQuery = query.scope !== undefined ? { ...ownership, scope: query.scope } : ownership;
      let candidates: readonly PolicyDecisionRecord[];
      if (query.scope === "tenant") {
        // Auditor read: merge the tenant's matching owner lists (never other tenants').
        const merged: PolicyDecisionRecord[] = [];
        for (const key of ownersByTenant.get(ownership.tenantId ?? "") ?? []) {
          const list = byOwner.get(key) as PolicyDecisionRecord[];
          if (ownershipMatches(scopeQuery, list[0] as PolicyDecisionRecord)) merged.push(...list);
        }
        candidates = merged.sort(compareRecords);
      } else {
        candidates = byOwner.get(ownerKey(ownership)) ?? [];
      }
      const list = hasFilter(query) ? candidates.filter((record) => matchesQuery(record, query)) : candidates;
      const total = list.length;
      const desc = query.order === "desc";
      let start = 0;
      if (query.cursor) {
        const cursor = byId.get(query.cursor);
        const position = cursor === undefined ? -1 : lowerBound(list, cursor);
        if (cursor === undefined || list[position] !== cursor) {
          throw new PolicyError("Unknown policy cursor", "ERR_PRISM_POLICY_CURSOR");
        }
        start = (desc ? total - 1 - position : position) + 1;
      }
      const items: PolicyDecisionRecord[] = [];
      for (let i = start; i < total && items.length < limit; i++) {
        items.push(list[desc ? total - 1 - i : i] as PolicyDecisionRecord);
      }
      return { items, nextCursor: start + items.length < total ? items.at(-1)?.id : undefined, total };
    },
  };
}

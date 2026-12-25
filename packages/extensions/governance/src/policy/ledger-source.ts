import type { AuditPageSource } from "./audit-export.js";
import { ledgerTampered, verifyPolicyLedger } from "./chain.js";
import { PolicyError } from "./errors.js";
import { DEFAULT_POLICY_LIMITS } from "./limits.js";
import type { PolicyDecisionRecord, PolicyDecisionStore, PolicyLedgerTail } from "./types.js";

export interface PolicyDecisionAuditSourceOptions {
  /**
   * Records per page, and so per exported batch. Default 100, the most the built-in stores serve; raise
   * their `limits.maxExportPageSize` with it. Do not lower it while a page is partly exported.
   */
  readonly pageSize?: number;
  /** Marks a record as under a legal hold in the export. Asked for every record that is read. */
  readonly isHeld?: (record: PolicyDecisionRecord) => boolean | Promise<boolean>;
}

/** The last record read and the chain up to it, so the next page is found and checked without the earlier ones. */
interface SourceCursor {
  readonly id: string;
  readonly tail: PolicyLedgerTail;
}

function encodeCursor({ id, tail }: SourceCursor): string {
  return JSON.stringify([id, tail.sequence, tail.digest]);
}

function decodeCursor(text: string): SourceCursor {
  let parts: unknown;
  try {
    parts = JSON.parse(text);
  } catch {
    parts = undefined;
  }
  const [id, sequence, digest] = Array.isArray(parts) && parts.length === 3 ? parts : [];
  if (typeof id !== "string" || !id || !Number.isSafeInteger(sequence) || sequence < 0 || !/^[0-9a-f]{64}$/.test(String(digest))) {
    throw new PolicyError("Unknown policy cursor", "ERR_PRISM_POLICY_CURSOR");
  }
  return { id, tail: { sequence, digest } };
}

/**
 * A decision ledger as the page source of `createAuditExporter`: every record of the tenant, for all of its
 * users, in append order. Each page is checked against the chain before it is served, and a break throws
 * `ERR_PRISM_POLICY_LEDGER_TAMPERED`. A store that does not chain is exported without that check.
 */
export function policyDecisionAuditSource(store: PolicyDecisionStore, options: PolicyDecisionAuditSourceOptions = {}): AuditPageSource {
  // The page size is fixed: after a restart the exporter skips records by their place in the page.
  const pageSize = options.pageSize ?? DEFAULT_POLICY_LIMITS.maxExportPageSize;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new PolicyError("pageSize must be a positive safe integer", "ERR_PRISM_POLICY_LIMITS");
  }
  return {
    async read({ tenantId, cursor, signal }) {
      const from = cursor ? decodeCursor(cursor) : undefined;
      const page = await store.query({
        tenantId,
        scope: "tenant",
        orderBy: "append",
        order: "asc",
        limit: pageSize,
        ...(from ? { cursor: from.id } : {}),
        ...(signal ? { signal } : {}),
      });
      // Through JSON, so a host store's `undefined` members are absent, as the canonical form needs.
      const records = JSON.parse(JSON.stringify(page.items)) as PolicyDecisionRecord[];
      const last = records.at(-1);
      if (!last) return { items: [] };
      if (records.some((record) => record.tenantId !== tenantId)) {
        throw new PolicyError("policy store returned a record of another tenant", "ERR_PRISM_POLICY_OWNERSHIP");
      }
      const checked = verifyPolicyLedger({ records, tenantId, ...(from ? { from: from.tail } : {}) });
      if (checked.firstBreak) throw ledgerTampered(checked.firstBreak);
      const items = await Promise.all(
        records.map(async (record) => ({
          record: record as unknown as Readonly<Record<string, unknown>>,
          ...((await options.isHeld?.(record)) ? { legalHold: true } : {}),
        })),
      );
      // Set on the last page too: without it the exporter would keep this page's token and export it again.
      return { items, nextCursor: encodeCursor({ id: last.id, tail: checked.tail }) };
    },
  };
}

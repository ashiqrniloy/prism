/**
 * The ledger's hash chain, one per tenant: every record holds the digest of the record before it, so an
 * edited, removed or moved record shows at the next check. Every store chains with `chainRecord` and
 * checks with `verifyPolicyLedger`.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import { PolicyError } from "./errors.js";
import type {
  ChainedPolicyDecisionRecord,
  PolicyDecisionRecord,
  PolicyLedgerBreak,
  PolicyLedgerBreakRule,
  PolicyLedgerTail,
  PolicyLedgerVerification,
} from "./types.js";

const DIGEST = /^[0-9a-f]{64}$/;

/** Where a tenant's chain starts: no record yet. */
const LEDGER_START: PolicyLedgerTail = Object.freeze({ sequence: 0, digest: "0".repeat(64) });

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A record written before the ledger was chained, or by a store that does not chain. */
function isUnchained(record: PolicyDecisionRecord): boolean {
  return record.sequence === undefined && record.previousDigest === undefined && record.digest === undefined;
}

/** Give a prepared record its place after `previous`, the tenant's tail (`undefined` for its first record). */
export function chainRecord(previous: PolicyLedgerTail | undefined, record: PolicyDecisionRecord): ChainedPolicyDecisionRecord {
  const { sequence, digest: previousDigest } = previous ?? LEDGER_START;
  const { digest: _digest, ...body } = { ...record, sequence: sequence + 1, previousDigest };
  return Object.freeze({ ...body, digest: sha256(canonicalJson(body)) });
}

/** The tail after `record`, or the rule it breaks. `later` tells a moved record from a missing one. */
function step(
  tail: PolicyLedgerTail,
  record: PolicyDecisionRecord,
  later: () => boolean,
): { readonly tail: PolicyLedgerTail } | { readonly rule: PolicyLedgerBreakRule } {
  if (isUnchained(record)) {
    // Unchained records are only valid before the first link; folding them lets that link cover them all.
    if (tail.sequence > 0) return { rule: "order" };
    return { tail: { sequence: 0, digest: sha256(`${tail.digest}\n${canonicalJson(record)}`) } };
  }
  const expected = tail.sequence + 1;
  if (record.sequence !== expected) {
    return { rule: typeof record.sequence === "number" && record.sequence > expected && !later() ? "gap" : "order" };
  }
  if (record.previousDigest !== tail.digest) return { rule: "previous" };
  const { digest, ...body } = record;
  if (digest !== sha256(canonicalJson(body))) return { rule: "digest" };
  return { tail: { sequence: expected, digest } };
}

export interface VerifyPolicyLedgerInput {
  /** One tenant's complete records in append order (`orderBy: "append"`). Records of other tenants are skipped. */
  readonly records: readonly PolicyDecisionRecord[];
  readonly tenantId: string;
  /** The tail the records follow on from: an earlier result's `tail`. Default: the start of the chain. */
  readonly from?: PolicyLedgerTail;
}

/**
 * Check a tenant's chain. It finds an edited, removed or moved record. It cannot find removed records at
 * the end, or a chain rewritten as a whole: compare `tail` with a copy kept elsewhere for that.
 */
export function verifyPolicyLedger(input: VerifyPolicyLedgerInput): PolicyLedgerVerification {
  const from = input.from ?? LEDGER_START;
  if (!Number.isSafeInteger(from.sequence) || from.sequence < 0 || !DIGEST.test(from.digest)) {
    throw new PolicyError("from must be the tail of a verified ledger", "ERR_PRISM_POLICY_VALIDATION");
  }
  const records = input.records.filter((record) => (record.tenantId ?? "") === input.tenantId);
  let tail: PolicyLedgerTail = from;
  let unchained = 0;
  for (const [index, record] of records.entries()) {
    const sequence = tail.sequence + 1;
    const next = step(tail, record, () => records.slice(index + 1).some((other) => other.sequence === sequence));
    if ("rule" in next) return { ok: false, checked: index, unchained, tail, firstBreak: { sequence, rule: next.rule } };
    tail = next.tail;
    if (tail.sequence === 0) unchained += 1;
  }
  return { ok: true, checked: records.length, unchained, tail };
}

/** The error for a chain that does not verify. It names the place and the rule, never the record's content. */
export function ledgerTampered(found: PolicyLedgerBreak, where = "policy ledger"): PolicyError {
  return new PolicyError(`${where} breaks the chain at sequence ${found.sequence} (${found.rule})`, "ERR_PRISM_POLICY_LEDGER_TAMPERED");
}

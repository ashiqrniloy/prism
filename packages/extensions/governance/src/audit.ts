/**
 * Audit sink over the moved `PolicyDecisionStore`: one append per decision when `audit` is set, and a
 * cursor export the host can drain into WORM/SIEM. The store holds redacted records only — the
 * prepare path rejects any payload-like key, so raw tool arguments never enter it.
 */

import type { GovernanceAuditConfig } from "./config.js";
import {
  type AuditExporter,
  type AuditExporterOptions,
  createFilePolicyDecisionStore,
  createMemoryPolicyDecisionStore,
  DEFAULT_POLICY_LIMITS,
  type ExportPolicyDecisionsOptions,
  type exportPolicyDecisions,
  type PolicyDecisionAuditSourceOptions,
  type PolicyDecisionStore,
  type PolicyLedgerWarning,
} from "./policy/index.js";

export interface GovernanceAudit {
  readonly store: PolicyDecisionStore;
  /** Default `true` when `audit` is set: a failed append denies the call. */
  readonly required: boolean;
  /** Page size for `governance.audit.export()` and `exporter()`. */
  readonly pageSize?: number;
}

/** What `governance.audit.exporter()` takes: the exporter's options, with the ledger as the source. */
export interface GovernanceAuditExporterOptions
  extends Omit<AuditExporterOptions, "source">,
    Pick<PolicyDecisionAuditSourceOptions, "isHeld"> {}

/** The `governance.audit` service. */
export interface GovernanceAuditService {
  readonly store: PolicyDecisionStore;
  export(options: Omit<ExportPolicyDecisionsOptions, "store">): ReturnType<typeof exportPolicyDecisions>;
  /** A signed, hash-chained export of every record of a tenant. Keep one exporter per cursor store. */
  exporter(options: GovernanceAuditExporterOptions): AuditExporter;
}

/** The service `audit.store: "service"` reads its ledger from, unless `audit.service` names another. */
export const DEFAULT_LEDGER_SERVICE = "governance.ledger";

export interface CreateAuditOptions {
  /** The ledger for `store: "service"`. The package takes it from the configured service. */
  readonly store?: PolicyDecisionStore;
  /** File ledger warnings (a repaired torn tail, a group/other-readable file, an unchained start). The package logs them. */
  readonly onWarning?: (warning: PolicyLedgerWarning) => void;
}

/**
 * Build the configured store. A `file` store without `path` throws, and so does `service` without `options.store`:
 * the ledger never falls back to memory.
 */
export function createAudit(config: GovernanceAuditConfig, options: CreateAuditOptions = {}): GovernanceAudit {
  const pageSize = config.export?.pageSize;
  // A configured page larger than the default must be one the store serves.
  const limits = { maxExportPageSize: Math.max(DEFAULT_POLICY_LIMITS.maxExportPageSize, pageSize ?? 0) };
  if (config.store === "file") {
    if (!config.path?.trim()) throw new Error('governance audit.store "file" requires audit.path');
    return {
      store: createFilePolicyDecisionStore({ path: config.path, limits, onWarning: options.onWarning }),
      required: config.required ?? true,
      pageSize,
    };
  }
  if (config.store === "service") {
    if (!options.store) throw new Error('governance audit.store "service" requires a ledger');
    // The ledger's own page limit is unknown here; every ledger Prism ships serves the default.
    const served = pageSize === undefined ? undefined : Math.min(pageSize, DEFAULT_POLICY_LIMITS.maxExportPageSize);
    return { store: options.store, required: config.required ?? true, pageSize: served };
  }
  return { store: createMemoryPolicyDecisionStore({ limits }), required: config.required ?? true, pageSize };
}

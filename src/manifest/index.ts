export {
  type DoctorCheck,
  type DoctorCheckId,
  type DoctorCheckStatus,
  type DoctorOptions,
  type DoctorReport,
  doctor,
} from "./doctor.js";
export {
  type ManifestConfigErrorCode,
  ManifestError,
  type ManifestErrorCode,
  type ManifestErrorOptions,
  type PackagePolicyRule,
} from "./errors.js";

export {
  type ManifestEntry,
  type ManifestInstall,
  type ManifestOverride,
  type ManifestRecord,
  type ManifestScope,
  type ParseManifestOptions,
  type PrismManifestV1,
  parseManifest,
} from "./format.js";
export { type InstallLocation, type InstallOptions, install, remove } from "./install.js";
export {
  type ClosureHashContext,
  createClosureHashContext,
  type HashPackageClosureOptions,
  type HashPackageTreeContext,
  hashPackageClosure,
  hashPackageTree,
  installedPackageDir,
  MAX_CLOSURE_PACKAGES,
  verifyInstalled,
} from "./integrity.js";
export { type LoadManifestOptions, loadManifest, type ManifestTrustPackage, type ManifestTrustRequest } from "./load.js";
export {
  type ManifestChange,
  type ManifestLogEntry,
  type ManifestLogOp,
  type ManifestLogPackage,
  readManifestLog,
} from "./log.js";
export {
  assignSlot,
  type ConfigureOptions,
  configure,
  type ListedManifest,
  type ListedPackage,
  list,
  type MaintainLocation,
  type MaintainOptions,
  setEnabled,
  type VerifyIssue,
  type VerifyOptions,
  type VerifyResult,
  verify,
} from "./maintain.js";
export { type MergedManifest, type MergeSources, mergeManifestScopes, type ResolvedManifestEntry } from "./merge.js";
export { type OutdatedEntry, type OutdatedOptions, outdated } from "./outdated.js";
export { type PackagePolicy, readPackagePolicy } from "./policy.js";
export type { ProvenanceInput, ProvenanceResult, VerifyProvenance } from "./provenance.js";
export { type RestoreOptions, type RestoreResult, restore } from "./restore.js";
export { listSbom, type SbomComponent, type SbomDocument, type SbomOptions } from "./sbom.js";
export { MANIFEST_V1_SCHEMA, manifestSchemaDocument } from "./schema.js";
export { readManifest, type ScopeDirs, type ScopeLocation, scopeDirs, type WriteIo, writeManifest } from "./store.js";
export { createTrustStore, type TrustEntry, type TrustStore, type TrustStoreOptions } from "./trust-store.js";
export { type UpdateOptions, type UpdateResult, type UpdateReview, type UpdateSnapshot, update } from "./update.js";

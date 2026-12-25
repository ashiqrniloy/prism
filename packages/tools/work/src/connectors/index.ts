export type { WorkMutationAuditIdentity, WorkMutationAuditRecord, WorkMutationAuditStatus } from "./audit.js";
export { assertSafeArgv, createCliRunner, parseCliJson, parseCliNdjson } from "./cli.js";
export {
  type CheckpointWorkDraftStoreOptions,
  canonicalJson,
  computePayloadDigest,
  createCheckpointWorkDraftStore,
  createMemoryWorkDraftStore,
  draftCheckpointKey,
  extractDraftRecipients,
  type MemoryWorkDraftStoreOptions,
  validateApproval,
  WORK_DRAFT_CHECKPOINT_NAMESPACE,
} from "./drafts.js";
export { WorkToolError, type WorkToolErrorDetails } from "./errors.js";
export {
  buildGoogleWorkspaceArgv,
  createGoogleWorkspaceCliAdapter,
  DEFAULT_GWS_OPS,
  GATED_GWS_OPS,
  type GoogleWorkspaceCliAdapterOptions,
  GWS_HTTP_ONLY_OPS,
} from "./google-workspace.js";
export {
  createGoogleWorkspaceHttpAdapter,
  type GoogleWorkspaceHttpAdapterOptions,
} from "./google-workspace-http.js";
export { createMemoryIdempotencyStore, identityKey } from "./idempotency.js";
export { DEFAULT_WORK_LIMITS, resolveWorkLimits } from "./limits.js";
export {
  buildMicrosoft365Argv,
  createMicrosoft365CliAdapter,
  DEFAULT_M365_OPS,
  GATED_M365_OPS,
  M365_HTTP_ONLY_OPS,
  type Microsoft365CliAdapterOptions,
} from "./microsoft365.js";
export {
  createMicrosoft365HttpAdapter,
  type Microsoft365HttpAdapterOptions,
} from "./microsoft365-http.js";
export {
  type NormalizeMailOptions,
  normalizeCalendarEvent,
  normalizeCalendarPage,
  normalizeFileItem,
  normalizeFilePage,
  normalizeMailMessage,
  normalizeMailPage,
  normalizeTaskItem,
  normalizeTaskPage,
  type WorkPageInfo,
} from "./normalize.js";
export type { WorkOutboundAttachment, WorkOutboundDecision, WorkOutboundInput, WorkOutboundInspector } from "./outbound.js";
export { createWorkTools } from "./tools.js";
export type {
  ExternalRecipientPolicy,
  GoogleWorkspaceAdapter,
  GoogleWorkspaceCapability,
  GoogleWorkspaceOp,
  IdempotencyStore,
  Microsoft365Adapter,
  Microsoft365Capability,
  Microsoft365Op,
  ResolvedWorkLimits,
  SyncWorkDraftStore,
  WorkApprovalCheckInput,
  WorkApprovalGate,
  WorkCalendarEvent,
  WorkCitation,
  WorkCliExecResult,
  WorkCliRunner,
  WorkDraft,
  WorkDraftApproval,
  WorkDraftApproveInput,
  WorkDraftCreateInput,
  WorkDraftMarkInput,
  WorkDraftRefInput,
  WorkDraftStore,
  WorkDraftUpdateInput,
  WorkEventAttendee,
  WorkFileArtifactStore,
  WorkFileItem,
  WorkInboundFile,
  WorkInboundScan,
  WorkLimits,
  WorkMailAttachment,
  WorkMailMessage,
  WorkMutationBeginInput,
  WorkMutationFailure,
  WorkMutationKey,
  WorkMutationRecord,
  WorkMutationResult,
  WorkMutationStatus,
  WorkMutationTransitionInput,
  WorkPage,
  WorkProvider,
  WorkTaskItem,
  WorkTokenProvider,
  WorkToolSet,
  WorkToolsOptions,
} from "./types.js";
export const packageName = "@arnilo/prism-tools/work";

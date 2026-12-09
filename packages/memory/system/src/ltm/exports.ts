// The fabric's public library surface (plan 188.11 Task 5). Prompts, tuning constants, scoring and
// eviction helpers, and the lifecycle/directory/core builders stay inside the package; importers
// that need them (tests, `scripts/memory-bench`) use a relative source path. The root barrel in
// `index.ts` adds the package definition, `memoryFabric`, the config surface and `createMemory`.

export type { ResolvedMemoryFabricStore, ResolvedMergeConfig } from "./config.js";
export { createLongTermMemory } from "./create.js";
export type { ResolvedFabricCuesOptions } from "./delivery/cues.js";
export type { FabricRulesScope } from "./delivery/rules.js";
export type { MemoryFabricDirectoryConfig, ResolvedFabricDirectoryOptions } from "./directory.js";
export {
  type ArchiveConfig,
  type CapacityLimits,
  type MemoryNoteDecay,
  type MemoryNoteStatus,
  type MemoryNoteUseEvent,
  type RecordUsesOptions,
  SCOPE_CLOCK_COUNTER,
  type StorageWeights,
} from "./lifecycle/index.js";
export {
  createMemoryLtmPort,
  type LtmActivityEvent,
  type LtmActivityPage,
  type LtmDeletion,
  type LtmDeletionPage,
  type LtmNoteMeta,
  type LtmNoteView,
  type LtmPageOptions,
  type LtmScanPage,
  type LtmScope,
  MAX_LTM_PAGE,
  MAX_LTM_READ_IDS,
  MEMORY_LTM_SERVICE,
  type MemoryLtmPort,
} from "./ltm.js";
export {
  type ExportMemoryOkfOptions,
  type ExportMemoryOkfResult,
  exportMemoryOkf,
  type ImportMemoryOkfOptions,
  type ImportMemoryOkfResult,
  importMemoryOkf,
  type MemoryOkfStores,
} from "./okf-bundle.js";
export type { MemoryProcedure, MemoryProcedureInput, MemoryProcedureSkill, MemoryProcedureWhen } from "./procedures.js";
export type {
  Activation,
  ActivationConfig,
  ActivationConfigInput,
  ActivationTerm,
  ActivationWeights,
  ScopeLevelValues,
} from "./retrieval/activation.js";
export type { AssociationConfig, AssociationConfigInput } from "./retrieval/association.js";
export type {
  ConfidenceReading,
  MetamemoryConfig,
  MetamemoryConfigInput,
  RecallConfidence,
  RouteAgreement,
} from "./retrieval/confidence.js";
export type {
  AppliedTimeCue,
  ContextCueConfig,
  ContextCueConfigInput,
  QueryTimeCue,
  TimeCueConfig,
  TimeCueConfigInput,
  TimeInterval,
} from "./retrieval/cues.js";
export type { GatherConfig, RecallMode, RecallModesConfig, RecallModesConfigInput } from "./retrieval/modes.js";
export {
  MEMORY_SKILL_ACCEPT_SERVICE,
  type MemorySkillAcceptHandler,
  type MemorySkillAcceptResult,
  type MemorySkillDraft,
  type MemorySkillProposal,
} from "./skills.js";
export type {
  MemoryTrigger,
  MemoryTriggerCue,
  MemoryTriggerInput,
  MemoryTriggerOrigin,
  MemoryTriggerResponse,
} from "./triggers.js";
export {
  type CreateMemoryFabricOptions,
  encodeMemoryNoteMetadata,
  type FabricScopeLevel,
  type MemoryDecisionStatus,
  type MemoryEpisode,
  type MemoryEpisodeExcerpt,
  type MemoryEpisodeOutcome,
  type MemoryFabric,
  type MemoryFabricConsolidationOptions,
  type MemoryFabricConversationHit,
  type MemoryFabricConversationSearchOptions,
  type MemoryFabricConversationSearchResult,
  type MemoryFabricExplainEntry,
  type MemoryFabricForgetInput,
  type MemoryFabricForgetResult,
  type MemoryFabricMaintainOptions,
  type MemoryFabricMaintenanceReport,
  type MemoryFabricObservationSource,
  type MemoryFabricRecallOptions,
  type MemoryFabricRecallResult,
  type MemoryFabricRememberInput,
  type MemoryFabricScopeBinding,
  type MemoryFabricScopeBudget,
  type MemoryFabricToolsOptions,
  type MemoryFabricWriteOptions,
  type MemoryNote,
  type MemoryNoteCues,
  type MemoryNoteDate,
  type MemoryNoteDatePrecision,
  type MemoryNoteHit,
  type MemoryNoteKind,
  type MemoryNoteLink,
  type MemoryNoteMetadata,
  type MemoryNotePromotionStamp,
  type MemoryNoteProvenance,
  type MemoryNoteScope,
  parseMemoryNoteMetadata,
} from "./types.js";

// The library surface (plan 188.11 Task 5): what a host reads (config, ledger record names and folds,
// `createMemoryId`). Long-term memory imports the helpers it shares with the session tiers in-package
// (plan 216 Task 5), so none is exported for it. Workers, prompts, tuning constants, flush, commands and the compactor stay inside
// the package; its tests import them by relative path. The package's contributions live in `setup`.

export type {
  MemorySessionComponents,
  MemorySessionConfig,
  MemorySessionConfigInput,
  MemorySystemEviction,
  MemorySystemRehearsalPolicy,
  MemorySystemWorkerConfig,
  RecallLimitsConfig,
  ResolvedMemorySystemConfig,
  ResolvedWorkerSettings,
} from "./config.js";
export {
  type MemorySystemCompactAfterRun,
  type MemorySystemCompactAt,
  type ResolvedCompactAfterRun,
  type ResolvedCompactAt,
  resolveMemorySystemConfig,
} from "./config.js";
export { createMemoryId } from "./ids.js";
export type { ObservationalMemoryLedger } from "./ledger.js";
export {
  activeObservations,
  foldObservationalMemoryLedger,
} from "./ledger.js";
export type {
  RecallBranchPageRequest,
  RecallBranchPageResult,
  RecallEntryPageRequest,
  RecallEntryPageResult,
  RecallPageDetail,
  RecallPageDirection,
} from "./recall.js";
export type {
  ObservationalMemoryContextOptions,
  RecentMessageWindowOptions,
} from "./recent-messages.js";
export { buildObservationalMemoryContextBlocks } from "./recent-messages.js";
export type { EpisodeScope, ScopeSetData } from "./scope.js";
export { SCOPE_SET } from "./scope.js";
// Linked sessions and recorded host events (plan 260.2): the host's reader port, the named refusal, and the config.
export {
  MEMORY_SESSION_READER_SERVICE,
  type MemorySessionEventReport,
  MemorySessionLinkError,
  type MemorySessionLinkErrorCode,
  type MemorySessionLinkOptions,
  type MemorySessionLinkResult,
  type MemorySessionObserveOptions,
  type MemorySessionObserveResult,
  type MemorySessionReader,
  type MemorySessionRecallOptions,
  type MemorySessionRecallRecord,
  type MemorySessionRecallResult,
  type MemorySessionRecordOptions,
  type MemorySessionRecordResult,
  type MemorySessionSourceReport,
  type MemorySessionSourcesConfig,
} from "./sources.js";
export type {
  BoundaryRecordedData,
  EpisodeEndedData,
  EventRecordedData,
  FoldedMemoryDetails,
  MemoryAttribution,
  MemoryBoundary,
  MemoryBoundaryReason,
  MemoryDurable,
  MemoryEventKind,
  MemoryEventStatus,
  MemoryId,
  MemoryObservation,
  MemoryObservationFailure,
  MemoryObservationFallback,
  MemoryObservationSource,
  MemoryRecordedEvent,
  MemoryReleaseReason,
  MemoryRelevance,
  MemorySessionLink,
  MemoryTaskState,
  NotesRecalledData,
  NotesRecalledVia,
  ObservationsRecordedData,
  ObservationsRepeatedData,
  RehearsalHarmPairing,
  RehearsalNoteChannel,
  RehearsalNoteDecision,
  RehearsalNotesKindReport,
  RehearsalNotesReport,
  RehearsalNoteVerdict,
  RehearsalRecordedData,
  RehearsalReport,
  RehearsalTrigger,
  SessionLinkRecordedData,
  SourcesRecordedData,
  TaskStateRecordedData,
} from "./types.js";
export {
  BOUNDARY_RECORDED,
  EPISODE_ENDED,
  EVENT_RECORDED,
  MemorySessionLedgerError,
  memoryObservationFallbackValues,
  NOTES_RECALLED,
  OBSERVATIONS_RECORDED,
  OBSERVATIONS_REPEATED,
  REHEARSAL_RECORDED,
  SESSION_LINK_RECORDED,
  SOURCES_RECORDED,
  TASK_STATE_RECORDED,
} from "./types.js";

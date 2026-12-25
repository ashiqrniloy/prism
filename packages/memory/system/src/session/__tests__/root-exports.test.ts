/**
 * Plan 188.11 Task 5 (moved by plan 216 Task 4): the memory-system root barrel is the stable tier (config, ledger record names and
 * folds, `createMemoryId`) plus long-term memory's stable set (plan 216 Task 5; the helpers the two share are
 * imported in-package, not exported). Workers, prompts, tuning constants, settings, flush, commands and the compactor are package
 * internals, imported by relative path.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  FoldedMemoryDetails,
  MemoryId,
  MemoryObservation,
  MemoryRelevance,
  MemorySystemCompactAt,
  MemorySystemConfig,
  MemorySystemRehearsalPolicy,
  MemorySystemWorkerConfig,
  MemoryTaskState,
  ObservationalMemoryContextOptions,
  ObservationalMemoryLedger,
  ObservationsRecordedData,
  RecallBranchPageRequest,
  RecallBranchPageResult,
  RecallPageDetail,
  RecallPageDirection,
  RecentMessageWindowOptions,
  RehearsalReport,
  ResolvedCompactAt,
  ResolvedMemorySystemConfig,
  SleepJobName,
  SleepJobReport,
  SleepOptions,
  SleepReport,
  SleepStop,
  TaskStateRecordedData,
} from "../../index.js";
import * as barrel from "../../index.js";
import * as ltmBarrel from "../../ltm/public.js";

type _StableTypes = [
  FoldedMemoryDetails,
  MemoryId,
  MemoryObservation,
  MemorySystemCompactAt,
  MemorySystemConfig,
  MemorySystemRehearsalPolicy,
  MemorySystemWorkerConfig,
  MemoryRelevance,
  MemoryTaskState,
  ObservationalMemoryContextOptions,
  ObservationalMemoryLedger,
  ObservationsRecordedData,
  RecallBranchPageRequest,
  RecallBranchPageResult,
  RecallPageDetail,
  RecallPageDirection,
  RecentMessageWindowOptions,
  ResolvedCompactAt,
  ResolvedMemorySystemConfig,
  RehearsalReport,
  // Sleep's options and report (plan 221 Task 2).
  SleepJobName,
  SleepJobReport,
  SleepOptions,
  SleepReport,
  SleepStop,
  TaskStateRecordedData,
];
export type StableTypeCount = _StableTypes["length"];

const STABLE = [
  // The components and the `memory.system` service (plan 216 Task 6).
  "MEMORY_SYSTEM_COMPONENTS",
  "MEMORY_SYSTEM_SERVICE",
  "MemorySystemError",
  "resolveMemorySystemComponents",
  "MemorySessionLedgerError",
  "OBSERVATIONS_RECORDED",
  // Habituation and boundary record types (plan 217 Task 3).
  "OBSERVATIONS_REPEATED",
  "BOUNDARY_RECORDED",
  "SCOPE_SET",
  "TASK_STATE_RECORDED",
  // Rehearsal's episode end and report records (plan 219 Task 2), and the recalled-notes record (Task 5).
  "EPISODE_ENDED",
  "NOTES_RECALLED",
  "REHEARSAL_RECORDED",
  // Linked sessions and recorded host events (plan 260.2 Task 3): their record types, reader port and refusal.
  "SOURCES_RECORDED",
  "SESSION_LINK_RECORDED",
  "EVENT_RECORDED",
  "MEMORY_SESSION_READER_SERVICE",
  "MemorySessionLinkError",
  "activeObservations",
  "buildObservationalMemoryContextBlocks",
  "createMemoryId",
  "default",
  "foldObservationalMemoryLedger",
  // Why an STM record was written without the model (plan 218.3 Task 12).
  "memoryObservationFallbackValues",
  "memorySystemConfigSchema",
  "resolveMemorySystemConfig",
] as const;

const INTERNAL_NAMES = [
  "DEFAULT_STM_INSTRUCTION",
  // Working memory, removed by plan 218.4 Task 3: none of its names is exported again.
  "DEFAULT_WM_INSTRUCTION",
  "WM_RECORDED",
  "OBSERVATIONS_TOMBSTONED",
  "SCOPE_STEP",
  "activeWmItems",
  "MemoryWmItem",
  "WmRecordedData",
  "MemoryTombstone",
  "ScopeProgress",
  "MemorySystemWmPolicy",
  "DEFAULT_REFLECTOR_INSTRUCTION",
  "DEFAULT_DROPPER_INSTRUCTION",
  "DEFAULT_COMPACT_AT_RATIO",
  "FOLDED_MEMORY",
  "OBSERVATIONS_DROPPED",
  "OBSERVATIONS_POOL_TARGET_TOKENS",
  "ObservationalMemoryError",
  "ObservationalMemoryLimitError",
  "measureWorkerJson",
  "resolveMemoryWorkerLimits",
  "runMemoryWorkerLoop",
  "truncateWorkerText",
  "assertNoRemovedFlatKeys",
  "createObservationalCompactor",
  "createObservationalFlush",
  "createObservationalMemoryCommands",
  "createObservationalMemoryCompactor",
  "createObservationalRecallTool",
  "createSessionRecall",
  "createSessionRecallTool",
  "answerSessionRecall",
  "SESSION_RECALL_PARAMETERS",
  "defaultObservationalMemorySettings",
  "dropObservationsToTarget",
  "ledgerOf",
  "mergeObservationalMemoryLedgers",
  "readObservationalMemoryState",
  "recallObservationalMemory",
  "renderObservationalMemory",
  "renderObservationalMemoryView",
  "RenderedObservationalMemoryView",
  "recordCoverage",
  "resolveCompactionThreshold",
  "resolveObservationalMemorySettings",
  "runDropper",
  "runRehearsal",
  "createLtmRehearsalPort",
  "REHEARSAL_SYSTEM",
  "runStm",
  "runWm",
  "runReflector",
  "serializeSourceEntries",
  "ObservationalMemorySettings",
  "ObservationalMemorySettingsInput",
  "ObservationalMemoryContextSettings",
  "ObservationalMemoryContextSettingsInput",
  "ObservationalMemoryDropperPolicy",
  "ObservationalMemoryDropperSettings",
  "ObservationalMemoryDropperSettingsInput",
  "ObservationalMemoryObservationSettings",
  "ObservationalMemoryObservationSettingsInput",
  "ObservationalMemoryReflectionSettings",
  "ObservationalMemoryReflectionSettingsInput",
  "ObservationalMemoryRetrievalSettings",
  "ObservationalMemoryRetrievalSettingsInput",
  "RunDropperOptions",
  "RunObserverOptions",
  "RunWmOptions",
  "RunReflectorOptions",
  "ObservationalFlush",
  "ObservationalFlushDeps",
  "ObservationalFlushResult",
  "ObservationalFlushStatus",
  "ObservationalWorkerKind",
  "RecallKind",
  "RecallMemoryOptions",
  "RecallToolOptions",
  "MemoryCommandDeps",
  "MemoryBlockOptions",
  "BoundedMemoryPayload",
  "CoverageTier",
  "ObservationsDroppedData",
  "RenderObservationalMemoryOptions",
  "ObservationalMemoryProjection",
  "ObservationalMemoryRecord",
  "ObservationalMemoryState",
  "ObservationalMemoryLedgerSource",
  "MemoryRecallResult",
  // Plan 260.2 Task 3: the view's own-branch filter and the resolved source settings stay inside the package.
  "ownObservations",
  "resolveSourceSettings",
  "DEFAULT_SOURCE_SETTINGS",
  "ObservationalCompactorOptions",
  "ObservationalMemoryCompactorOptions",
] as const;

describe("memory-system root exports", () => {
  it("memory_system_root_exports_only_the_stable_sets", () => {
    // The session tiers' stable set plus long-term memory's (checked name by name in `ltm/__tests__/root-exports.test.ts`).
    expect(Object.keys(barrel).sort()).toEqual([...new Set([...STABLE, ...Object.keys(ltmBarrel)])].sort());
  });

  it("memory_system_root_barrel_does_not_name_an_internal", () => {
    const source = readFileSync(fileURLToPath(new URL("../exports.ts", import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    const present = INTERNAL_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(source));
    expect(present).toEqual([]);
  });
});

/**
 * The `ltm` component of `@arnilo/prism-memory-system`: long-term memory (typed notes, scopes, consolidation, lifecycle)
 * behind the `memory.*` tools, a `context.build` block, and per-session state. It was the separate fabric package until
 * plan 216 Task 5.
 *
 * Cost: retrieval is lexical and makes no model call and no embedding call. Every tool call and worker runs only for a
 * session where long-term memory is enabled.
 *
 * ```ts
 * import memorySystem from "@arnilo/prism-memory-system";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({ model: "openai/gpt-5", packages: [memorySystem({ ltm: { semantic: true } })] });
 * ```
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  type HookContext,
  type JsonObject,
  type JsonSchema,
  type Message,
  type PackageAPI,
  type PackageCommand,
  type PackageCommandContext,
  type Secret,
  type SessionContext,
  type SessionEntry,
  type SessionState,
} from "@arnilo/prism";
import { createMemoryVectorStore, type Memory, type MemoryVectorRecord, type VectorStore } from "@arnilo/prism-memory-system/core";
import type { MemorySleepConfig } from "../config.js";
import type { SessionRecall } from "../recall-surface.js";
import {
  createMaintainRetiredCommand,
  createMemorySleepCommand,
  createSleepEntry,
  type SleepOptions,
  type SleepReport,
  sleepLtmOptions,
} from "../sleep/index.js";
import { type PackSummary, readPackSummary } from "../sleep/pack.js";
import {
  type MemoryFabricConfig,
  type ResolvedLifecycleConfig,
  type ResolvedMemoryFabricConfig,
  resolveMemoryFabricConfig,
} from "./config.js";
import { createFabricCitationTracker, createFabricContext, readFabricDeliveryState, resetFabricDeliveryState } from "./context.js";
import { createLongTermMemory, recallIndexedCandidates } from "./create.js";
import { createFabricDecisions } from "./decisions.js";
import { createFabricCues } from "./delivery/cues.js";
import { createFabricPriming } from "./delivery/priming.js";
import { createFabricProbation } from "./delivery/probation.js";
import { createFabricProcedures } from "./delivery/procedures.js";
import { captureAndConfirmRule, createFabricRules, type FabricRules, reconcileRulesFile } from "./delivery/rules.js";
import { createFabricTeam, type FabricTeam, type FabricTeamApproval } from "./delivery/team.js";
import { createFabricTriggers, decideTriggerToolCall } from "./delivery/triggers.js";
import { createFabricDirectory } from "./directory.js";
import { reviewEpisodeEdit } from "./episodes.js";
import {
  createExchangeArchive,
  type ExchangeArchive,
  type ExchangePair,
  exchangeNoteId,
  exchangePairs,
  hasFailedThenPassed,
  messageText,
  summarizeSteps,
} from "./exchanges.js";
import { createFabricFileJail } from "./files.js";
import { fixProcedureFromSteps, fixProcedureId } from "./fix-procedures.js";
import { forgottenQuotesOf } from "./forgotten-quotes.js";
import { createLessonNudges, lessonSignal } from "./lessons.js";
import { createScopeClock, readScopeClockState, SCOPE_CLOCK_COUNTER } from "./lifecycle/clock.js";
import { citationEvidence } from "./lifecycle/evidence.js";
import { createFabricLifecycle, describeNote, type FabricLifecycle, inspectNote, normalizeNoteStatus } from "./lifecycle/index.js";
import { createMemoryLtmPort, MEMORY_LTM_SERVICE } from "./ltm.js";
import { createMemory } from "./memory.js";
import { createNoteNavigator } from "./navigation.js";
import { exportMemoryOkf, importMemoryOkf } from "./okf-bundle.js";
import { reconcileFabricFiles } from "./reconcile.js";
import { createLtmRehearsalPort, FAILURE_TAG_PREFIX, type LtmRehearsalPort } from "./rehearsal-write.js";
import { renderProjectFile } from "./scope/identity.js";
import { createTouchedPathTracker, type TouchedPathTracker, touchedFileTool } from "./scope/touched-paths.js";
import {
  createMemorySkillsProposeCommand,
  createSkillGraduation,
  MEMORY_SKILL_ACCEPT_SERVICE,
  type MemorySkillAcceptHandler,
  type SkillGraduation,
} from "./skills.js";
import { createLongTermMemoryTools } from "./tools.js";
import { TRANSCRIPT_SIGNAL_PATTERNS } from "./transcript-signals.js";
import { type CreateMemoryFabricOptions, type MemoryNoteKind, parseMemoryNoteMetadata, unreadableNoteReason } from "./types.js";

const FABRIC_ENABLED_KEY = "fabric.enabled";
const TOUCHED_PATHS_KEY = "fabric.touchedPaths";
const CUES_STATE_KEY = "fabric.cues";
const PROCEDURES_STATE_KEY = "fabric.procedures";
const EXCHANGE_STATE_KEY = "fabric.exchanges";
const SCOPE_CLOCK_KEY = "fabric.clock";
const DELIVERY_STATE_KEY = "fabric.delivery";
const FABRIC_CONTEXT_HOOK_ID = "memory-fabric:context.build";

/**
 * Sets up the `ltm` component on the memory system's package API (plan 216 Task 5: the fabric moved in as long-term
 * memory). `config` is the `ltm` section of the system config; the hooks, tools, commands and the `memory.ltm` service it
 * registers are the fabric's, unchanged.
 */
/**
 * Sets long-term memory up and returns the port Rehearsal writes through (plan 219 Task 2), or `undefined` when the
 * store did not open. `sessionRecall` is the session tier `memory.recall` and `memory.read` also resolve (plan 219 Task 4).
 */
export async function setupLongTermMemory(
  prism: PackageAPI<unknown>,
  input: MemoryFabricConfig,
  sessionRecall?: SessionRecall,
  /** The `sleep` component (plan 221 Task 2): its config, and where its run is handed to `memory.system.sleep()`. */
  sleep?: { readonly config: MemorySleepConfig; readonly bind: (run: (options?: SleepOptions) => Promise<SleepReport>) => void },
): Promise<LtmRehearsalPort | undefined> {
  const config = resolveMemoryFabricConfig(input);
  if (config.scopeWarning !== undefined) prism.status.note("warn", config.scopeWarning);
  if (config.preset !== undefined) {
    const { name, revision, overridden } = config.preset;
    prism.status.note("info", `memory-fabric: preset ${name} revision ${revision}`);
    // An explicit field replaces the preset's whole value. Turning the archive off contradicts the preset's storage class.
    if (overridden.length > 0) {
      const storage = overridden.includes("exchanges") ? " (the preset's exchange archive is overridden)" : "";
      prism.status.note("warn", `memory-fabric: explicit ${overridden.join(", ")} override preset ${name}${storage}`);
    }
  }
  const enabled = prism.state.session<boolean>(FABRIC_ENABLED_KEY, config.enabled);
  // Touched files arm a `path` note's prior. In memory per session; written once per turn on change.
  const touchedState = prism.state.session<JsonObject>(TOUCHED_PATHS_KEY, { paths: [] });
  const touchedTrackers = new Map<string, TouchedPathTracker>();
  // A tool's declared kind (`ToolKind`), read from the registry; undefined when it declares none or is not listed.
  const toolKind = (tool: string): string | undefined => {
    try {
      return prism.tools.list().find((candidate) => candidate.name === tool)?.kind;
    } catch {
      return undefined;
    }
  };
  const touchedFor = (session: SessionContext): TouchedPathTracker => {
    let tracker = touchedTrackers.get(session.id);
    if (tracker === undefined) {
      tracker = createTouchedPathTracker({
        root: config.scopes.project?.root ?? config.tools.root ?? process.cwd(),
        // A host's file tools count by their declared kind (plan 220.1 Task 8), as test-after-edit does.
        isFileTool: (tool) => touchedFileTool(tool, toolKind(tool)),
        store: { get: () => touchedState.get(session), set: (value) => touchedState.set(session, { paths: [...value.paths] }) },
      });
      touchedTrackers.set(session.id, tracker);
    }
    return tracker;
  };
  const touchedPathsFor = (sessionId: string): readonly string[] => touchedTrackers.get(sessionId)?.paths() ?? [];

  // Indexed notes are always available; retrieval is lexical.
  const indexedNotes = (): boolean => config.semantic;

  const sqliteFile =
    config.store !== "memory" && "sqlite" in config.store && config.tools.root
      ? relative(resolve(config.tools.root), config.store.sqlite.path).split(sep).join("/")
      : undefined;
  // The markdown store's own tree is never mirrored as `file` notes or listed by the file reconcile.
  const notesRel =
    typeof config.store === "object" && "markdown" in config.store && config.tools.root
      ? relative(resolve(config.tools.root), config.store.markdown.dir).split(sep).join("/")
      : undefined;
  const stores = await resolveStore(prism, config);
  if (!stores) return undefined;
  const { vectorStore } = stores;
  if (stores.close) {
    const close = stores.close;
    prism.onDispose(() => close());
  }

  // One Memory per active scope over the shared stores; active is narrowest first (project, agent, user).
  const memories = config.scopes.active.map((scope) => ({
    level: scope.level,
    memory: createMemory({
      tenantId: config.scopes.tenantId,
      resourceId: scope.resourceId,
      threadId: config.scopes.threadId,
      vectorStore,
      lexicalFieldWeights: config.retrieval.fields,
      ...(config.limits === undefined ? {} : { limits: config.limits }),
    }),
  }));
  const memory = memories[0]!.memory;
  // The scope ordinal this process ranks against; the tick below refreshes it once per session.
  let sessionClock = 0;
  // Opt-in decision gates bind one decisions-capable client at setup. Absent keeps every incumbent.
  const decisions =
    config.decisions === false
      ? undefined
      : createFabricDecisions({ config: config.decisions, client: prism.models.decisions(config.decisions.model) });
  const fabricOptions: CreateMemoryFabricOptions = {
    onRecall: prism.services.consume<CreateMemoryFabricOptions["onRecall"]>("memory-fabric.diagnostics"),
    memory,
    scopes: memories,
    episodes: config.episodes,
    notify: (message) => prism.status.note("warn", message),
    ...(config.consolidate === undefined ? {} : { consolidate: config.consolidate }),
    ...(config.workerLimits === undefined ? {} : { workerLimits: config.workerLimits }),
    activation: config.retrieval,
    touchedPaths: touchedPathsFor,
    lifecycle: config.lifecycle,
    clock: () => sessionClock,
  };
  // The team store: a checked-in `.prism/memory/` the fabric recalls as scope `team`. Its derived
  // index lives under tools.root, so the repository holds notes only (plan 188.5 Task 3).
  const teamProject = config.scopes.project;
  let team: FabricTeam | undefined;
  if (config.team && config.semantic && teamProject !== undefined && config.tools.root !== undefined) {
    if (existsSync(config.team.dir) && vectorStore.scanMetadata !== undefined) {
      team = await createFabricTeam({
        options: config.team,
        index: join(config.tools.root, ".team-index", `${teamProject.resourceId.split("--").at(-1)}.sqlite`),
      });
      prism.onDispose(() => team?.close());
      if (team.quarantined > 0) {
        prism.status.note("warn", `memory-fabric: ${team.quarantined} team note(s) quarantined by the trust scan`);
      }
    }
  } else if (config.team && config.tools.root === undefined) {
    prism.status.note("warn", "memory-fabric: team memory needs tools.root for its index; team store is off");
  }
  // The read-only long-term-memory port a consumer outside memory (the wiki) reads through (plan 216 Task 3). It has
  // no write member; the team scope is listed when the team store is on.
  if (config.semantic) {
    prism.services.provide(
      MEMORY_LTM_SERVICE,
      createMemoryLtmPort({
        scopes: () => [
          ...memories.map((binding) => ({ level: binding.level, memory: binding.memory, store: vectorStore })),
          ...(team === undefined ? [] : [{ level: "team" as const, memory: team.memory, store: team.store }]),
        ],
      }),
    );
  }
  // Skill graduation (plan 220 Task 3), built below; Sleep's `skills` job (plan 221 Task 5) reads it at run time.
  let skillGraduation: SkillGraduation | undefined;
  const fabric = createLongTermMemory({
    ...fabricOptions,
    queryExpansion: config.recall.expansion,
    recallWindow: config.recall.window,
    vectorStore,
    ...(sleep === undefined
      ? {}
      : {
          sleep: {
            ...sleepLtmOptions(prism, sleep.config),
            // The derivable gate of Sleep's writes reads the same project root as Rehearsal's.
            root: config.scopes.project?.root ?? config.tools.root ?? process.cwd(),
            // Plan 221 Task 5: the triggers job runs only where triggers fire, and a change rebuilds their index.
            triggers: {
              ...(sleep.config.triggers?.minPairings === undefined ? {} : { minPairings: sleep.config.triggers.minPairings }),
              enabled: () => (config.triggers && triggers !== undefined ? { extinctAfter: config.triggers.extinctAfter } : false),
              onChanged: () => triggers?.invalidate(),
            },
            skills: { graduation: () => skillGraduation },
          },
        }),
    ...(team === undefined ? {} : { readOnlyScopes: [{ level: "team" as const, memory: team.memory }] }),
  });
  // `project.md` records the identity and every root this checkout has been seen at. The markdown
  // store holds the file; the other stores keep the identity only in config.
  if (config.scopes.project !== undefined && stores.updateResourceFile !== undefined) {
    const project = config.scopes.project;
    await stores.updateResourceFile({ tenantId: config.scopes.tenantId, resourceId: project.resourceId }, "project.md", (current) =>
      renderProjectFile(project, current),
    );
  }
  const lifecycle = createFabricLifecycle(memory);
  // Plan 210 Task 5 (a): a use is recorded on the lifecycle of the scope that owns the note, against that scope's own
  // clock. Each scope's `get` returns only its own notes, so routing every event to every scope touches each note once.
  const scopeLifecycles = memories.map((binding, index) => ({
    resourceId: config.scopes.active[index]!.resourceId,
    memory: binding.memory,
    lifecycle: index === 0 ? lifecycle : createFabricLifecycle(binding.memory),
  }));
  const scopeClocks = new Map<string, number>();
  // Lifecycle metadata writes are read-modify-write patches: a turn's background lifecycle task and Rehearsal's note
  // decisions (plan 219 Task 5) run one at a time, so a retrieval count never overwrites a use recorded beside it.
  let lifecycleTail: Promise<unknown> = Promise.resolve();
  const lifecycleWrites = <T>(task: () => Promise<T>): Promise<T> => {
    const run = lifecycleTail.then(task, task);
    lifecycleTail = run.catch(() => undefined);
    return run;
  };
  // The scope clock measures decay and archival in sessions worked, not calendar days (plan 188.4).
  const scopeClock =
    vectorStore.scopeCounter === undefined ? undefined : createScopeClock(vectorStore.scopeCounter, config.scopes.tenantId);
  const scopeClockState = prism.state.session<JsonObject>(SCOPE_CLOCK_KEY, { counted: [] });
  const activeResourceIds = config.scopes.active.map((scope) => scope.resourceId);
  if (scopeClock === undefined) {
    prism.status.note("info", "memory-fabric: the store has no scopeCounter; the scope clock stays at 0");
  }
  let warnedClock = false;
  // One ordinal serves the whole process: every session ticks the same active resources, so two
  // concurrent sessions differ by one and the newest value is the closer estimate.
  const clockResourceId = activeResourceIds[0]!;
  const tickScopeClock = async (session: SessionContext, signal?: AbortSignal): Promise<void> => {
    if (scopeClock === undefined) return;
    const counted = readScopeClockState(scopeClockState.get(session)).counted;
    const options = signal === undefined ? {} : { signal };
    try {
      if (!activeResourceIds.every((resourceId) => counted.includes(resourceId))) {
        const ticked = await scopeClock.tick(counted, activeResourceIds, options);
        await scopeClockState.set(session, { counted: [...ticked.counted] });
      }
      sessionClock = await scopeClock.read(clockResourceId, options);
      scopeClocks.set(clockResourceId, sessionClock);
      for (const resourceId of activeResourceIds.slice(1)) scopeClocks.set(resourceId, await scopeClock.read(resourceId, options));
    } catch (error) {
      // A failed counter write never blocks the turn: recall and writes stay unaffected.
      if (!warnedClock) {
        warnedClock = true;
        prism.status.note("warn", `memory-fabric: scope clock write failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  };
  // Per-session evidence cursors: the last entry a turn credited, so no correction counts twice.
  const evidenceCursor = new Map<string, string>();
  const helpedNotes = new Map<string, Set<string>>();
  // Adaptive passive delivery is per session: pointers by default, excerpts after two cued turns
  // without a memory tool call. Any memory.* call resets it (plan 202 Task 10).
  const deliveryState = prism.state.session<JsonObject>(DELIVERY_STATE_KEY, {
    mode: "pointers",
    cueTurns: 0,
    reason: "start",
  });
  // Every priming mechanism under one section (plan 220 Task 5): directory, rules, cues, the passive tail, scope.
  const priming = config.delivery.priming;
  // Confirmed rule capture is a config field (`delivery.priming.rules.capture`); the coding preset turns it on.
  const ruleCapture = priming.rules !== false && priming.rules.capture === "confirm";
  // Capture reads the archived user turn, so without the exchange archive it can never fire (plan 210 Task 2).
  if (ruleCapture && !config.exchanges.enabled)
    prism.status.note(
      "warn",
      "memory-fabric: delivery.priming.rules.capture needs the exchange archive (exchanges); no rule will be captured",
    );
  // The directory is recomputed only after a write bumped the memory's version; the startup reconcile
  // writes through the store directly, so it invalidates by hand.
  const directory = priming.directory
    ? {
        options: priming.directory,
        source: createFabricDirectory({
          memory,
          memories,
          stopWords: priming.directory.stopWords,
          ...(config.tools.root
            ? {
                files: createFabricFileJail(config.tools.root, {
                  ...(config.tools.maxFileBytes === undefined ? {} : { maxFileBytes: config.tools.maxFileBytes }),
                  ...(config.tools.maxViewEntries === undefined ? {} : { maxViewEntries: config.tools.maxViewEntries }),
                }),
                exclude: (path: string) => sqliteFile !== undefined && (path === sqliteFile || path.startsWith(`${sqliteFile}-`)),
              }
            : {}),
        }),
      }
    : undefined;

  // Standing rules: the always-loaded block, in the prefix and stable between rebuilds, and the
  // editable `rules.md` per scope. They need the store's metadata scan; without one they are off.
  const rules: FabricRules | undefined =
    priming.rules && vectorStore.scanMetadata !== undefined
      ? createFabricRules({
          options: priming.rules,
          scanMetadata: vectorStore.scanMetadata.bind(vectorStore),
          scopes: memories.filter(
            (binding): binding is { readonly level: "user" | "project"; readonly memory: Memory } =>
              binding.level === "user" || binding.level === "project",
          ),
          storageWeights: config.lifecycle.storageWeights,
          ...(stores.writeDerivedFile === undefined
            ? {}
            : { writeFile: (scope, content, writeOptions) => stores.writeDerivedFile!(scope, "rules.md", content, writeOptions) }),
          notify: (message) => prism.status.note("warn", message),
        })
      : undefined;
  if (priming.rules && vectorStore.scanMetadata === undefined) {
    prism.status.note("info", "memory-fabric: the store has no scanMetadata; standing rules are off");
  }

  // Path cues: a path-scoped note shows once, when a file tool touches a matching file. It needs
  // the project scope (path notes live there) and the store's metadata scan; `semantic: false`
  // means no indexed notes exist, so there is nothing to cue.
  const cueState = prism.state.session<JsonObject>(CUES_STATE_KEY, { injected: [] });
  const projectMemory = memories.find((binding) => binding.level === "project")?.memory;
  const cues =
    priming.cues && config.semantic && vectorStore.scanMetadata !== undefined && projectMemory !== undefined
      ? createFabricCues({
          memory: projectMemory,
          options: priming.cues,
          scanMetadata: vectorStore.scanMetadata.bind(vectorStore),
          state: {
            get: (session) => cueState.get(session),
            set: (session, value) => cueState.set(session, { injected: [...value.injected] }),
          },
          storageWeights: config.lifecycle.storageWeights,
          decay: config.lifecycle.decay,
          clock: () => sessionClock,
        })
      : undefined;

  // Probation (plan 219 Task 5): unverified candidates once per session; candidate-procedure pointers share its allowance.
  const probationChannel =
    config.delivery.probation === false ? undefined : createFabricProbation(fabric.recall, config.delivery.probation);
  // Procedures by cue (plan 220 Task 2): off by default; the project and user scopes, one metadata scan per write version.
  const procedureState = prism.state.session<JsonObject>(PROCEDURES_STATE_KEY, { delivered: [], pending: [] });
  const sessionTools = new Map<string, Set<string>>();
  const procedures =
    config.delivery.procedures && config.semantic && vectorStore.scanMetadata !== undefined
      ? createFabricProcedures({
          scopes: memories.filter((binding) => binding.level === "project" || binding.level === "user"),
          options: config.delivery.procedures,
          scanMetadata: vectorStore.scanMetadata.bind(vectorStore),
          state: {
            get: (session) => procedureState.get(session),
            set: (session, value) =>
              procedureState.set(session, {
                delivered: [...value.delivered],
                pending: value.pending.map((use) => ({ id: use.id, after: use.after, read: use.read })),
              }),
          },
          ...(probationChannel === undefined
            ? {}
            : {
                probation: (sessionId: string) => probationChannel.allowance(sessionId),
                onPointer: (sessionId: string, tokens: number) => probationChannel.spend(sessionId, tokens),
              }),
          storageWeights: config.lifecycle.storageWeights,
        })
      : undefined;

  // Conditioned responses (plan 220 Task 4): off by default; the project and user scopes, one scan per write version.
  const triggers =
    config.triggers && config.semantic && vectorStore.scanMetadata !== undefined
      ? createFabricTriggers({
          scopes: memories.filter((binding) => binding.level === "project" || binding.level === "user"),
          options: config.triggers,
          scanMetadata: vectorStore.scanMetadata.bind(vectorStore),
          // Sensitization (plan 220 Task 6) raises these triggers for a few turns after a severe failure.
          sensitization: config.sensitization,
          root: config.scopes.project?.root ?? config.tools.root ?? process.cwd(),
          // Test-after-edit keys on what a tool is, not its name (plan 220.1 Task 4): a declared `kind: "edit"`, or the
          // names `edit`/`write` for a tool that declares no kind. Memory's own tools write notes, not files.
          isEditTool: (tool) => {
            if (tool.startsWith("memory.")) return false;
            const kind = toolKind(tool);
            return kind === undefined ? tool === "edit" || tool === "write" : kind === "edit";
          },
        })
      : undefined;
  if (config.triggers && triggers === undefined)
    prism.status.note("info", "memory-fabric: conditioned responses need indexed notes and a store with scanMetadata; triggers are off");
  // A stated trigger is captured from the archived user turn, as a rule is; lessons and Rehearsal still write them.
  if (triggers !== undefined && !config.exchanges.enabled)
    prism.status.note("info", "memory-fabric: triggers are not captured from user statements without the exchange archive (exchanges)");
  // The arguments of each started call, by call id, so a completed lesson insert can be read (bounded per session).
  const startedCalls = new Map<string, Map<string, { readonly name: string; readonly args: unknown }>>();
  let warnedTrigger = false;
  const triggerFault = (error: unknown): void => {
    if (warnedTrigger) return;
    warnedTrigger = true;
    prism.status.note(
      "warn",
      `memory-fabric: a trigger check failed and abstained (${error instanceof Error ? error.message : String(error)})`,
    );
  };

  // Defer until every package has provided its services; disposal drains the pass before closing stores.
  let reconcile: Promise<void> | undefined;
  if (config.tools.root && config.semantic) {
    const controller = new AbortController();
    let warnedWikiOverlap = false;
    reconcile = (async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (controller.signal.aborted) return;
      const deadline = setTimeout(() => controller.abort(), memory.limits.rebuildMs);
      try {
        await reconcileFabricFiles({
          memory,
          vectorStore,
          root: config.tools.root!,
          maxFileBytes: config.tools.maxFileBytes,
          sqlitePath: [
            ...(config.store !== "memory" && "sqlite" in config.store ? [config.store.sqlite.path] : []),
            // The team index sits under tools.root; never mirror its SQLite file as a `file` note.
            ...(team === undefined ? [] : [team.index]),
          ],
          ...(notesRel === undefined ? {} : { notesDir: notesRel }),
          onSkipWikiRoot: (skippedPath) => {
            if (warnedWikiOverlap) return;
            warnedWikiOverlap = true;
            prism.status.note(
              "warn",
              `memory-fabric: skipped wiki store directory under ltm.tools.root (${JSON.stringify(skippedPath.slice(0, 80))}); configure wiki.root outside ltm.tools.root`,
            );
          },
          signal: controller.signal,
        });
      } catch {
        prism.status.note("warn", "memory-fabric: startup file reconcile incomplete");
      } finally {
        clearTimeout(deadline);
        directory?.source.invalidate();
      }
    })();
    prism.onDispose(async () => {
      controller.abort();
      await reconcile;
    });
  }

  const recall = fabric.recall;

  /** `memory.read` by id looks in every active scope, narrowest first, through each scope's own read filters. */
  const readNotesAcrossScopes = async (ids: readonly string[], signal?: AbortSignal): Promise<readonly MemoryVectorRecord[]> => {
    const found = new Map<string, MemoryVectorRecord>();
    for (const binding of memories) {
      const missing = ids.filter((id) => !found.has(id));
      if (missing.length === 0) break;
      for (const record of await binding.memory.get(missing, signal === undefined ? {} : { signal })) {
        if (!found.has(record.id)) found.set(record.id, record);
      }
    }
    return [...found.values()];
  };

  /** True when a scope's records say one of the notes was forgotten, held, corrected or had its consent withdrawn. */
  const withheldInAnyScope = async (ids: readonly string[]): Promise<boolean> => {
    for (const binding of memories) {
      const listed = (await binding.memory.listInvalidated?.()) ?? [];
      if (listed.some((entry) => ids.includes(entry.id))) return true;
    }
    return false;
  };

  // The exchange archive (plan 188.9 Task 7): verbatim turns in the scope resolved at setup. Off by
  // default; the write runs in the background and makes no model or embedding call.
  const exchangeState = prism.state.session<JsonObject>(EXCHANGE_STATE_KEY, { archived: 0 });
  // A tool's declared argument names, read lazily from the effective registry (it is not readable during
  // setup) and cached: the step summary reads the schema, not the tool's name.
  const declaredFields = new Map<string, ReadonlySet<string> | undefined>();
  const declaredArgumentFields = (tool: string): ReadonlySet<string> | undefined => {
    if (declaredFields.has(tool)) return declaredFields.get(tool);
    let fields: ReadonlySet<string> | undefined;
    try {
      const properties = prism.tools.list().find((candidate) => candidate.name === tool)?.parameters?.properties;
      if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) fields = new Set(Object.keys(properties));
    } catch {
      fields = undefined;
    }
    declaredFields.set(tool, fields);
    return fields;
  };
  const exchangeArchive = config.exchanges.enabled
    ? createExchangeArchive({
        remember: fabric.remember,
        exists: async (id) => (await readNotesAcrossScopes([id])).length > 0,
        // A read finds no forgotten, held or withdrawn note, and its text must not come back from the transcript.
        withheld: withheldInAnyScope,
        maxTextChars: memory.limits.maxEntryTextChars,
        scope: config.exchanges.scope,
        redactQuotes: (text) => forgottenQuotesOf(fabric)?.redact(text) ?? text,
        ...(config.exchanges.steps === false
          ? {}
          : {
              steps: {
                maxSteps: config.exchanges.steps.maxSteps,
                argumentFields: declaredArgumentFields,
                outcomePatterns: TRANSCRIPT_SIGNAL_PATTERNS.outcomes,
              },
            }),
      })
    : undefined;
  let stepsDropped = 0;
  const FIX_PROCEDURE_KINDS: ReadonlySet<MemoryNoteKind> = new Set(["procedure"]);
  // Plan 220.1 Task 12.5: the fix procedure lives in the narrowest scope procedures are delivered from.
  const fixScope = (["project", "user"] as const).find((level) => memories.some((binding) => binding.level === level));
  const writeFixProcedure = async (sessionId: string, pair: ExchangePair, signal: AbortSignal): Promise<void> => {
    if (fixScope === undefined) return;
    const fix = fixProcedureFromSteps(
      summarizeSteps(pair.between ?? [], { argumentFields: declaredArgumentFields }),
      TRANSCRIPT_SIGNAL_PATTERNS.outcomes,
    );
    if (fix === undefined) return;
    const binding = memories.find((entry) => entry.level === fixScope)!;
    // One key, either writer: the deterministic id first, then any current procedure with the key (Rehearsal's).
    let id = fixProcedureId(fixScope, fix.key);
    if ((await readNotesAcrossScopes([id], signal)).length === 0) {
      const keyTerm = `prismnotekey${createHash("md5").update(fix.key).digest("hex")}`;
      const same = (
        await recallIndexedCandidates(binding.memory, keyTerm, FIX_PROCEDURE_KINDS, Date.now(), 8, { recallWindow: 8, signal })
      ).find(({ metadata }) => metadata.key === fix.key && metadata.status !== "retired");
      if (same !== undefined) id = same.hit.id;
    }
    if ((await readNotesAcrossScopes([id], signal)).length > 0) {
      // The same fix again: a success on the procedure already written, not a second note and not a use.
      await lifecycleWrites(async () => {
        for (const scope of scopeLifecycles) {
          if ((await scope.lifecycle.recordProcedureOutcome(id, true, { signal })).recorded) break;
        }
      });
      return;
    }
    await fabric.remember(
      {
        kind: "procedure",
        id,
        content: fix.text,
        scope: fixScope,
        session: sessionId,
        sourceEntryIds: fix.sourceEntryIds,
        // The evidence is this turn's archived exchange (tagged `outcome:fixed`), as a lesson cites one.
        evidence: [exchangeNoteId(sessionId, pair.user.id, pair.assistant.id, 0)],
        when: fix.when,
        steps: fix.steps,
        key: fix.key,
        tags: [`${FAILURE_TAG_PREFIX}${fix.signature}`],
      },
      { sessionId, status: "candidate", generatedBy: "host", signal },
    );
  };
  const lessonNudges =
    exchangeArchive !== undefined && config.lessons.nudge
      ? createLessonNudges({ minTurnsBetween: config.lessons.minTurnsBetweenNudges })
      : undefined;

  // --- tools: `when` gates visibility and callability per session (the kernel blocks hidden calls).
  const tracker = createFabricCitationTracker();
  const tools = createLongTermMemoryTools({
    modes: config.retrieval.modes,
    metamemory: config.retrieval.metamemory,
    recallWindow: config.recall.window,
    memory,
    remember: fabric.remember,
    recall,
    forget: fabric.forget,
    ...(decisions === undefined ? {} : { decisions }),
    isIndexedNotesAvailable: indexedNotes,
    tracker,
    readNotes: readNotesAcrossScopes,
    // Plan 210 Task 2: the same cross-scope routing `createLongTermMemory().tools()` has. Without these the package's
    // `memory.read { around | session }` never navigated, and `memory.replace { id, pin }` ignored `pin` and missed
    // a note outside the narrowest scope.
    noteMemory: async (id, signal) => {
      for (const binding of memories)
        if ((await binding.memory.getEntry(id, signal === undefined ? {} : { signal })) !== undefined) return binding.memory;
      return undefined;
    },
    navigateNotes: createNoteNavigator({
      memories: memories.map((binding) => binding.memory),
      vectorStore,
      notify: (message) => prism.status.note("warn", message),
    }),
    scopeLevel: memories[0]!.level,
    scopeLevels: [...memories.map((binding) => binding.level), ...(team === undefined ? [] : (["team"] as const))],
    ...(directory ? { directory } : {}),
    lifecycle: {
      verify: (id, signal) => fabric.verify(id, signal === undefined ? {} : { signal }),
      pin: (id, pinned, signal) => fabric.pin(id, pinned, signal === undefined ? {} : { signal }),
    },
    touchedPaths: touchedPathsFor,
    // The epoch's primed notes (plan 220 Task 5), read when the tool runs: the projection is built after the tools.
    primed: (sessionId: string) => projection.primed(sessionId),
    cues: { time: config.retrieval.time, context: config.retrieval.context },
    ...(sessionRecall === undefined ? {} : { session: sessionRecall, ltmActive: (context: SessionContext) => enabled.get(context) }),
  })(config.tools);
  for (const tool of tools) {
    // One recall surface (plan 219 Task 4): `memory.recall` stays visible while either tier is on for the session.
    const visible =
      tool.name === "memory.recall" && sessionRecall !== undefined
        ? (context: SessionContext) => enabled.get(context) || sessionRecall.enabled(context)
        : (context: SessionContext) => enabled.get(context);
    prism.tools.register(tool, { when: visible });
  }

  const projection = createFabricContext(
    memory,
    recall,
    config.semantic ? priming.inject : false,
    {},
    directory,
    tracker,
    touchedPathsFor,
    rules,
    cues,
    memories.map(({ memory }) => memory),
    deliveryState,
    decisions,
    lessonNudges,
    config.recall.window,
    probationChannel === undefined
      ? undefined
      : {
          channel: probationChannel,
          ...(sessionRecall?.recordNotes === undefined
            ? {}
            : { delivered: (session: SessionContext, ids: readonly string[]) => sessionRecall.recordNotes!(session, "probation", ids) }),
        },
    config.retrieval.time,
    procedures === undefined
      ? undefined
      : {
          delivery: procedures,
          tools: (sessionId: string) => [...(sessionTools.get(sessionId) ?? [])],
          ...(sessionRecall?.scope === undefined ? {} : { scope: (session: SessionContext) => sessionRecall.scope!(session) }),
        },
    triggers === undefined ? undefined : { delivery: triggers, fault: triggerFault },
    // Scope pre-activation (plan 220 Task 5): needs the session tier's episode scope and indexed notes.
    priming.scope !== false && config.semantic && sessionRecall?.scope !== undefined
      ? {
          delivery: createFabricPriming({ recall, options: priming.scope, exemplar: priming.exemplar }),
          scope: (session: SessionContext) => sessionRecall.scope!(session),
        }
      : undefined,
  );
  // A person's edit of `rules.md` is folded into notes once per session, before the first block is built.
  const rulesReconciled = new Set<string>();
  let warnedRules = false;
  const reconcileRulesOnce = async (session: SessionContext, signal: AbortSignal | undefined): Promise<void> => {
    if (rules === undefined || stores.readDerivedFile === undefined || rulesReconciled.has(session.id)) return;
    rulesReconciled.add(session.id);
    try {
      for (const binding of memories) {
        if (binding.level !== "user" && binding.level !== "project") continue;
        const level = binding.level;
        if (!priming.rules) continue;
        if (!priming.rules.scopes.includes(level)) continue;
        const lifecycleForScope = createFabricLifecycle(binding.memory);
        const report = await reconcileRulesFile({
          binding: { level, memory: binding.memory },
          kinds: priming.rules.kinds,
          read: (scope) => stores.readDerivedFile!(scope, "rules.md"),
          redact: (text) => rules.redact(text),
          remember: (input, options) =>
            fabric.remember(input, { sessionId: session.id, ...options, ...(signal === undefined ? {} : { signal }) }),
          pin: (id) => fabric.pin(id, true, signal === undefined ? {} : { signal }),
          retire: (id) => lifecycleForScope.supersede(id, signal === undefined ? {} : { signal }),
          rewrite: (rewriteSignal) => rules.rewrite(rewriteSignal),
          ...(signal === undefined ? {} : { signal }),
        });
        if (report.edited) {
          prism.status.note(
            "info",
            `memory-fabric: rules.md edit applied (${report.added} added, ${report.updated} changed, ${report.retired} retired${report.refused > 0 ? `, ${report.refused} refused by the trust scan or a write` : ""})`,
          );
        }
      }
    } catch (error) {
      // A failed reconcile leaves the file as the person wrote it; the next session retries it whole.
      if (warnedRules) return;
      warnedRules = true;
      prism.status.note("warn", `memory-fabric: reconciling rules.md failed (${error instanceof Error ? error.message : String(error)})`);
    }
  };
  prism.hooks.on(
    "context.build",
    async (draft, context) => {
      await reconcile;
      if (!context.session || !enabled.get(context.session)) return undefined;
      // First context.build of the session ticks each active scope once; session state carries it across a restore.
      await tickScopeClock(context.session);
      await reconcileRulesOnce(context.session, context.signal);
      return projection.build(draft, context);
    },
    { id: FABRIC_CONTEXT_HOOK_ID, priority: -1_100 },
  );
  prism.hooks.on("message.delta", (event, context) => projection.observe(event.content, context));
  prism.hooks.on("tool.started", async (event, context) => {
    const session = context.session;
    if (!session || !enabled.get(session)) return;
    touchedFor(session).record({ name: event.call.name, arguments: event.call.arguments });
    if (triggers !== undefined) {
      const calls = startedCalls.get(session.id) ?? new Map<string, { readonly name: string; readonly args: unknown }>();
      calls.set(event.call.id, { name: event.call.name, args: event.call.arguments });
      const oldest = calls.size > 64 ? calls.keys().next().value : undefined;
      if (oldest !== undefined) calls.delete(oldest);
      startedCalls.set(session.id, calls);
      try {
        await triggers.onPaths(session.id, touchedPathsFor(session.id), context.signal);
      } catch (error) {
        triggerFault(error);
      }
    }
    if (procedures !== undefined) {
      const seen = sessionTools.get(session.id) ?? new Set<string>();
      seen.add(event.call.name);
      sessionTools.set(session.id, seen);
    }
    // Observed tool use is the only signal; no model-catalog tier is available (R10).
    if (event.call.name.startsWith("memory.")) await resetFabricDeliveryState(deliveryState, session);
  });
  // A completed turn is archived once the reply is on the branch (`message.completed` fires after
  // the append; `turn.completed` fires inside the provider round, before it). Tool rounds are not
  // exchanges, so an assistant message carrying a `tool_call` is skipped.
  // The entry id is not in the event; match the persisted message by id, then by its text. A mock
  // or provider that omits a message id still archives the reply that just completed.
  const completedPair = (entries: readonly SessionEntry[], message: Message): ExchangePair | undefined => {
    const text = message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n")
      .trim();
    const assistant =
      (message.id === undefined ? undefined : entries.find((entry) => entry.message !== undefined && entry.message.id === message.id)) ??
      [...entries].reverse().find((entry) => entry.message?.role === "assistant" && messageTextMatches(entry.message, text));
    return assistant === undefined ? undefined : exchangePairs(entries).find((item) => item.assistant.id === assistant.id);
  };
  prism.hooks.on("message.completed", async (event, context) => {
    const session = context.session;
    if (exchangeArchive === undefined || !session || !enabled.get(session)) return;
    const message = event.message;
    if (message.role !== "assistant" || message.content.some((block) => block.type === "tool_call")) return;
    const replyText = message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
    if (!replyText) return;
    // The lesson signal is read before the hook returns, so the very next request can carry the nudge.
    if (lessonNudges !== undefined) {
      const entries = await session.entries();
      const pair = completedPair(entries, message);
      if (pair !== undefined) {
        const fixed =
          config.exchanges.steps !== false &&
          hasFailedThenPassed(
            summarizeSteps(pair.between ?? [], { argumentFields: declaredArgumentFields }),
            TRANSCRIPT_SIGNAL_PATTERNS.outcomes,
          );
        lessonNudges.completed(
          session.id,
          lessonSignal(entries, pair, { fixed }),
          exchangeNoteId(session.id, pair.user.id, pair.assistant.id, 0),
        );
      }
    }
    session.background("fabric.exchange", async (signal) => {
      const entries = await session.entries();
      const pair = completedPair(entries, message);
      if (pair === undefined) return;
      const report = await exchangeArchive.pair(pair, { sessionId: session.id, signal });
      stepsDropped += report.stepsDropped;
      if (report.refused.trust + report.refused.secret > 0) {
        prism.status.note(
          "warn",
          `memory-fabric: ${report.refused.trust + report.refused.secret} exchange(s) refused by the trust scan or redactor; not archived`,
        );
      }
      if (report.archived > 0 && (ruleCapture || triggers !== undefined)) {
        const turnText = messageText(pair.user.message);
        const lifecycleFor = (level: "user" | "project") => {
          const binding = memories.find((entry) => entry.level === level);
          return binding === undefined ? undefined : createFabricLifecycle(binding.memory);
        };
        try {
          await captureAndConfirmRule({
            sessionId: session.id,
            userText: turnText,
            userEntryId: pair.user.id,
            assistantEntryId: pair.assistant.id,
            ui: prism.host.ui,
            gate: decisions === undefined ? undefined : await decisions.evaluateTurn({ text: turnText }),
            remember: (input, options) => fabric.remember(input, options),
            verify: (id) => fabric.verify(id, { signal }),
            pin: (id) => fabric.pin(id, true, { signal }),
            supersede: async (id) => {
              for (const level of ["project", "user"] as const) {
                if (await lifecycleFor(level)?.supersede(id, { signal })) return true;
              }
              return false;
            },
            activeRules: async (level) => rules?.activeRules(level, signal) ?? [],
            triggers: triggers !== undefined,
            rules: ruleCapture,
            signal,
          });
        } catch (error) {
          if (signal.aborted) throw error;
          prism.status.note("warn", `memory-fabric: rule capture failed (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      // Plan 220.1 Task 12.5: a failed-then-passed outcome command in this turn's steps is a procedure candidate,
      // written without a model call; once per archived exchange, so a re-archive never counts it twice.
      if (report.archived > 0 && procedures !== undefined && config.exchanges.steps !== false) {
        try {
          await writeFixProcedure(session.id, pair, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          prism.status.note("warn", `memory-fabric: fix procedure not written (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      if (report.archived > 0) {
        const state = readExchangeState(exchangeState.get(session));
        await exchangeState.set(session, { cursor: pair.assistant.id, archived: state.archived + report.archived });
      }
    });
  });
  prism.hooks.on("compaction.completed", (_event, context) => projection.refresh(context.sessionId));
  prism.hooks.on("session.closed", (_event, context) => {
    projection.forget(context.sessionId);
    touchedTrackers.delete(context.sessionId);
    evidenceCursor.delete(context.sessionId);
    rulesReconciled.delete(context.sessionId);
    helpedNotes.delete(context.sessionId);
    cues?.forget(context.sessionId);
    sessionTools.delete(context.sessionId);
    triggers?.forget(context.sessionId);
    startedCalls.delete(context.sessionId);
    tracker.clear?.(context.sessionId);
  });
  // Conditioned responses (plan 220 Task 4). Escalate-only (I10): the decision is `{ ask }` or nothing, never allow,
  // deny, rewrite or respond, and never a throw (the kernel reads a throwing tool.call handler as a deny).
  if (triggers !== undefined) {
    const settleTriggers = (session: SessionContext): void => {
      const outcomes = triggers.takeOutcomes(session.id);
      if (outcomes.length === 0) return;
      session.background("fabric.triggers", (signal) =>
        lifecycleWrites(async () => {
          for (const scope of scopeLifecycles) {
            for (const outcome of outcomes) {
              const result = await scope.lifecycle.recordTriggerOutcome(outcome.id, outcome.paired, {
                extinctAfter: config.triggers ? config.triggers.extinctAfter : 5,
                signal,
              });
              if (result.extinguished || result.revived) {
                triggers.invalidate();
                prism.status.note(
                  "info",
                  `memory-fabric: trigger ${outcome.id} ${result.extinguished ? "extinguished after repeated misses" : "revived by a pairing"}`,
                );
              }
            }
          }
        }),
      );
    };
    prism.hooks.on("tool.call", (payload, context) =>
      decideTriggerToolCall(async () => {
        if (context.session !== undefined && !enabled.get(context.session)) return undefined;
        return triggers.onToolCall(payload.sessionId, { callId: payload.callId, tool: payload.name, args: payload.args }, context.signal);
      }, triggerFault),
    );
    prism.hooks.on("run.started", (event) => triggers.runStarted(event.sessionId));
    const endRun = (_event: unknown, context: HookContext): void => {
      triggers.runEnded(context.sessionId);
      if (context.session !== undefined) settleTriggers(context.session);
    };
    prism.hooks.on("run.completed", endRun);
    prism.hooks.on("run.failed", endRun);
    prism.hooks.on("run.suspended", endRun);
    prism.hooks.on("tool.completed", async (event, context) => {
      const session = context.session;
      if (!session || !enabled.get(session)) return;
      const callId = event.toolCallId ?? event.result.toolCallId;
      const tool = event.name ?? event.result.name;
      const failed = event.status === "error" || event.result.error !== undefined;
      try {
        await triggers.onToolCompleted(
          session.id,
          {
            callId,
            tool,
            status: event.status,
            failed,
            ...(typeof event.result.error?.code === "string" ? { errorCode: event.result.error.code } : {}),
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(failed ? { errorText: event.error?.message ?? event.result.error?.message ?? resultText(event.result) } : {}),
          },
          context.signal,
        );
      } catch (error) {
        triggerFault(error);
      }
      settleTriggers(session);
      // A lesson written right after a failure becomes a candidate trigger on that failure's signature.
      const started = startedCalls.get(session.id)?.get(callId);
      startedCalls.get(session.id)?.delete(callId);
      if (started === undefined || tool !== "memory.insert" || event.status !== "finished" || failed) return;
      const lesson = lessonInsert(started.args, event.result.value);
      const failure = triggers.recentFailure(session.id);
      if (lesson === undefined || failure === undefined) return;
      session.background("fabric.lesson-trigger", async (signal) => {
        try {
          await fabric.remember(
            {
              kind: "trigger",
              content: lesson.content,
              trigger: {
                cue: {
                  on: "tool.result",
                  match: { ...(failure.tool === undefined ? {} : { tool: failure.tool }), signature: failure.signature },
                },
                response: "remind",
                origin: "lesson",
                guards: failure.signature,
              },
              evidence: [lesson.id],
              scope: "project",
              session: session.id,
            },
            { sessionId: session.id, status: "candidate", signal },
          );
          triggers.invalidate();
        } catch (error) {
          if (signal.aborted) throw error;
          prism.status.note(
            "warn",
            `memory-fabric: a lesson trigger was not written (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      });
    });
  }
  prism.hooks.on("turn.completed", async (_event, context) => {
    const session = context.session;
    if (!session || !enabled.get(session)) return;
    const touched = touchedFor(session);
    if (touched.dirty()) session.background("fabric.touched-paths", () => touched.flush());
    // One lifecycle task per turn: citations are uses, outcome tags are helpful evidence, and a user
    // correction that cites a note is harmful evidence (plan 188.4 Task 1).
    const ids = projection.cited(context);
    // STM's `recalled` event, and the notes shown without a citation (plan 219 Task 5): ids only, habituated there.
    if (sessionRecall?.recordNotes !== undefined) {
      const cited = new Set(ids);
      if (ids.length) await sessionRecall.recordNotes(session, "cited", ids);
      const shown = tracker.shown(session.id).filter((id) => !cited.has(id));
      if (shown.length) await sessionRecall.recordNotes(session, "shown", shown);
    }
    // While Rehearsal judges this session, a cited candidate's use waits for its pass (a later correction voids it).
    const deferCandidates = sessionRecall?.defersCandidateUse?.(session) === true;
    const retrievals = tracker.takeRetrievals(session.id);
    const entries = await session.entries();
    const helped = helpedNotes.get(session.id) ?? new Set<string>();
    helpedNotes.set(session.id, helped);
    const evidence = citationEvidence({
      entries,
      ...(evidenceCursor.get(session.id) === undefined ? {} : { cursor: evidenceCursor.get(session.id)! }),
      cited: ids,
      helped,
    });
    const coRead = tracker.takeCoRead(session.id);
    // Procedure outcomes (plan 220 Task 2): the first outcome command after a delivered (or read) procedure.
    const outcomes = procedures === undefined ? [] : await procedures.settle(session, entries);
    for (const id of evidence.helpful) helped.add(id);
    if (evidence.cursor !== undefined) evidenceCursor.set(session.id, evidence.cursor);
    session.background("fabric.lifecycle", (signal) =>
      lifecycleWrites(async () => {
        for (const scope of scopeLifecycles) {
          const clock = scopeClocks.get(scope.resourceId) ?? sessionClock;
          if (ids.length) await scope.memory.touch(ids, { signal });
          await scope.lifecycle.recordUses(session.id, ids, {
            clock,
            verifyAfterSessions: config.lifecycle.verifyAfterSessions,
            ...(deferCandidates ? { skipCandidates: true } : {}),
            signal,
          });
          if (coRead !== undefined) await scope.lifecycle.recordCoReads([coRead], { clock, signal });
          await scope.lifecycle.recordRetrievals(retrievals, { signal });
          await scope.lifecycle.recordEvidence(evidence, { signal });
          for (const outcome of outcomes) {
            const result = await scope.lifecycle.recordProcedureOutcome(outcome.id, outcome.passed, { signal });
            if (!result.recorded) continue;
            // A pass is a use: a candidate procedure read after its pointer and followed by a pass starts verifying.
            if (outcome.passed)
              await scope.lifecycle.recordUses(session.id, [outcome.id], {
                clock,
                verifyAfterSessions: config.lifecycle.verifyAfterSessions,
                signal,
              });
            if (result.flagged) {
              procedures?.invalidate();
              prism.status.note("warn", `memory-fabric: procedure ${outcome.id} failed more often than it passed; flagged for review`);
            }
          }
        }
      }),
    );
  });

  // --- command: toggle this session's fabric without touching another session's state.
  prism.commands.register(createMemoryCommand(enabled));
  prism.commands.register(
    createMemoryStatusCommand(
      lifecycle,
      team,
      config.preset,
      stores.unreadable,
      deliveryState,
      () => stepsDropped,
      rules,
      () => skillGraduation,
      sleep === undefined || vectorStore === undefined
        ? undefined
        : () =>
            readPackSummary(
              vectorStore,
              memories.map((binding) => binding.memory.scope),
            ),
    ),
  );
  if (team !== undefined) {
    const ui = () => prism.host.ui;
    prism.commands.register(createMemoryShareCommand(team, memory, ui));
  }
  prism.commands.register(
    createMemoryLifecycleCommand({
      memories: memories.map((binding) => binding.memory),
      store: vectorStore,
      clock: () => sessionClock,
      lifecycle: config.lifecycle,
    }),
  );
  prism.commands.register(createMemoryArchiveCommand(exchangeArchive, exchangeState, (message) => prism.status.note("warn", message)));
  prism.commands.register(createMaintainRetiredCommand());
  if (sleep !== undefined) {
    const run = createSleepEntry(prism, fabric.sleep);
    prism.commands.register(createMemorySleepCommand(run));
    sleep.bind(run);
  }
  // Skill graduation (plan 220 Task 3): propose, a person confirms through host.ui, the host's service writes.
  skillGraduation = createSkillGraduation({
    scopes: scopeLifecycles,
    options: config.skills,
    ...(vectorStore.scanMetadata === undefined ? {} : { scanMetadata: vectorStore.scanMetadata.bind(vectorStore) }),
    host: () => prism.host.ui,
    handler: () => prism.services.consume<MemorySkillAcceptHandler>(MEMORY_SKILL_ACCEPT_SERVICE),
    skill: (name) => prism.skills.get(name),
    onGraduated: () => procedures?.invalidate(),
    writes: lifecycleWrites,
  });
  prism.commands.register(createMemorySkillsProposeCommand(skillGraduation));
  prism.commands.register(
    createMemoryReindexCommand(
      stores.reindex &&
        (async (options) => {
          try {
            return await stores.reindex!(options);
          } finally {
            projection.refresh();
          }
        }),
      // The association index is derived: the command rebuilds it from the notes on any store that keeps one.
      config.retrieval.association.enabled && vectorStore.rebuildAssociations !== undefined
        ? (signal) => vectorStore.rebuildAssociations!(signal === undefined ? {} : { signal })
        : undefined,
    ),
  );
  const bundle = {
    memory,
    stores: { vectorStore },
    root: config.tools.root,
    notesDir: notesRel === undefined ? undefined : resolve(config.tools.root!, notesRel),
    refresh: () => {
      projection.refresh();
    },
  };
  prism.commands.register(createMemoryExportCommand(bundle));
  prism.commands.register(createMemoryImportCommand(bundle));
  const rehearsal = createLtmRehearsalPort({
    remember: fabric.remember,
    activeScopes: config.scopes.active.map((scope) => scope.level),
    root: config.scopes.project?.root ?? config.tools.root ?? process.cwd(),
    scopes: memories,
    ...(config.scopes.project === undefined ? {} : { projectId: config.scopes.project.resourceId }),
    prefixBlocks: (sessionId) => projection.prefixBlocks(sessionId),
    // Plan 221 Task 7: a note quoting a note forgotten in this process is refused (`forgotten-quotes.ts`).
    redactForgotten: (text) => forgottenQuotesOf(fabric)?.redact(text) ?? text,
    // Rehearsal's note decisions (plan 219 Task 5) are the lifecycle's own events, on the scope that owns the note.
    lifecycle: {
      strengthen: (sessionId, id, signal) =>
        lifecycleWrites(async () => {
          for (const scope of scopeLifecycles)
            await scope.lifecycle.recordUses(sessionId, [id], {
              clock: scopeClocks.get(scope.resourceId) ?? sessionClock,
              verifyAfterSessions: config.lifecycle.verifyAfterSessions,
              ...(signal === undefined ? {} : { signal }),
            });
          return true;
        }),
      flag: (id, signal) =>
        lifecycleWrites(async () => {
          let flagged = false;
          for (const scope of scopeLifecycles)
            if ((await scope.lifecycle.recordEvidence({ harmful: [id] }, signal === undefined ? {} : { signal })).harmful > 0)
              flagged = true;
          return flagged;
        }),
      retire: (id, signal) =>
        lifecycleWrites(async () => {
          for (const scope of scopeLifecycles)
            if (await scope.lifecycle.supersede(id, { auditVerb: "retired-by-rehearsal", ...(signal === undefined ? {} : { signal }) }))
              return true;
          return false;
        }),
      async reconsolidating(limit, signal) {
        const ids: string[] = [];
        for (const scope of scopeLifecycles) {
          if (ids.length >= limit) break;
          for (const record of await scope.lifecycle.reconsolidating(signal === undefined ? {} : { signal })) {
            if (ids.length >= limit) break;
            ids.push(record.id);
          }
        }
        return ids;
      },
    },
  });
  // The collision check and write share the lifecycle queue with Rehearsal's other note mutations.
  return { ...rehearsal, write: (input, context) => lifecycleWrites(() => rehearsal.write(input, context)) };
}

/** The `memory:status` warning for rules that did not fit the always-loaded block (human rules are never dropped silently). */
function rulesOverflowText(rules: FabricRules | undefined): string {
  const overflow = rules?.overflow();
  if (overflow === undefined || overflow.more === 0) return "";
  const human =
    overflow.humanDropped > 0
      ? ` WARNING: ${overflow.humanDropped} human-written rule(s) do not fit rules.maxTokens; raise it or retire rules.`
      : "";
  return ` Standing rules: ${overflow.shown} shown, ${overflow.more} more (memory.recall).${human}`;
}

/** The stores `resolveStore` returns: always a vector store, optionally closable and reindexable. */
interface ResolvedFabricStores {
  readonly vectorStore: VectorStore;
  readonly close?: () => void | Promise<void>;
  readonly reindex?: FabricReindex;
  /** Present on the markdown store: the notes it indexed but this version cannot read, across every scope. */
  readonly unreadable?: () => MarkdownUnreadableCounts;
  /** Present on the markdown store: creates or updates a resource-level OKF file under its lock. */
  readonly updateResourceFile?: (
    scope: { readonly tenantId: string; readonly resourceId: string },
    name: string,
    update: (current: string | undefined) => string,
  ) => Promise<void>;
  /** Present on the markdown store: writes a derived file; a person's unreconciled edit is kept (resolves `false`). */
  readonly writeDerivedFile?: (
    scope: { readonly tenantId: string; readonly resourceId: string },
    name: string,
    body: string,
    options?: { readonly replaceEdited?: boolean },
  ) => Promise<boolean>;
  /** Present on the markdown store: reads a derived file and whether a person edited it. */
  readonly readDerivedFile?: (
    scope: { readonly tenantId: string; readonly resourceId: string },
    name: string,
  ) => Promise<{ readonly body: string; readonly edited: boolean } | undefined>;
}

/** The configured vector store. Postgres resolves the connection ref and loads `pg` only when configured. */
async function resolveStore(prism: PackageAPI<unknown>, config: ResolvedMemoryFabricConfig): Promise<ResolvedFabricStores | undefined> {
  // `ltm.retrieval.association: false` keeps no association index at all (plan 219.1 Task 6).
  const associations = config.retrieval.association.enabled;
  if (config.store === "memory") {
    prism.status.note("warn", "memory-fabric: no durable store configured; memory is lost when the process exits");
    return { vectorStore: createMemoryVectorStore({ associations }) };
  }
  if ("markdown" in config.store) {
    const jail = createFabricFileJail(config.tools.root!);
    const dir = config.store.markdown.dir;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await jail.resolve(dir);
    const { createMarkdownMemoryStores } = await import("@arnilo/prism-memory-system/core/fabric");
    const stores = await createMarkdownMemoryStores({
      root: dir,
      ...(config.limits === undefined ? {} : { limits: config.limits }),
      classifyNote: (record) => unreadableNoteReason(record.metadata),
      reviewEdit: reviewEpisodeEdit,
      associations,
      ...(config.store.markdown.indexWrite === undefined ? {} : { indexWrite: config.store.markdown.indexWrite }),
    });
    return {
      vectorStore: stores.vectorStore,
      close: () => stores.close(),
      updateResourceFile: (scope, name, update) => stores.updateResourceFile(scope, name, update),
      writeDerivedFile: (scope, name, body, options) => stores.writeDerivedFile(scope, name, body, options),
      readDerivedFile: (scope, name) => stores.readDerivedFile(scope, name),
      unreadable: () => stores.unreadable(),
      reindex: (options: FabricReindexOptions): Promise<MarkdownReconcileCounts> =>
        options.full ? stores.rebuild({ signal: options.signal }) : stores.reconcile({ signal: options.signal }),
    };
  }
  if ("sqlite" in config.store) {
    const jail = createFabricFileJail(config.tools.root!);
    const path = await jail.resolve(config.store.sqlite.path);
    await mkdir(dirname(path), { recursive: true });
    await jail.resolve(path);
    const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
    return createSqliteMemoryStores({ path, associations });
  }
  const postgres = config.store.postgres;
  if (!postgres?.connection) {
    prism.status.note("warn", "memory-fabric: store.postgres needs a connection ref; no store registered");
    return undefined;
  }
  const secret: Secret | undefined = await prism.credentials.resolve(postgres.connection);
  if (!secret) {
    prism.status.note("warn", `memory-fabric: connection ref ${JSON.stringify(postgres.connection)} did not resolve`);
    return undefined;
  }
  const { createPostgresMemoryStores, createPostgresVectorStore } = await import("@arnilo/prism-memory-system/core/postgres");
  const stores = await createPostgresMemoryStores({
    connectionString: secret.value,
    associations,
    ...(postgres.schema === undefined ? {} : { schema: postgres.schema }),
  });
  // Preserve the existing custom vector table while sharing the pool.
  if (postgres.table) {
    try {
      const vectorStore = await createPostgresVectorStore({
        pool: stores.pool,
        schema: stores.schema,
        table: postgres.table,
        associations,
      });
      return { ...stores, vectorStore };
    } catch (error) {
      await stores.close();
      throw error;
    }
  }
  return stores;
}

/** What `memory:reindex` needs from the markdown store, structurally the store's reconcile report. */
interface MarkdownUnreadableCounts {
  readonly unreadable: number;
  readonly unreadableReasons: Readonly<Record<string, number>>;
}

interface MarkdownReconcileCounts extends MarkdownUnreadableCounts {
  readonly indexed: number;
  readonly removed: number;
  readonly malformed: number;
  readonly complete: boolean;
}

interface FabricReindexOptions {
  readonly full?: boolean;
  readonly signal?: AbortSignal;
}

/** The markdown store's `reconcile`/`rebuild`, or undefined for a store that keeps its own index. */
type FabricReindex = (options: FabricReindexOptions) => Promise<MarkdownReconcileCounts>;

function createMemoryReindexCommand(
  reindex: FabricReindex | undefined,
  rebuildAssociations?: (signal?: AbortSignal) => Promise<number>,
): PackageCommand {
  const args: JsonSchema = { type: "object", additionalProperties: false, properties: { full: { type: "boolean" } } };
  return {
    name: "memory:reindex",
    description:
      "Reindex the markdown memory store from its files (pass full to re-read every note), then rebuild the association index from the notes. Reports indexed, removed, malformed and association edge counts.",
    args,
    async run(rawArgs: JsonObject): Promise<JsonObject> {
      if (!reindex) {
        if (rebuildAssociations !== undefined) {
          const associations = await rebuildAssociations();
          return { ok: true, associations, text: `Rebuilt the association index: ${associations} edge(s).` };
        }
        return {
          ok: false,
          reason: "no_file_index",
          text: "This store keeps its own index; memory:reindex applies to the markdown store (the default when tools.root is set).",
        };
      }
      const report = await reindex({ full: rawArgs.full === true });
      // A partial file pass rebuilds the association index on the run that completes it.
      const associations = report.complete && rebuildAssociations !== undefined ? await rebuildAssociations() : undefined;
      return {
        ok: true,
        ...report,
        ...(associations === undefined ? {} : { associations }),
        text: `Reindexed ${report.indexed} note(s), removed ${report.removed}, ${report.malformed} malformed${report.unreadable > 0 ? `, ${report.unreadable} unreadable (${formatReasons(report.unreadableReasons)}; written by a newer version, kept as written)` : ""}${associations === undefined ? "" : `; association index ${associations} edge(s)`}${report.complete ? "" : " (partial pass; run memory:reindex again to continue)"}.`,
      };
    },
  };
}

function formatReasons(reasons: Readonly<Record<string, number>>): string {
  return Object.entries(reasons)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ");
}

/** What `memory:export` and `memory:import` need: the memory, its stores, and the jail root (both refuse without one). */
interface OkfBundleDeps {
  readonly memory: Memory;
  readonly stores: { readonly vectorStore: VectorStore };
  readonly root: string | undefined;
  /** The live markdown tree, which a bundle must not overlap. */
  readonly notesDir: string | undefined;
  readonly refresh: () => void;
}

/** Resolves a bundle directory inside `tools.root`, or says why not. */
async function resolveBundleDir(deps: OkfBundleDeps, raw: unknown): Promise<{ dir: string } | { reason: string; text: string }> {
  if (!deps.root) return { reason: "no_root", text: "OKF export and import need tools.root; the bundle directory resolves inside it." };
  if (typeof raw !== "string" || raw.trim().length === 0)
    return { reason: "bad_dir", text: "dir must be a non-empty path inside tools.root." };
  let dir: string;
  try {
    dir = await createFabricFileJail(deps.root).resolve(raw);
  } catch (error) {
    return { reason: "outside_root", text: error instanceof Error ? error.message : "dir is outside tools.root." };
  }
  const notes = deps.notesDir;
  if (notes !== undefined && (dir === notes || dir.startsWith(notes + sep) || notes.startsWith(dir + sep))) {
    return { reason: "overlaps_store", text: "dir must not overlap the live notes directory." };
  }
  return { dir };
}

function createMemoryExportCommand(deps: OkfBundleDeps): PackageCommand {
  const args: JsonSchema = { type: "object", additionalProperties: false, required: ["dir"], properties: { dir: { type: "string" } } };
  return {
    name: "memory:export",
    description: "Export this memory's notes and tombstones to an OKF markdown bundle inside tools.root. Embeddings are not written.",
    args,
    async run(rawArgs: JsonObject): Promise<JsonObject> {
      const target = await resolveBundleDir(deps, rawArgs.dir);
      if ("reason" in target) return { ok: false, ...target };
      const result = await exportMemoryOkf(deps.memory, { dir: target.dir, stores: deps.stores });
      return { ok: true, ...result, text: `Exported ${result.notes} note(s) and ${result.invalidations} tombstone(s).` };
    },
  };
}

function createMemoryImportCommand(deps: OkfBundleDeps): PackageCommand {
  const args: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["dir"],
    properties: { dir: { type: "string" }, mode: { enum: ["merge", "replace"] } },
  };
  return {
    name: "memory:import",
    description:
      "Import an OKF markdown bundle from tools.root (mode merge or replace; default merge). Imported notes are marked import and trust-scanned; legal holds survive.",
    args,
    async run(rawArgs: JsonObject): Promise<JsonObject> {
      const target = await resolveBundleDir(deps, rawArgs.dir);
      if ("reason" in target) return { ok: false, ...target };
      const result = await importMemoryOkf(deps.memory, {
        dir: target.dir,
        stores: deps.stores,
        mode: rawArgs.mode === "replace" ? "replace" : "merge",
      });
      deps.refresh();
      return {
        ok: true,
        ...result,
        text: `Imported ${result.imported} note(s) (${result.flagged} flagged as candidates), removed ${result.removed}, ${result.held} held.`,
      };
    },
  };
}

/** Whether a persisted assistant message is the one the event reported (id-less providers fall back here). */
function messageTextMatches(
  message: NonNullable<Awaited<ReturnType<SessionContext["entries"]>>[number]["message"]>,
  text: string,
): boolean {
  return (
    message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n")
      .trim() === text
  );
}

/** The exchange archive's per-session state: where the back-fill stopped, and how much it wrote. */
function readExchangeState(raw: JsonObject | undefined): { readonly cursor?: string; readonly archived: number } {
  const cursor = typeof raw?.cursor === "string" && raw.cursor.length > 0 ? raw.cursor : undefined;
  const archived = typeof raw?.archived === "number" && Number.isSafeInteger(raw.archived) ? raw.archived : 0;
  return { ...(cursor === undefined ? {} : { cursor }), archived };
}

function createMemoryArchiveCommand(
  archive: ExchangeArchive | undefined,
  state: SessionState<JsonObject>,
  note: (message: string) => void,
): PackageCommand {
  const args: JsonSchema = { type: "object", additionalProperties: false, properties: {} };
  return {
    name: "memory:archive",
    description:
      "Back-fill every completed exchange of this session into the exchange archive: one verbatim note per user turn plus the assistant reply that followed it, skipping tool rounds. Idempotent; reports archived, skipped and parts.",
    args,
    async run(_args: JsonObject, context: PackageCommandContext): Promise<JsonObject> {
      if (archive === undefined) {
        return { ok: false, reason: "disabled", text: "The exchange archive is off: set exchanges in the fabric config to enable it." };
      }
      const session = context.session;
      if (!session) return { ok: false, reason: "no_session", text: "memory:archive needs a session: run it against one." };
      const before = readExchangeState(state.get(session));
      const report = await archive.entries(await session.entries(), {
        sessionId: session.id,
        ...(before.cursor === undefined ? {} : { cursor: before.cursor }),
      });
      if (report.cursor !== undefined && (report.archived > 0 || report.cursor !== before.cursor)) {
        await state.set(session, {
          ...(report.cursor === undefined ? {} : { cursor: report.cursor }),
          archived: before.archived + report.archived,
        });
      }
      const refused = report.refused.trust + report.refused.secret;
      if (refused > 0) note(`memory-fabric: ${refused} exchange(s) refused by the trust scan or redactor; not archived`);
      return {
        ok: true,
        ...report,
        // This session's total, including the turns the background hook archived before this back-fill.
        totalArchived: before.archived + report.archived,
        text: `Archived ${report.archived} exchange(s) as ${report.parts} note(s); ${report.skipped} skipped (already archived, a tool round, or refused)${refused > 0 ? `; ${refused} refused` : ""}.`,
      };
    },
  };
}

function createMemoryStatusCommand(
  lifecycle: FabricLifecycle,
  team?: FabricTeam,
  preset?: ResolvedMemoryFabricConfig["preset"],
  unreadable?: () => MarkdownUnreadableCounts,
  deliveryState?: SessionState<JsonObject>,
  stepsDropped?: () => number,
  rules?: FabricRules,
  skills?: () => SkillGraduation | undefined,
  packs?: () => Promise<PackSummary | undefined>,
): PackageCommand {
  const args: JsonSchema = { type: "object", additionalProperties: false, properties: {} };
  return {
    name: "memory:status",
    description: "Count fabric notes by lifecycle status. Rehearsal's writes and refusals are in memory:session:status.",
    args,
    async run(_args: JsonObject, context: PackageCommandContext): Promise<JsonObject> {
      const counts = await lifecycle.census();
      const unreadableCounts = unreadable?.();
      const teamCounts = team === undefined ? undefined : await team.census();
      const delivery = context.session && deliveryState ? readFabricDeliveryState(deliveryState.get(context.session)) : undefined;
      // Plan 221 Task 5: procedures ready to propose as skills, which an unattended sleep only lists.
      const eligible = (await skills?.()?.eligible())?.map((item) => item.id) ?? [];
      // Plan 223.1 Task 5: what the last sleep that packed notes did, in this process or another.
      const pack = await packs?.();
      const teamText =
        teamCounts === undefined
          ? ""
          : ` Team store: ${teamCounts.verified} verified, ${teamCounts.candidate} candidate${teamCounts.archived ? `, ${teamCounts.archived} archived` : ""}${teamCounts.quarantined ? ` (${teamCounts.quarantined} quarantined)` : ""}.`;
      return {
        ok: true,
        ...counts,
        ...(preset === undefined ? {} : { preset: preset.name, presetRevision: preset.revision }),
        ...(unreadableCounts === undefined || unreadableCounts.unreadable === 0 ? {} : { ...unreadableCounts }),
        ...(stepsDropped === undefined || stepsDropped() === 0 ? {} : { stepsDropped: stepsDropped() }),
        ...(teamCounts === undefined ? {} : { team: { ...teamCounts } }),
        ...(delivery === undefined ? {} : { delivery: delivery.mode, reason: delivery.reason }),
        ...(eligible.length === 0 ? {} : { skillsEligible: eligible }),
        ...(pack === undefined
          ? {}
          : {
              packed: {
                notes: pack.packed,
                bytesBefore: pack.bytesBefore,
                bytesAfter: pack.bytesAfter,
                at: new Date(pack.at).toISOString(),
              },
            }),
        text: `${preset === undefined ? "" : `Preset ${preset.name} (revision ${preset.revision}). `}Fabric notes: ${counts.candidate} candidate, ${counts.verified} verified, ${counts.archived} archived${counts.reconsolidate ? `, ${counts.reconsolidate} reconsolidate` : ""}${counts.contradicted ? `, ${counts.contradicted} in a recorded contradiction` : ""}${unreadableCounts?.unreadable ? `, ${unreadableCounts.unreadable} unreadable (${formatReasons(unreadableCounts.unreadableReasons)}; written by a newer version, kept as written)` : ""}.${stepsDropped === undefined || stepsDropped() === 0 ? "" : ` ${stepsDropped()} exchange step(s) kept outcome only (trust scan or redactor).`}${rulesOverflowText(rules)}${teamText}${delivery === undefined ? "" : ` Delivery: ${delivery.mode} (${delivery.reason}).`}${eligible.length === 0 ? "" : ` Ready to propose as skills (memory:skills:propose): ${eligible.join(", ")}.`}${pack === undefined ? "" : ` Last packed by Sleep: ${pack.packed} note(s), ${pack.bytesBefore} to ${pack.bytesAfter} bytes.`}`,
      };
    },
  };
}

/**
 * `memory:share` (plan 188.5 Task 3): move one verified private project note into the team store. The
 * person sees the note and the target path through `host.ui` first; a host with no UI fails closed.
 */
function createMemoryShareCommand(team: FabricTeam, source: Memory, ui: () => PackageAPI["host"]["ui"]): PackageCommand {
  const args: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: { id: { type: "string", pattern: "^[0-9a-f]{12}$" } },
  };
  return {
    name: "memory:share",
    description:
      "Share one verified project note into the checked-in team store (team.dir). Shows the note and the target path for approval first; the commit stays yours.",
    args,
    async run(raw: JsonObject, _context: PackageCommandContext): Promise<JsonObject> {
      const approve = async (request: { title: string; detail: string }): Promise<FabricTeamApproval> => {
        const host = ui();
        if (!host) return "unavailable";
        try {
          const answer = await host.request({ kind: "confirm", title: request.title, detail: request.detail });
          if (answer.status === "answered") return answer.value ? "approved" : "denied";
          return answer.status === "unavailable" ? "unavailable" : "denied";
        } catch {
          return "unavailable";
        }
      };
      const result = await team.share({ id: raw.id as string, source, approve });
      return result.ok
        ? { ...result, text: `Shared note ${result.id} into the team store at ${result.path}. Review and commit it yourself.` }
        : { ...result, text: result.text };
    },
  };
}

/**
 * `memory:lifecycle` (plan 188.4 Further Action 4): one line per note — S, R, use log size, and the
 * archive and widening gates that refused it. `memory:status` counts; this explains.
 */
function createMemoryLifecycleCommand(options: {
  readonly memories: readonly Memory[];
  readonly store?: VectorStore;
  readonly clock?: () => number;
  readonly lifecycle?: ResolvedLifecycleConfig;
}): PackageCommand {
  const args: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string", pattern: "^[0-9a-f]{12}$" },
      key: { type: "string", minLength: 1, maxLength: 64 },
      includeArchived: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
  };
  const SCAN_PAGE = 500;
  return {
    name: "memory:lifecycle",
    description: "Explain one note's lifecycle: storage and retrieval strength, use log and the archive gates.",
    args,
    async run(raw: JsonObject, _context: PackageCommandContext): Promise<JsonObject> {
      const scanMetadata = options.store?.scanMetadata;
      if (scanMetadata === undefined) {
        return { ok: false, reason: "no_scan", text: "memory:lifecycle needs a store with scanMetadata." };
      }
      const id = typeof raw.id === "string" ? raw.id : undefined;
      const key = typeof raw.key === "string" ? raw.key : undefined;
      const includeArchived = raw.includeArchived === true;
      const limit = typeof raw.limit === "number" && Number.isSafeInteger(raw.limit) && raw.limit > 0 ? Math.min(raw.limit, 100) : 20;
      const views: ReturnType<typeof inspectNote>[] = [];
      for (const memory of options.memories) {
        const counter = options.store?.scopeCounter;
        let clock = options.clock?.() ?? 0;
        if (counter !== undefined) {
          const value = await counter.get({
            tenantId: memory.scope.tenantId,
            resourceId: memory.scope.resourceId,
            name: SCOPE_CLOCK_COUNTER,
          });
          if (Number.isSafeInteger(value) && value >= 0) clock = value;
        }
        let cursor: string | undefined;
        do {
          const page = await scanMetadata({
            scope: { tenantId: memory.scope.tenantId, resourceId: memory.scope.resourceId },
            limit: SCAN_PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const row of page.rows) {
            const metadata = parseMemoryNoteMetadata(row.metadata);
            if (metadata === undefined) continue;
            const status = normalizeNoteStatus(row.metadata?.status as string | undefined, "verified");
            if (!includeArchived && status === "archived") continue;
            if (id !== undefined && row.id !== id) continue;
            if (key !== undefined && metadata.key !== key) continue;
            views.push(
              inspectNote({
                id: row.id,
                metadata,
                status,
                clock,
                ...(options.lifecycle === undefined
                  ? {}
                  : {
                      archive: options.lifecycle.archive,
                      decay: options.lifecycle.decay,
                      storageWeights: options.lifecycle.storageWeights,
                    }),
              }),
            );
          }
          cursor = page.nextCursor;
        } while (cursor !== undefined);
      }
      views.sort((left, right) => right.retrieval - left.retrieval || right.storage - left.storage || (left.id < right.id ? -1 : 1));
      const total = views.length;
      const shown = views.slice(0, limit);
      const header = total === 0 ? "No note matches." : `${shown.length} of ${total} note(s), most retrievable first:`;
      return {
        ok: true,
        total,
        notes: shown as unknown as JsonObject[],
        text: [header, ...shown.map((view) => describeNote(view))].join("\n"),
      };
    },
  };
}

function createMemoryCommand(enabled: SessionState<boolean>): PackageCommand {
  const args: JsonSchema = { type: "object", additionalProperties: false, properties: {} };
  return {
    name: "memory",
    description: "Toggle fabric memory for this session.",
    args,
    async run(_args: JsonObject, context: PackageCommandContext): Promise<JsonObject> {
      const session = context.session;
      if (!session) return { ok: false, reason: "no_session", text: "memory needs a session: run it against one." };
      const next = !enabled.get(session);
      await enabled.set(session, next);
      return { ok: true, enabled: next, text: `Fabric memory ${next ? "on" : "off"} for this session.` };
    },
  };
}

/** The text of a tool result, for an error signature when the result carries no error message. */
function resultText(result: {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
  readonly value?: unknown;
}): string {
  const text = (result.content ?? [])
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
  return text.length > 0 ? text : typeof result.value === "string" ? result.value : "";
}

/** A `memory.insert` that wrote a lesson: its id and text, or `undefined`. */
function lessonInsert(args: unknown, value: unknown): { readonly id: string; readonly content: string } | undefined {
  if (args === null || typeof args !== "object" || value === null || typeof value !== "object") return undefined;
  const input = args as Record<string, unknown>;
  const written = value as Record<string, unknown>;
  if (!Array.isArray(input.tags) || !input.tags.includes("lesson")) return undefined;
  if (written.found !== true || typeof written.id !== "string" || typeof written.content !== "string") return undefined;
  return { id: written.id, content: written.content };
}

import { randomUUID } from "node:crypto";
import type { HookRegistrar, JsonObject } from "@arnilo/prism";
import type {
  Memory,
  MemoryConsentInput,
  MemoryContextProviderOptions,
  RecallScoringOptions,
  VectorWriteOptions,
} from "@arnilo/prism-memory-system/core";
import {
  analyzeLexical,
  lexicalDice,
  MemoryScopeError,
  MemoryValidationError,
  type MemoryVectorRecord,
  RECALL_OVERSAMPLE,
  scanScopedMemoryContent,
} from "@arnilo/prism-memory-system/core";
import { MemorySystemError } from "../components.js";
import { createMemoryId } from "../session/ids.js";
import { isMemoryId } from "../session/types.js";
import { createConflictsJob } from "../sleep/conflicts.js";
import { createForgetJob } from "../sleep/forget.js";
import { createPackJob } from "../sleep/pack.js";
import { createProceduresJob } from "../sleep/procedures.js";
import { createSleepRunner, type SleepRunner } from "../sleep/runner.js";
import { createSemanticizeJob } from "../sleep/semanticize.js";
import { createSkillsJob } from "../sleep/skills.js";
import { createTriggersJob } from "../sleep/triggers.js";
import { type MemoryConsolidationPlan, mergeNoteMetadata, planMemoryConsolidation } from "./consolidate.js";
import { createFabricCitationTracker } from "./context.js";
import { bindForgottenQuotes, createForgottenQuotes, quoteFingerprint, redactQuotes } from "./forgotten-quotes.js";
import {
  assertEvidenceInput,
  assertLessonInput,
  EVIDENCE_RELATION,
  EvidenceNotFoundError,
  evidenceLevelsFor,
  isLessonTagged,
} from "./lessons.js";
import {
  createFabricLifecycle,
  isActiveNote,
  type MemoryNoteStatus,
  normalizeNoteStatus,
  type RecordUsesOptions,
} from "./lifecycle/index.js";
import { noteImportance, storageStrength } from "./lifecycle/strength.js";
import { mergeNoteLinks } from "./links.js";
import { createNoteNavigator } from "./navigation.js";
import {
  hasProcedureFields,
  type MemoryProcedure,
  PROCEDURE_POLICY_FLAG,
  ProcedureRequiresEvidenceError,
  procedureBody,
  procedureScanText,
  readsAsPolicyBypass,
  validateProcedureInput,
} from "./procedures.js";
import { registerMemoryFabricContext } from "./provider.js";
import {
  createFabricRecall,
  DEFAULT_RECALL_WINDOW,
  type FabricCandidate,
  noteInWindow,
  noteTime,
  preferSemanticCandidates,
} from "./recall.js";
import { createLtmRehearsalPort } from "./rehearsal-write.js";
import { resolveActivationConfig } from "./retrieval/activation.js";
import { createScopeRecall, type ScopeLexicalRecall } from "./scope/recall.js";
import { createFabricConversationSearch } from "./search.js";
import { UNTRUSTED_SOURCE_FLAG } from "./taint.js";
import { createLongTermMemoryTools } from "./tools.js";
import { type MemoryTrigger, TriggerOriginError, triggerReadsAsPolicyBypass, triggerScanText, validateTriggerInput } from "./triggers.js";
import {
  type CreateMemoryFabricOptions,
  cueText,
  DEFAULT_EPISODE_MAX_EXCERPT_BYTES,
  defaultScopeFor,
  encodeMemoryNoteMetadata,
  episodeImmutableError,
  estimateNoteTokens,
  type FabricScopeLevel,
  isDecisionScope,
  isMemoryDecisionStatus,
  isMemoryNoteKind,
  isMemoryNoteScope,
  isMemoryNoteValidAt,
  MEMORY_NOTE_METADATA_KEY,
  type MemoryDecisionStatus,
  type MemoryFabric,
  type MemoryFabricForgetInput,
  type MemoryFabricForgetResult,
  type MemoryFabricRememberInput,
  type MemoryFabricWriteOptions,
  type MemoryNote,
  type MemoryNoteActor,
  type MemoryNoteKind,
  type MemoryNoteLink,
  type MemoryNoteMetadata,
  type MemoryNoteProvenance,
  type MemoryNoteScope,
  noteFields,
  parseDates,
  parseMemoryNoteMetadata,
  parsePromotionStamp,
  stampProvenance,
  validateAppliesTo,
  validateCuesInput,
  validateEpisodeInput,
  validateNoteKey,
} from "./types.js";
import { isUnreadableNote, readableRecords } from "./unreadable.js";
import { resolveMemoryFabricSettings } from "./workers.js";

const isIso = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));

/** One time-scoped archive recall scans metadata because core recall ranks by relevance only. */
const ARCHIVE_WINDOW_PAGE = 200;
/** A store with no metadata scan: the forget cascade reads this many lexical best matches per scope instead. */
const FORGET_QUOTE_RECALL = 200;
// shortcut: scan at most 5,000 archived metadata rows per time-window recall; add store-side date
// filtering before an archive outgrows that bound.
const ARCHIVE_WINDOW_SCAN_ROWS = 5_000;

/** Storage identity of a note's scope: notes written before scopes existed are project notes. */
export function noteScopeKey(level: MemoryNoteScope | undefined, appliesTo: readonly string[] | undefined): string {
  const resolved = level ?? "project";
  return resolved === "path" ? `path|${JSON.stringify([...(appliesTo ?? [])].sort())}` : resolved;
}

/** One bounded candidate batch for recall and write-time checks. */
/** The recall floor on a vector or hybrid store when the caller sets none: cosine similarity. */
export const DEFAULT_RECALL_FLOOR = 0.35;

export async function recallIndexedCandidates(
  source: Memory,
  query: string,
  kinds: ReadonlySet<MemoryNoteKind>,
  asOfMs: number,
  limit: number,
  options: {
    recallWindow?: number;
    minSimilarity?: number;
    scoring?: RecallScoringOptions;
    signal?: AbortSignal;
    allowArchived?: boolean;
    preferSemantic?: boolean;
    /** Union statistics of every active scope and the caller's synonym groups. */
    lexical?: ScopeLexicalRecall;
  },
): Promise<FabricCandidate[]> {
  const { recallWindow, scoring, signal, allowArchived = false, lexical } = options;
  // The default floor follows the store's mode, as `memory.recall`'s does: a cosine floor on a vector or hybrid store,
  // none on a lexical one, where a weak match stays and the confidence reading labels it `partial` (gate M-T,
  // 2026-12-05: a fixed 0.35 term share dropped a two-of-seven-term match before the reading saw it).
  const minSimilarity = options.minSimilarity ?? (source.retrieval === "lexical" ? undefined : DEFAULT_RECALL_FLOOR);
  const recalled = await source.recall(query, {
    minSimilarity,
    // The recall window, or a wider `limit` a gather or chronology recall asked for (`retrieval.modes.gather.window`).
    topK: Math.min(Math.max(recallWindow ?? DEFAULT_RECALL_WINDOW, limit), limit * RECALL_OVERSAMPLE),
    ...(scoring === undefined ? {} : { scoring }),
    ...(signal === undefined ? {} : { signal }),
    ...(lexical?.stats === undefined ? {} : { lexicalStats: lexical.stats }),
    ...(lexical?.groups === undefined ? {} : { lexicalGroups: lexical.groups }),
  });
  const candidates: FabricCandidate[] = [];
  for (const hit of recalled.hits) {
    if (options.preferSemantic !== true && candidates.length >= limit) break;
    const metadata = parseMemoryNoteMetadata(hit.metadata);
    if (
      metadata === undefined ||
      !kinds.has(metadata.kind) ||
      !isMemoryNoteValidAt(metadata, asOfMs) ||
      !isActiveNote(metadata, { asOfMs, allowCandidate: true, allowArchived })
    )
      continue;
    candidates.push({ hit, metadata });
  }
  return options.preferSemantic === true ? preferSemanticCandidates(candidates).slice(0, limit) : candidates;
}

/** Who wrote a durable note: an explicit `generatedBy`, then an agent when the caller named a session, else the host. */
function resolveActor(writeOptions: MemoryFabricWriteOptions): MemoryNoteActor {
  return writeOptions.generatedBy ?? (writeOptions.sessionId === undefined ? "host" : "agent");
}

/** The one provenance stamp the fabric write paths share. */
function provenanceFor(
  writeOptions: MemoryFabricWriteOptions,
  sourceEntryIds?: readonly string[],
  at = new Date().toISOString(),
): MemoryNoteProvenance {
  return stampProvenance(resolveActor(writeOptions), at, {
    ...(writeOptions.sessionId === undefined ? {} : { session: writeOptions.sessionId }),
    ...(sourceEntryIds === undefined ? {} : { sourceEntryIds }),
  });
}

function assertRememberInput(input: MemoryFabricRememberInput, maxTextChars: number): void {
  if (input.session !== undefined && (typeof input.session !== "string" || !input.session.trim()))
    throw new MemoryValidationError("session must be a non-empty string");
  if (input.id !== undefined && !isMemoryId(input.id)) throw new MemoryValidationError("note id must be 12 lowercase hex characters");
  if (input.contentHash !== undefined && (typeof input.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(input.contentHash)))
    throw new MemoryValidationError("contentHash must be a SHA-256 hex digest");
  for (const key of ["tRef", "validFrom", "validTo"] as const) {
    const value = input[key];
    if (value !== undefined && !isIso(value)) throw new MemoryValidationError(`${key} must be an ISO timestamp`);
  }
  if (input.dates !== undefined) {
    const dates = parseDates(input.dates);
    if (dates === undefined || dates.length !== input.dates.length)
      throw new MemoryValidationError("dates must carry text, an ISO resolved time, and a known precision");
  }
  for (const key of ["keywords", "tags", "sourceEntryIds"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
      throw new MemoryValidationError(`${key} must be an array of non-empty strings`);
    }
  }
  if (input.context !== undefined && (typeof input.context !== "string" || input.context.length === 0)) {
    throw new MemoryValidationError("context must be a non-empty string");
  }
  if (input.supersedes !== undefined && !isMemoryId(input.supersedes)) {
    throw new MemoryValidationError("supersedes must be a 12-hex note id");
  }
  assertEvidenceInput(input.evidence, isMemoryId);
  assertLessonInput(input);
  if (input.overrides !== undefined && !isMemoryId(input.overrides)) {
    throw new MemoryValidationError("overrides must be a 12-hex note id");
  }
  if (input.promotion !== undefined && parsePromotionStamp(input.promotion) === undefined) {
    throw new MemoryValidationError("promotion must carry a finite score, finite signals, and a non-empty pass");
  }
  if (input.rationale !== undefined && (typeof input.rationale !== "string" || input.rationale.trim().length === 0)) {
    throw new MemoryValidationError("rationale must be a non-empty string");
  }
  if (input.decisionStatus !== undefined && !isMemoryDecisionStatus(input.decisionStatus)) {
    throw new MemoryValidationError("decisionStatus must be proposed, active or superseded");
  }
  if (input.kind !== "decision" && (input.rationale !== undefined || input.decisionStatus !== undefined)) {
    throw new MemoryValidationError("rationale and decisionStatus are only valid for kind decision");
  }
  if (input.kind !== "episode" && input.episode !== undefined) {
    throw new MemoryValidationError('"episode" is only valid for kind episode');
  }
  if (input.kind !== "procedure" && hasProcedureFields(input)) {
    throw new MemoryValidationError("when, steps and preconditions are only valid for kind procedure");
  }
  if ((input.kind === "trigger") !== (input.trigger !== undefined)) {
    throw new MemoryValidationError('"trigger" is required exactly for kind trigger');
  }
  if (input.kind === "episode" && input.supersedes !== undefined) {
    throw new MemoryValidationError(
      "episode_immutable: an episode never supersedes another; write it with episode.corrects instead",
      "episode_immutable",
    );
  }
  if (input.kind === "decision" && !isDecisionScope(input.scope)) {
    throw new MemoryValidationError("decision scope must be user, project or path");
  }
  // Promotion from a working-memory item left with working memory (plan 218.4 Task 2); refused, never ignored.
  if ("reflectionId" in input) {
    throw new MemoryValidationError(
      '"reflectionId" was retired (plan 218.4): working memory was removed, so there is no item to promote; pass content instead',
    );
  }
  if (
    input.importance !== undefined &&
    (typeof input.importance !== "number" || !Number.isFinite(input.importance) || input.importance < 0 || input.importance > 1)
  ) {
    throw new MemoryValidationError("importance must be a number in [0,1]");
  }
  if (input.links !== undefined) {
    if (!Array.isArray(input.links)) throw new MemoryValidationError("links must be an array");
    for (const link of input.links) {
      if (link === null || typeof link !== "object" || !isMemoryId((link as MemoryNoteLink).id)) {
        throw new MemoryValidationError("each link needs a 12-hex note id");
      }
      const { relation, weight } = link as MemoryNoteLink;
      if (relation !== undefined && typeof relation !== "string") throw new MemoryValidationError("link relation must be a string");
      if (weight !== undefined && (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0 || weight > 1)) {
        throw new MemoryValidationError("link weight must be a number in [0,1]");
      }
    }
  }
  if (input.scope !== undefined && !isMemoryNoteScope(input.scope)) {
    throw new MemoryValidationError(`scope must be one of ${["user", "agent", "project", "path"].join("|")}`);
  }
  if (input.key !== undefined) validateNoteKey(input.key);
  if (input.subject !== undefined) validateNoteKey(input.subject);
  if (input.appliesTo !== undefined) validateAppliesTo(input.appliesTo);
  if ((input.scope === "path") !== (input.appliesTo !== undefined)) {
    throw new MemoryValidationError('appliesTo is required exactly when scope is "path"');
  }
  if (input.content !== undefined) {
    if (typeof input.content !== "string" || input.content.trim().length === 0) {
      throw new MemoryValidationError("content must be a non-empty string");
    }
    if (input.content.length > maxTextChars) throw new MemoryValidationError(`content exceeds ${maxTextChars} characters`);
  }
}

/** Metadata fields carried by the input (content/block/path are stored, not duplicated). */
function toNoteMetadata(
  input: MemoryFabricRememberInput,
  kind: MemoryNoteKind,
  path?: string,
  procedure?: MemoryProcedure,
  trigger?: MemoryTrigger,
): MemoryNoteMetadata {
  return {
    v: 1,
    kind,
    ...(input.session === undefined ? {} : { session: input.session }),
    ...(input.tRef === undefined ? {} : { tRef: input.tRef }),
    ...(input.dates === undefined ? {} : { dates: input.dates }),
    ...(input.validFrom === undefined ? {} : { validFrom: input.validFrom }),
    ...(input.validTo === undefined ? {} : { validTo: input.validTo }),
    ...(input.keywords === undefined ? {} : { keywords: input.keywords }),
    ...(input.tags === undefined ? {} : { tags: input.tags }),
    ...(input.context === undefined ? {} : { context: input.context }),
    ...(input.links === undefined ? {} : { links: input.links }),
    ...(input.sourceEntryIds === undefined ? {} : { sourceEntryIds: input.sourceEntryIds }),
    ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
    ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
    ...(input.decisionStatus === undefined ? {} : { decisionStatus: input.decisionStatus }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.appliesTo === undefined ? {} : { appliesTo: input.appliesTo }),
    ...(input.key === undefined ? {} : { key: input.key }),
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    ...(input.overrides === undefined ? {} : { overrides: input.overrides }),
    ...(input.promotion === undefined ? {} : { promotion: input.promotion }),
    ...(input.episode === undefined ? {} : { episode: input.episode }),
    ...(input.cues === undefined ? {} : { cues: input.cues }),
    ...(procedure === undefined ? {} : { procedure }),
    ...(trigger === undefined ? {} : { trigger }),
    ...(path === undefined ? {} : { path }),
    ...(input.contentHash === undefined ? {} : { contentHash: input.contentHash }),
  };
}

/**
 * Opt-in notes over the host's existing stores: `fact`/`procedure`/`file` and the other durable kinds are
 * tagged vector records. An `episode` is written once and never modified (plan 219 Task 1, design I8).
 *
 * Creating a fabric starts nothing: no workers, no timers, no tools.
 */
export function createLongTermMemory(options: CreateMemoryFabricOptions): MemoryFabric {
  if (options === null || typeof options !== "object") throw new MemoryValidationError("createLongTermMemory requires options");
  const { memory, observational } = options;
  if (memory === null || typeof memory !== "object" || typeof memory.recall !== "function" || typeof memory.remember !== "function") {
    throw new MemoryValidationError("createLongTermMemory requires a memory instance");
  }
  if (observational !== undefined && typeof observational.session?.entries !== "function") {
    throw new MemoryValidationError("observational must expose session.entries()");
  }
  const limits = memory.limits;
  const settings = resolveMemoryFabricSettings(options);
  const episodeMaxExcerptBytes = options.episodes?.maxExcerptBytes ?? DEFAULT_EPISODE_MAX_EXCERPT_BYTES;
  if (!Number.isSafeInteger(episodeMaxExcerptBytes) || episodeMaxExcerptBytes < 0)
    throw new MemoryValidationError("episodes.maxExcerptBytes must be a non-negative safe integer");
  // Active scope memories, narrowest first, as the package resolved them. A direct caller that passes
  // no bindings keeps one memory: every scope writes there and no scope is "disabled".
  const orderedMemories = options.scopes === undefined ? [memory] : options.scopes.map((binding) => binding.memory);
  const scopeMemories = new Map<FabricScopeLevel, Memory>((options.scopes ?? []).map((binding) => [binding.level, binding.memory]));
  const scoped = scopeMemories.size > 0;

  function memoryForScope(level: Exclude<MemoryNoteScope, "path">): Memory {
    const bound = scopeMemories.get(level);
    if (bound !== undefined) return bound;
    if (!scoped) return memory;
    throw new MemoryValidationError(`scope ${level} is not active`);
  }

  /** The storage level and memory a write targets; `path` notes live in the project resource. */
  function writeTarget(kind: MemoryNoteKind, input: MemoryFabricRememberInput): { level: MemoryNoteScope; memory: Memory } {
    const level = input.scope ?? defaultScopeFor(kind);
    return { level, memory: memoryForScope(level === "path" ? "project" : level) };
  }

  /** The first active scope holding `id`, narrowest first; at most one `getEntry` per scope. */
  async function memoryWithNote(id: string, signal?: AbortSignal): Promise<Memory | undefined> {
    return (await noteWithMemory(id, signal))?.memory;
  }

  /** The same with the note's text, absent when it is damaged: the scope that cannot read the note is the one holding it. */
  async function noteWithMemory(id: string, signal?: AbortSignal): Promise<{ memory: Memory; text?: string } | undefined> {
    for (const candidate of orderedMemories) {
      try {
        const entry = await candidate.getEntry(id, signal === undefined ? {} : { signal });
        if (entry !== undefined) return { memory: candidate, text: entry.text };
      } catch (error) {
        if (isUnreadableNote(error)) return { memory: candidate };
        throw error;
      }
    }
    return undefined;
  }

  /** `episode.corrects` must name a stored episode in an active scope, other than the one being written. */
  async function assertCorrectableEpisode(id: string, self: string | undefined, signal: AbortSignal | undefined): Promise<void> {
    const owner = id === self ? undefined : await memoryWithNote(id, signal);
    const row = owner === undefined ? undefined : await owner.getEntry(id, signal === undefined ? {} : { signal });
    if (row === undefined || parseMemoryNoteMetadata(row.metadata)?.kind !== "episode")
      throw new MemoryValidationError("episode.corrects must reference an accessible, distinct episode");
  }

  /**
   * `evidence` ids as links (plan 209 Task 4). Each id must name a note in an active scope that stays
   * readable wherever a note at `level` is read: a user or agent note may not cite one project's note.
   */
  async function resolveEvidence(
    level: MemoryNoteScope,
    target: Memory,
    ids: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<readonly MemoryNoteLink[]> {
    const allowed = evidenceLevelsFor(level);
    const candidates: readonly Memory[] =
      options.scopes === undefined
        ? [memory]
        : options.scopes
            .filter((binding) =>
              binding.level === "project" ? allowed.has("project") || allowed.has("path") : allowed.has(binding.level as MemoryNoteScope),
            )
            .map((binding) => binding.memory);
    const links: MemoryNoteLink[] = [];
    for (const id of new Set(ids)) {
      let found = false;
      for (const candidate of candidates.includes(target) ? candidates : [target, ...candidates]) {
        const row = await candidate.getEntry(id, signal === undefined ? {} : { signal });
        if (row === undefined || parseMemoryNoteMetadata(row.metadata) === undefined) continue;
        found = true;
        break;
      }
      if (!found) throw new EvidenceNotFoundError(id);
      links.push({ id, relation: EVIDENCE_RELATION });
    }
    return links;
  }

  interface IndexedRowWrite {
    readonly id: string;
    readonly content: string;
    readonly createdAt: string;
    readonly metadata: JsonObject;
    readonly consent?: MemoryConsentInput;
    readonly importance?: number;
    readonly signal?: AbortSignal;
  }

  /** One awaited vector upsert: a rewrite keeps the row id, so consolidation never duplicates ids. */
  async function writeIndexedRow(write: IndexedRowWrite, target: Memory = memory): Promise<void> {
    await target.remember(
      {
        entries: [
          {
            id: write.id,
            text: write.content,
            createdAt: write.createdAt,
            metadata: write.metadata,
            ...(write.consent === undefined ? {} : { consent: write.consent }),
            ...(write.importance === undefined ? {} : { importance: write.importance }),
          },
        ],
      },
      { wait: true, ...(write.signal === undefined ? {} : { signal: write.signal }) },
    );
  }

  async function rememberIndexed(
    kind: MemoryNoteKind,
    input: MemoryFabricRememberInput,
    content: string,
    path: string | undefined,
    writeOptions: MemoryFabricWriteOptions,
    procedure?: { readonly fields?: MemoryProcedure; readonly quarantine?: boolean },
    trigger?: MemoryTrigger,
  ): Promise<MemoryNote> {
    const signal = writeOptions.signal;
    const { level, memory: target } = writeTarget(kind, input);
    const incomingScope = noteScopeKey(level, input.appliesTo);
    // Evidence is checked before any write: an unreadable or foreign id rejects the whole note.
    const evidenceLinks = input.evidence === undefined ? undefined : await resolveEvidence(level, target, input.evidence, signal);
    const ingestedAt = new Date().toISOString();
    const generated = provenanceFor(writeOptions, input.sourceEntryIds, ingestedAt);
    // An episode never folds into another: each one is its own event (I8). A trigger neither: its cue is its identity.
    const consolidate =
      settings.consolidate && kind !== "episode" && kind !== "trigger" && input.id === undefined && input.supersedes === undefined;
    const rawCandidates = consolidate
      ? await recallCandidates(content, new Set([kind]), Date.now(), 1, signal, undefined, undefined, target)
      : [];
    // The write path scores candidates on the active mode's [0,1] similarity: term-set Dice in
    // lexical mode, pre-fusion cosine in hybrid mode (never the RRF rank). Only notes in the same
    // scope may fold together: a project note never absorbs a user preference or a path note.
    const newTerms = settings.retrieval === "lexical" ? analyzeLexical(content) : undefined;
    const candidates: FabricCandidate[] = rawCandidates
      .map((item) => ({
        ...item,
        hit: {
          ...item.hit,
          score: newTerms === undefined ? (item.hit.similarity ?? item.hit.score) : lexicalDice(newTerms, analyzeLexical(item.hit.text)),
        },
      }))
      .filter((item) => noteScopeKey(item.metadata.scope, item.metadata.appliesTo) === incomingScope);
    // A file note only ever folds into the same path: embedding similarity never merges documents.
    let candidate = candidates.find((item) => item.hit.id !== input.id && (kind !== "file" || item.metadata.path === path));
    let plan: MemoryConsolidationPlan | { action: "supersede"; id: string } = consolidate
      ? planMemoryConsolidation({
          kind,
          text: content,
          ...(path === undefined ? {} : { path }),
          threshold: settings.threshold,
          ...(candidate === undefined
            ? {}
            : {
                candidate: {
                  id: candidate.hit.id,
                  text: candidate.hit.text,
                  score: candidate.hit.score,
                  metadata: candidate.metadata,
                },
              }),
        })
      : ({ action: "insert" } as const);

    if (input.supersedes !== undefined) {
      const row = await target.getEntry(input.supersedes, { signal });
      const metadata = row && parseMemoryNoteMetadata(row.metadata);
      if (!row || !metadata || row.id === input.id) {
        // The id is an address across active scopes: name the other scope instead of "not found".
        for (const other of orderedMemories) {
          if (other === target) continue;
          if ((await other.getEntry(input.supersedes, { signal })) !== undefined) {
            throw new MemoryScopeError("supersedes cannot cross scopes; write the note in the scope it belongs to");
          }
        }
        throw new MemoryValidationError("supersedes must reference an accessible, distinct fabric note");
      }
      if (metadata.kind === "episode") throw episodeImmutableError(row.id, "superseded");
      candidate = { hit: { ...row, score: 1 }, metadata };
      plan = { action: "supersede", id: row.id };
    }

    // A write from a refused source is added beside what it would have updated or superseded (follow-up 3): it must
    // not rewrite or retire a note it was not written from.
    const untrusted = writeOptions.untrustedSource !== undefined;
    if (untrusted && (plan.action === "update" || plan.action === "supersede")) {
      plan = { action: "insert" };
      candidate = undefined;
    }

    // The random nonce keeps two identical notes written in the same millisecond distinct.
    let id = input.id ?? createMemoryId("fabric", kind, content, ingestedAt, randomUUID());
    let supersedes = untrusted ? undefined : input.supersedes;
    let createdAt = ingestedAt;
    let consent: MemoryConsentInput | undefined = input.consent;
    let importance = input.importance;
    let hostMetadata: JsonObject = {};
    // A lesson has to earn its place: it starts as a candidate and verifies by use like any candidate.
    let status: MemoryNoteStatus | undefined = writeOptions.status ?? (isLessonTagged(input.tags) ? "candidate" : undefined);
    const decisionStatus: MemoryDecisionStatus | undefined =
      kind === "decision"
        ? (input.decisionStatus ??
          (plan.action === "update" && candidate !== undefined ? candidate.metadata.decisionStatus : undefined) ??
          "proposed")
        : undefined;

    if (plan.action === "supersede" && candidate !== undefined) {
      // Supersede the old row first: a crash between the two writes leaves the old note invalid
      // rather than leaving two current notes.
      await writeIndexedRow(
        {
          id: candidate.hit.id,
          content: candidate.hit.text,
          createdAt: candidate.hit.createdAt,
          metadata: {
            ...(candidate.hit.metadata ?? {}),
            status: "retired",
            auditVerb: "superseded",
            [MEMORY_NOTE_METADATA_KEY]: encodeMemoryNoteMetadata({
              ...candidate.metadata,
              validTo: ingestedAt,
              ...(candidate.metadata.kind === "decision" ? { decisionStatus: "superseded" as const } : {}),
            }),
          },
          ...(candidate.hit.consent === undefined ? {} : { consent: candidate.hit.consent }),
          ...(candidate.hit.importance === undefined ? {} : { importance: candidate.hit.importance }),
          ...(signal === undefined ? {} : { signal }),
        },
        target,
      );
      supersedes = candidate.hit.id;
    } else if (plan.action === "update" && candidate !== undefined) {
      id = candidate.hit.id;
      createdAt = candidate.hit.createdAt;
      hostMetadata = candidate.hit.metadata ?? {};
      consent = input.consent ?? candidate.hit.consent;
      importance = input.importance ?? candidate.hit.importance;
      // A promotion never demotes a note; an agent writing a candidate again is what confirms it.
      const existing = normalizeNoteStatus(candidate.hit.metadata?.status as string | undefined, "verified");
      status =
        kind === "decision" && decisionStatus !== "active"
          ? "candidate"
          : existing === "verified"
            ? candidate.hit.metadata?.status === undefined
              ? undefined
              : "verified"
            : writeOptions.status === "candidate"
              ? "candidate"
              : "verified";
    }

    const links = mergeNoteLinks(input.links, evidenceLinks);
    // A topic key the writer gave, or the one a rewrite already had. LTM never binds (plan 216 Task 3): the wiki does.
    const subject = input.subject ?? (plan.action === "update" ? candidate?.metadata.subject : undefined);
    const created = options.clock?.() ?? 0;
    const incoming: MemoryNoteMetadata = {
      ...toNoteMetadata(
        {
          ...input,
          ...(supersedes === undefined ? {} : { supersedes }),
          ...(decisionStatus === undefined ? {} : { decisionStatus }),
          ...(subject === undefined ? {} : { subject }),
        },
        kind,
        path,
        procedure?.fields,
        trigger,
      ),
      scope: level,
      ...(created > 0 ? { created } : {}),
      ...(input.appliesTo === undefined ? {} : { appliesTo: input.appliesTo }),
      ...(links === undefined ? {} : { links }),
    };
    const merged = plan.action === "update" && candidate !== undefined ? mergeNoteMetadata(candidate.metadata, incoming) : incoming;
    // A procedure step that reads as bypassing a gate is quarantined (plan 220 Task 2): a flagged candidate, never delivered.
    let metadata =
      procedure?.quarantine === true ? { ...merged, flags: [...new Set([...(merged.flags ?? []), PROCEDURE_POLICY_FLAG])] } : merged;
    if (procedure?.quarantine === true) status = "candidate";
    if (untrusted) {
      metadata = { ...metadata, flags: [...new Set([...(metadata.flags ?? []), UNTRUSTED_SOURCE_FLAG])] };
      status = "candidate";
    }
    if (kind === "decision" && decisionStatus !== "active" && status === undefined) status = "candidate";
    // D14: importance is evidence, not a constant. A host value still wins; otherwise S at [0,1).
    importance ??= noteImportance(storageStrength(metadata, options.lifecycle?.storageWeights));

    const { status: _previous, ...hostRest } = hostMetadata;
    await writeIndexedRow(
      {
        id,
        content,
        createdAt,
        metadata: {
          ...hostRest,
          [MEMORY_NOTE_METADATA_KEY]: encodeMemoryNoteMetadata(metadata),
          ...(status === undefined ? {} : { status }),
          generated,
        },
        ...(consent === undefined ? {} : { consent }),
        ...(importance === undefined ? {} : { importance }),
        ...(signal === undefined ? {} : { signal }),
      },
      target,
    );

    return {
      ...noteFields({ ...metadata, ...(status === undefined ? {} : { status }), generated }),
      id,
      kind,
      content,
      ingestedAt: createdAt,
      tokenCount: estimateNoteTokens(content),
      ...(importance === undefined ? {} : { importance }),
      scope: target.scope,
    };
  }

  async function remember(input: MemoryFabricRememberInput, writeOptions: MemoryFabricWriteOptions = {}): Promise<MemoryNote> {
    if (input === null || typeof input !== "object") throw new MemoryValidationError("note input must be an object");
    const kind = input.kind;
    if ((kind as string) === "working") {
      throw new MemoryValidationError(
        'working_memory_retired: kind "working" was retired from long-term memory in 0.13.0; write a durable kind (fact, preference, procedure, decision) instead',
        "working_memory_retired",
      );
    }
    if (!isMemoryNoteKind(kind)) throw new MemoryValidationError(`Unknown memory note kind: ${String(kind)}`);
    assertRememberInput(input, limits.maxEntryTextChars);
    if (input.cues !== undefined) {
      // Cues are validated by name and trust-scanned with the note; redaction is the store's, as for every field.
      validateCuesInput(input.cues);
      const scan = scanScopedMemoryContent(cueText(input.cues));
      if (!scan.ok) throw new MemoryValidationError(`cues refused by the trust scan: ${scan.class}`);
    }
    if (kind === "episode") {
      if (input.episode === undefined) throw new MemoryValidationError('kind "episode" requires the episode fields');
      validateEpisodeInput(input.episode, {
        maxExcerptBytes: episodeMaxExcerptBytes,
        ...(input.sourceEntryIds === undefined ? {} : { sourceEntryIds: input.sourceEntryIds }),
      });
      const scan = scanScopedMemoryContent(
        [input.episode.title, input.content ?? "", ...(input.episode.excerpts ?? []).map((excerpt) => excerpt.text)].join("\n"),
      );
      if (!scan.ok) throw new MemoryValidationError(`episode refused by the trust scan: ${scan.class}`);
      if (input.episode.corrects !== undefined) await assertCorrectableEpisode(input.episode.corrects, input.id, writeOptions.signal);
    }
    // I8: a stored episode is never rewritten, whatever kind the new write names.
    if (input.id !== undefined) {
      const existing = await memoryWithNote(input.id, writeOptions.signal);
      const row = existing === undefined ? undefined : await existing.getEntry(input.id, { signal: writeOptions.signal });
      if (row !== undefined && (kind === "episode" || parseMemoryNoteMetadata(row.metadata)?.kind === "episode"))
        throw episodeImmutableError(input.id, "rewritten");
    }
    if (kind === "decision") {
      const scan = scanScopedMemoryContent(`${input.content ?? ""}\n${input.rationale ?? ""}`);
      if (!scan.ok) throw new MemoryValidationError(`decision refused by the trust scan: ${scan.class}`);
    }
    if (kind !== "file" && input.path !== undefined) throw new MemoryValidationError('"path" is only valid for kind "file"');
    let path: string | undefined;
    if (kind === "file") {
      path = input.path;
      if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
        throw new MemoryValidationError('kind "file" requires a non-empty path without NUL');
      }
      if (path.length > limits.maxEntryTextChars) throw new MemoryValidationError(`path exceeds ${limits.maxEntryTextChars} characters`);
    }
    // Procedural memory (plan 220 Task 2): one validator for every writer; steps and preconditions join the body.
    const procedure = kind === "procedure" ? validateProcedureInput(input) : undefined;
    if (procedure !== undefined) {
      if (input.evidence === undefined && writeOptions.generatedBy !== "rehearsal") throw new ProcedureRequiresEvidenceError();
      const scan = scanScopedMemoryContent(procedureScanText(procedure));
      if (!scan.ok) throw new MemoryValidationError(`procedure refused by the trust scan: ${scan.class}`);
    }
    // Conditioned responses (plan 220 Task 4): only the four authors; tool output has no door (memory.insert refuses the kind).
    let trigger: MemoryTrigger | undefined;
    if (kind === "trigger") {
      trigger = validateTriggerInput(input.trigger);
      if ((trigger.origin === "rehearsal") !== (writeOptions.generatedBy === "rehearsal"))
        throw new TriggerOriginError("trigger_origin: origin rehearsal is Rehearsal's write, and only Rehearsal writes it");
      if ((trigger.origin === "sleep") !== (writeOptions.generatedBy === "sleep"))
        throw new TriggerOriginError("trigger_origin: origin sleep is Sleep's write, and only Sleep writes it");
      if (trigger.origin === "lesson" && input.evidence === undefined)
        throw new TriggerOriginError("trigger_origin: a lesson trigger cites its lesson as evidence");
      const scan = scanScopedMemoryContent(`${input.content ?? ""}\n${triggerScanText(trigger)}`);
      if (!scan.ok) throw new MemoryValidationError(`trigger refused by the trust scan: ${scan.class}`);
    }
    const content = (kind === "procedure" ? procedureBody(input.content, procedure) : input.content) ?? path;
    if (content === undefined) throw new MemoryValidationError(`content is required for kind "${kind}"`);
    if (kind === "procedure" && content.length > limits.maxEntryTextChars)
      throw new MemoryValidationError(`content exceeds ${limits.maxEntryTextChars} characters`);
    // A procedure or trigger that reads as bypassing a gate is quarantined: a flagged candidate, never delivered or fired.
    const quarantine =
      (kind === "procedure" && readsAsPolicyBypass(content)) || (kind === "trigger" && triggerReadsAsPolicyBypass(content));
    return rememberIndexed(
      kind,
      input,
      content,
      path,
      writeOptions,
      procedure === undefined && !quarantine ? undefined : { ...(procedure === undefined ? {} : { fields: procedure }), quarantine },
      trigger,
    );
  }

  /**
   * Time-scoped archive search reads every archived metadata row in the bound instead of the
   * relevance top-K, so an event date outside that top-K is still found. The main store is the one
   * `options.vectorStore` backs; a read-only team store falls back to the relevance path.
   */
  async function scanArchivedWindow(
    source: Memory,
    kinds: ReadonlySet<MemoryNoteKind>,
    asOfMs: number,
    limit: number,
    window: { readonly from?: number; readonly to?: number },
    signal?: AbortSignal,
  ): Promise<FabricCandidate[] | undefined> {
    const store = options.vectorStore;
    if (source !== memory || store?.scanMetadata === undefined) return undefined;
    const rows: { readonly id: string; readonly createdAt: string; readonly metadata: MemoryNoteMetadata }[] = [];
    let cursor: string | undefined;
    let scanned = 0;
    while (scanned < ARCHIVE_WINDOW_SCAN_ROWS) {
      const page = await store.scanMetadata({
        scope: { tenantId: source.scope.tenantId, resourceId: source.scope.resourceId },
        limit: Math.min(ARCHIVE_WINDOW_PAGE, ARCHIVE_WINDOW_SCAN_ROWS - scanned),
        ...(cursor === undefined ? {} : { cursor }),
        ...(signal === undefined ? {} : { signal }),
      });
      scanned += page.rows.length;
      for (const row of page.rows) {
        const metadata = parseMemoryNoteMetadata(row.metadata);
        if (
          metadata === undefined ||
          metadata.status !== "archived" ||
          !kinds.has(metadata.kind) ||
          !isMemoryNoteValidAt(metadata, asOfMs) ||
          !noteInWindow(metadata, row.createdAt, window.from, window.to)
        )
          continue;
        rows.push({ id: row.id, createdAt: row.createdAt, metadata });
      }
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    // Newest event first in the window; `order: "time"` re-sorts the appended rows afterwards.
    rows.sort((a, b) => noteTime(b.metadata, b.createdAt) - noteTime(a.metadata, a.createdAt) || a.id.localeCompare(b.id));
    const selected = rows.slice(0, limit);
    if (selected.length === 0) return [];
    const records = await source.get(
      selected.map((row) => row.id),
      signal === undefined ? {} : { signal },
    );
    const byId = new Map(records.map((record) => [record.id, record]));
    return selected.flatMap((row) => {
      const record = byId.get(row.id);
      return record === undefined ? [] : [{ hit: { ...record, score: 0 }, metadata: row.metadata }];
    });
  }

  /**
   * One bounded candidate batch for both recall and the write path: explicit oversample because
   * kind, validity, and foreign-row filtering happen here (`memory.recall` oversamples only when
   * scoring resolves).
   */
  async function recallCandidates(
    query: string,
    kinds: ReadonlySet<MemoryNoteKind>,
    asOfMs: number,
    limit: number,
    signal?: AbortSignal,
    scoring?: RecallScoringOptions,
    minSimilarity?: number,
    source: Memory = memory,
    allowArchived = false,
    window?: { readonly from?: number; readonly to?: number },
    preferSemantic?: boolean,
    lexical?: ScopeLexicalRecall,
  ): Promise<FabricCandidate[]> {
    const scanned =
      allowArchived && window !== undefined ? await scanArchivedWindow(source, kinds, asOfMs, limit, window, signal) : undefined;
    if (scanned !== undefined) return scanned;
    return recallIndexedCandidates(source, query, kinds, asOfMs, limit, {
      recallWindow: options.recallWindow,
      minSimilarity,
      scoring,
      signal,
      allowArchived,
      preferSemantic,
      ...(lexical === undefined ? {} : { lexical }),
    });
  }

  /** Tombstone one note. Scope is the memory instance's own thread scope. */
  async function forget(input: MemoryFabricForgetInput, forgetOptions: MemoryFabricWriteOptions = {}): Promise<MemoryFabricForgetResult> {
    if (input === null || typeof input !== "object") throw new MemoryValidationError("forget requires an input object");
    if (input.hold !== undefined && typeof input.hold !== "boolean") throw new MemoryValidationError("hold must be a boolean");
    const signal = forgetOptions.signal === undefined ? {} : { signal: forgetOptions.signal };
    if (!isMemoryId(input.id)) throw new MemoryValidationError("note id must be 12 lowercase hex characters");
    const held = input.hold === true;
    const found = await noteWithMemory(input.id, forgetOptions.signal);
    if (found === undefined) return { id: input.id, deleted: 0, held };
    // The quotes go first, then the note: a store that keeps a file map (markdown) rewrites it on the removal, which then
    // also drops the corrected rows' old text. A legal hold deletes and redacts nothing.
    if (!held && found.text !== undefined) await forgetQuotes(found.text, forgetOptions.signal);
    const deleted = await found.memory.forget({ ids: [input.id], hold: held }, signal);
    return { id: input.id, deleted, held };
  }

  // Plan 220.1 Task 9.1 (F11): a forget also reaches the verbatim history that quoted the note. The stored exchange and
  // episode rows of every writable scope lose each quoted run (`forgotten-quotes.ts`), and the in-process registry lets
  // the exchange archive redact a turn written after the forget (the deleting session's own turn).
  const forgottenQuotes = createForgottenQuotes();
  async function forgetQuotes(text: string, signal: AbortSignal | undefined): Promise<void> {
    const fingerprint = quoteFingerprint(text);
    if (fingerprint === undefined) return;
    forgottenQuotes.add(text);
    for (const scopeMemory of orderedMemories) {
      // The store erases the old texts from its files once, with the scope's last rewrite.
      const rewrites: ((options: VectorWriteOptions) => Promise<unknown>)[] = [];
      for (const record of await verbatimHistory(scopeMemory, text, signal)) {
        const metadata = parseMemoryNoteMetadata(record.metadata);
        const nextText = redactQuotes(record.text, [fingerprint]);
        if (nextText !== record.text) rewrites.push((options) => scopeMemory.correct(record.id, nextText, options));
        const excerpts = metadata?.episode?.excerpts;
        if (excerpts === undefined || !excerpts.some((excerpt) => redactQuotes(excerpt.text, [fingerprint]) !== excerpt.text)) continue;
        const redactExcerpts = (current: JsonObject): JsonObject => {
          const fabric = current[MEMORY_NOTE_METADATA_KEY] as JsonObject | undefined;
          const episode = fabric?.episode as JsonObject | undefined;
          if (fabric === undefined || episode === undefined || !Array.isArray(episode.excerpts)) return current;
          const redacted = (episode.excerpts as JsonObject[]).map((excerpt) =>
            typeof excerpt.text === "string" ? { ...excerpt, text: redactQuotes(excerpt.text, [fingerprint]) } : excerpt,
          );
          return { ...current, [MEMORY_NOTE_METADATA_KEY]: { ...fabric, episode: { ...episode, excerpts: redacted } } };
        };
        rewrites.push((options) => scopeMemory.patchMetadata(record.id, redactExcerpts, options));
      }
      for (const [index, rewrite] of rewrites.entries())
        await rewrite({ ...(signal === undefined ? {} : { signal }), erase: index === rewrites.length - 1 ? "now" : "later" });
    }
  }

  /** Every exchange and episode row of one scope (a metadata scan), or the lexical best matches when the store cannot scan. */
  async function verbatimHistory(source: Memory, text: string, signal: AbortSignal | undefined) {
    const store = options.vectorStore;
    const readOptions = signal === undefined ? {} : { signal };
    const history = (metadata: JsonObject | undefined): boolean => {
      const kind = parseMemoryNoteMetadata(metadata)?.kind;
      return kind === "exchange" || kind === "episode";
    };
    if (store?.scanMetadata === undefined) {
      const { hits } = await source.recall(text, { topK: FORGET_QUOTE_RECALL, ...readOptions });
      return hits.filter((hit) => history(hit.metadata));
    }
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.scanMetadata({
        scope: { tenantId: source.scope.tenantId, resourceId: source.scope.resourceId },
        limit: ARCHIVE_WINDOW_PAGE,
        ...(cursor === undefined ? {} : { cursor }),
        ...readOptions,
      });
      for (const row of page.rows) if (history(row.metadata)) ids.push(row.id);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    const records = [];
    for (let offset = 0; offset < ids.length; offset += ARCHIVE_WINDOW_PAGE)
      records.push(...(await readableRecords(ids.slice(offset, offset + ARCHIVE_WINDOW_PAGE), (some) => source.get(some, readOptions))));
    return records;
  }

  const tracker = createFabricCitationTracker();
  // One bounded activation score (plan 219.1 Task 4). The strength terms need the scope-session clock: a library
  // caller with neither a lifecycle nor a clock ranks by relevance and the scope term only.
  const activation = resolveActivationConfig(options.activation);
  const loadCandidates = createScopeRecall({
    // Read-only levels (the team store) join shadowing and activation but never a write.
    scopes: [...(options.scopes ?? [{ level: "project", memory }]), ...(options.readOnlyScopes ?? [])],
    recallCandidates,
    activation,
    ...(options.lifecycle === undefined && options.clock === undefined
      ? {}
      : {
          strength: () => ({
            clock: options.clock?.() ?? 0,
            ...(options.lifecycle === undefined
              ? {}
              : { decay: options.lifecycle.decay, storageWeights: options.lifecycle.storageWeights }),
          }),
        }),
  });
  /** Notes by id across every active scope; the narrowest scope wins an id collision. */
  async function getNotesAcrossScopes(ids: readonly string[], signal?: AbortSignal): Promise<readonly MemoryVectorRecord[]> {
    const found = new Map<string, MemoryVectorRecord>();
    for (const scopeMemory of orderedMemories) {
      const missing = ids.filter((id) => !found.has(id));
      if (missing.length === 0) break;
      for (const record of await scopeMemory.get(missing, signal === undefined ? {} : { signal })) {
        if (!found.has(record.id)) found.set(record.id, record);
      }
    }
    return [...found.values()];
  }
  const navigateNotes = createNoteNavigator({
    memories: orderedMemories,
    ...(options.vectorStore === undefined ? {} : { vectorStore: options.vectorStore }),
    ...(options.notify === undefined ? {} : { notify: options.notify }),
  });
  const recall = createFabricRecall({
    loadCandidates,
    limits,
    onRecall: options.onRecall,
    ...(options.queryExpansion === true ? { queryExpansion: true } : {}),
    ...(options.recallWindow === undefined ? {} : { recallWindow: options.recallWindow }),
    gather: activation.modes.gather,
    metamemory: activation.metamemory,
    readNotes: (ids, signal) => getNotesAcrossScopes(ids, signal),
  });
  const lifecycles = orderedMemories.map((scopeMemory) => createFabricLifecycle(scopeMemory));
  const routedVerify = async (id: string, verifyOptions: { readonly signal?: AbortSignal } = {}): Promise<boolean> => {
    const target = await memoryWithNote(id, verifyOptions.signal);
    const index = target === undefined ? -1 : orderedMemories.indexOf(target);
    return index < 0 ? false : lifecycles[index]!.verify(id, verifyOptions);
  };
  const routedRecordUses = async (
    sessionKey: string,
    ids: readonly string[],
    recordOptions: RecordUsesOptions = {},
  ): Promise<readonly string[]> => (await Promise.all(lifecycles.map((item) => item.recordUses(sessionKey, ids, recordOptions)))).flat();
  const routedPin = async (id: string, pinned = true, pinOptions: { readonly signal?: AbortSignal } = {}): Promise<boolean> => {
    const target = await memoryWithNote(id, pinOptions.signal);
    const index = target === undefined ? -1 : orderedMemories.indexOf(target);
    return index < 0 ? false : lifecycles[index]!.pin(id, pinned, pinOptions);
  };

  /**
   * Sleep (plan 221 Task 2). The `forget` job is the former maintenance pass (plan 188.4 Tasks 4-5): archive and
   * capacity per scope, with no model call. The `conflicts` job (Task 3) merges duplicates and has `sleep.model` judge
   * conflicts among the notes written since its cursor. The `semanticize` job (Task 4) turns claims that recur across
   * episodes into candidate notes through Rehearsal's write gate. Task 5: `procedures` extracts a procedure from
   * repeated successful episodes through the same gate; `triggers` acquires candidate `remind` triggers from failures
   * that recur after the same call, and extinguishes spent ones, with no model call; `skills` proposes mature
   * procedures through plan 220 Task 3's graduation, or lists them when nobody can be asked. Last, `pack` (plan 223.1
   * Task 5) stores the scope's notes in fewer bytes, with nothing lost and no model call.
   */
  const store = options.vectorStore;
  // Rehearsal's write gate, with no session: Sleep's notes pass every check Rehearsal's do (plan 221 Tasks 4-5).
  const sleepWritePort = createLtmRehearsalPort({
    remember,
    activeScopes: (options.scopes ?? [{ level: "project" as const, memory }]).map((binding) => binding.level),
    ...(options.sleep?.root === undefined ? {} : { root: options.sleep.root }),
    scopes: options.scopes ?? [{ level: "project", memory }],
    prefixBlocks: () => [],
    // Plan 221 Task 7: Sleep never writes back a quote of a note forgotten in this process (`forgotten-quotes.ts`).
    redactForgotten: (text) => forgottenQuotes.redact(text),
  });
  const sleepRunner: SleepRunner | undefined =
    store === undefined
      ? undefined
      : createSleepRunner({
          store,
          scopes: orderedMemories.map((scopeMemory, index) => ({
            tenantId: scopeMemory.scope.tenantId,
            resourceId: scopeMemory.scope.resourceId,
            index,
          })),
          jobs: [
            createForgetJob({
              memories: orderedMemories,
              levels: orderedMemories.map((_, index) => options.scopes?.[index]?.level ?? "project"),
              lifecycles,
              store,
              ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
              ...(options.notify === undefined ? {} : { notify: options.notify }),
              ...(options.clock === undefined ? {} : { clock: options.clock }),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
            createConflictsJob({
              memories: orderedMemories,
              lifecycles,
              store,
              ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
              ...(options.sleep?.client === undefined ? {} : { client: options.sleep.client }),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
            createSemanticizeJob({
              memories: orderedMemories,
              levels: orderedMemories.map((_, index) => options.scopes?.[index]?.level ?? "project"),
              store,
              ...(options.sleep?.client === undefined ? {} : { client: options.sleep.client }),
              write: sleepWritePort.write,
              ...(options.sleep?.semanticize?.minEpisodes === undefined ? {} : { minEpisodes: options.sleep.semanticize.minEpisodes }),
              ...(options.sleep?.semanticize?.maxClustersPerRun === undefined
                ? {}
                : { maxClustersPerRun: options.sleep.semanticize.maxClustersPerRun }),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
            createProceduresJob({
              memories: orderedMemories,
              levels: orderedMemories.map((_, index) => options.scopes?.[index]?.level ?? "project"),
              store,
              ...(options.sleep?.client === undefined ? {} : { client: options.sleep.client }),
              write: sleepWritePort.write,
              ...(options.sleep?.procedures?.minEpisodes === undefined ? {} : { minEpisodes: options.sleep.procedures.minEpisodes }),
              ...(options.sleep?.procedures?.maxClustersPerRun === undefined
                ? {}
                : { maxClustersPerRun: options.sleep.procedures.maxClustersPerRun }),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
            createTriggersJob({
              memories: orderedMemories,
              levels: orderedMemories.map((_, index) => options.scopes?.[index]?.level ?? "project"),
              store,
              triggers: options.sleep?.triggers?.enabled ?? (() => false),
              remember,
              extinguish: (scopeIndex, id, extinguishOptions) =>
                lifecycles[scopeIndex]?.extinguishTrigger(id, extinguishOptions) ?? Promise.resolve(false),
              ...(options.sleep?.triggers?.onChanged === undefined ? {} : { onChanged: options.sleep.triggers.onChanged }),
              ...(options.sleep?.triggers?.minPairings === undefined ? {} : { minPairings: options.sleep.triggers.minPairings }),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
            createSkillsJob({
              store,
              graduation: options.sleep?.skills?.graduation ?? (() => undefined),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
            createPackJob({
              store,
              ...(options.sleep?.now === undefined ? {} : { now: options.sleep.now }),
            }) as import("../sleep/jobs.js").SleepJob<unknown>,
          ],
          ...(options.sleep?.jobs === undefined ? {} : { enabled: options.sleep.jobs }),
          ...(options.sleep?.maxModelCalls === undefined ? {} : { maxModelCalls: options.sleep.maxModelCalls }),
          ...(options.sleep?.maxMillis === undefined ? {} : { maxMillis: options.sleep.maxMillis }),
          ...(options.sleep?.leases === undefined ? {} : { leases: options.sleep.leases }),
          ...(options.sleep?.now === undefined ? {} : { now: options.sleep.now }),
        });
  const sleep: MemoryFabric["sleep"] = async (sleepOptions = {}) => {
    if (sleepRunner === undefined) throw new MemoryValidationError("forgetting requires scanMetadata");
    return sleepRunner.run(sleepOptions);
  };
  const maintain: MemoryFabric["maintain"] = async () => {
    throw new MemorySystemError(
      "maintain_retired",
      'maintain() is retired: run sleep({ jobs: ["forget"] }) (memory:sleep { jobs: ["forget"] })',
    );
  };

  const fabric: MemoryFabric = {
    remember,
    recall,
    maintain,
    sleep,
    searchConversation: createFabricConversationSearch({ observational: options.observational }),
    forget,
    verify: routedVerify,
    pin: routedPin,
    recordUses: routedRecordUses,
    registerContextBuild: (hooks: HookRegistrar, providerOptions?: MemoryContextProviderOptions) =>
      registerMemoryFabricContext(
        hooks,
        memory,
        providerOptions,
        recall,
        options.inject,
        tracker,
        { recordUses: routedRecordUses },
        options.touchedPaths,
      ),
    tools: createLongTermMemoryTools({
      modes: activation.modes,
      metamemory: activation.metamemory,
      memory,
      remember,
      recall,
      forget,
      tracker,
      noteMemory: (id, signal) => memoryWithNote(id, signal),
      navigateNotes,
      readNotes: (ids, signal) => getNotesAcrossScopes(ids, signal),
      ...(options.scopes === undefined ? {} : { scopeLevel: options.scopes[orderedMemories.indexOf(memory)]?.level ?? "project" }),
      scopeLevels: [
        ...(options.scopes ?? [{ level: "project" as const, memory }]).map((binding) => binding.level),
        ...(options.readOnlyScopes ?? []).map((binding) => binding.level),
      ],
      ...(options.touchedPaths === undefined ? {} : { touchedPaths: options.touchedPaths }),
      cues: { time: activation.time, context: activation.context },
      lifecycle: {
        verify: (id, signal) => routedVerify(id, signal === undefined ? {} : { signal }),
        pin: (id, pinned, signal) => routedPin(id, pinned, signal === undefined ? {} : { signal }),
      },
    }),
  };
  bindForgottenQuotes(fabric, forgottenQuotes);
  return fabric;
}

/**
 * Rehearsal's door into long-term memory (plan 219 Task 2, design §5.5, I9). The session tiers' Rehearsal worker hands
 * each write here; this module runs the write gates (trust, secret, ephemeral, derivable, grounding, scope, and narrowing by
 * contradiction), moved here when session consolidation was retired (plan 219 Task 3), and then the ordinary
 * `remember` path, so write-time consolidation, the never-demote rule, the episode rules (I8), cue limits and
 * redaction all apply. Every write is a `candidate` stamped `generated: { by: "rehearsal", at, session }`. Nothing
 * here calls a model.
 */

import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { type ContextBlock, redactSecrets } from "@arnilo/prism";
import { analyzeLexical, lexicalCoverage, type Memory, MemoryError, scanScopedMemoryContent } from "@arnilo/prism-memory-system/core";
import { isMemoryId } from "../session/types.js";
import { noteScopeKey, recallIndexedCandidates } from "./create.js";
import { createFabricFileJail } from "./files.js";
import { fixProcedureId, fixProcedureKey } from "./fix-procedures.js";
import { exportedRecords } from "./lifecycle/index.js";
import { hasProcedureFields, type MemoryProcedureWhen, procedureBody, procedureScanText, validateProcedureInput } from "./procedures.js";
import { SCOPE_DEPTH } from "./scope/recall.js";
import { untrustedClass } from "./taint.js";
import { type MemoryTriggerInput, type MemoryTriggerResponse, validateTriggerInput } from "./triggers.js";
import {
  cueText,
  encodeMemoryNoteMetadata,
  isMemoryNoteValidAt,
  MEMORY_NOTE_METADATA_KEY,
  type MemoryEpisode,
  type MemoryFabric,
  type MemoryFabricScopeBinding,
  type MemoryNoteCues,
  type MemoryNoteKind,
  type MemoryNoteScope,
  parseMemoryNoteMetadata,
  validateAppliesTo,
  validateCuesInput,
  validateNoteKey,
} from "./types.js";

/** Files whose content a note may simply restate; the repository's own instructions. */
export const DEFAULT_DERIVABLE_FROM: readonly string[] = ["AGENTS.md", "README.md", "package.json", "CLAUDE.md"];
export const MAX_DERIVABLE_FILE_BYTES = 64 * 1024;
export const MAX_DERIVABLE_FILES = 16;
/** A note whose terms are this covered by a derivable file adds nothing a reader can look up. */
export const DERIVABLE_COVERAGE = 0.9;

/**
 * Words a note may add to what it cites: temporal and sequence connectives, discourse connectives, particles and
 * frequency adverbs. They join claims but state none. Negations, quantities, modals and every other word stay checked
 * (plan 221 Task 7 follow-up: "npm test fails ... until the fixtures are generated" was refused for "until").
 */
const GROUNDING_CONNECTIVES: ReadonlySet<string> = new Set(
  (
    "until after before since once while whenever also both each every therefore thus hence because though although " +
    "however about across along around back up down out over onto via within per again already still yet often " +
    "sometimes usually typically generally first later earlier next afterwards meanwhile instead"
  )
    .split(" ")
    .flatMap((word) => [...analyzeLexical(word)]),
);

function groundingTerms(text: string, { note = false }: { readonly note?: boolean } = {}): Set<string> {
  const terms = new Set<string>();
  for (const term of analyzeLexical(text)) if (!note || !GROUNDING_CONNECTIVES.has(term)) terms.add(term);
  // Recall drops one-character tokens. A single-digit quantity still changes a claim.
  for (const digit of text.match(/(?<![\p{L}\p{N}])\p{N}(?![\p{L}\p{N}])/gu) ?? []) terms.add(digit);
  return terms;
}

/** Words a grounding refusal names. */
const MAX_UNCOVERED_WORDS = 12;

/**
 * The note's own words its evidence does not hold, so the writer can replace them: a refusal that named none had a small
 * model shorten one note word by word until the pass ran out of turns (plan 223 Task 0.6).
 */
function uncoveredWords(text: string, evidence: ReadonlySet<string>): string[] {
  const words = new Set<string>();
  for (const word of text.match(/[\p{L}\p{N}_]+/gu) ?? [])
    if ([...groundingTerms(word, { note: true })].some((term) => !evidence.has(term))) words.add(word);
  return [...words].slice(0, MAX_UNCOVERED_WORDS);
}

/**
 * Determine whether a note is only true for a moment: a line reference, a temp path, a commit hash,
 * a branch name, or a date it would outlive. A date is not ephemeral when the note states its own
 * validity bound (`since`, `until`, `as of`), which is the durable form of a dated claim.
 */
export function ephemeralReason(text: string, scratchDir = tmpdir()): string | undefined {
  if (/:\d+/.test(text)) return "line-reference";
  if (text.includes("/tmp/") || (scratchDir.length > 1 && text.includes(scratchDir))) return "temp-path";
  if (/\b[0-9a-f]{7,40}\b/.test(text)) return "commit-hash";
  if (/\bbranch\b[^\n]{0,40}[\w.-]+\/[\w./-]+/i.test(text)) return "branch-name";
  if (/\b\d{4}-\d{2}-\d{2}\b/.test(text) && !/\b(?:valid|since|until|as of|expires)\b/i.test(text)) return "date";
  return undefined;
}

export interface DerivableSource {
  readonly path: string;
  readonly text: string;
  readonly terms: ReadonlySet<string>;
}

/**
 * Read the derivable files once through the fabric file jail: inside the project root, each file capped at
 * 64 KiB; a symlink or `..` escape, a missing or unreadable file is skipped, never trusted.
 */
export async function loadDerivableSources(
  root: string,
  files: readonly string[] = DEFAULT_DERIVABLE_FROM,
): Promise<readonly DerivableSource[]> {
  const jail = createFabricFileJail(root, { maxFileBytes: MAX_DERIVABLE_FILE_BYTES });
  const sources: DerivableSource[] = [];
  for (const path of [...new Set(files)].slice(0, MAX_DERIVABLE_FILES)) {
    try {
      await jail.resolve(path);
      const content = await jail.read(path);
      sources.push({ path, text: content.text, terms: analyzeLexical(content.text) });
    } catch {
      // outside the root, missing or unreadable: skipped
    }
  }
  return sources;
}

/** The kinds Rehearsal writes. `agent` scope is never a target (the widening rule stands). */
export type RehearsalNoteKind = "fact" | "preference" | "decision" | "procedure" | "episode" | "trigger";

/** Identical failure events a Rehearsal trigger must cite (plan 220 Task 4). */
export const REHEARSAL_TRIGGER_MIN_FAILURES = 2;
/** The tag a note recording a failed call carries, one per signature (plan 220.1 Task 2): `failure:<12-hex signature>`. */
export const FAILURE_TAG_PREFIX = "failure:";
/** Earlier sessions' notes one signature counts at most (plan 220.1 Task 2). */
export const MAX_PRIOR_FAILURE_NOTES = 4;
/** The most of this session's agent notes Rehearsal is shown (plan 220.1 Task 3). */
export const MAX_SESSION_NOTES = 16;
/** Characters of one session note's text Rehearsal is shown. */
const SESSION_NOTE_CHARS = 160;
const SIGNATURE = /^[a-f0-9]{12}$/;
export type RehearsalWriteScope = "user" | "project" | "path";

/**
 * Why a gate refused a write. `exception` signals a refused scope override. `ungrounded` signals missing STM term coverage.
 */
export const REHEARSAL_REJECTIONS = [
  "trust",
  "secret",
  "ephemeral",
  "derivable",
  "scope",
  "exception",
  "ungrounded",
  "collision",
  "invalid",
] as const;
export type RehearsalRejection = (typeof REHEARSAL_REJECTIONS)[number];

export interface RehearsalWriteInput {
  readonly kind: RehearsalNoteKind;
  /** The note text; an episode's narrative. */
  readonly text: string;
  readonly scope: RehearsalWriteScope;
  readonly appliesTo?: readonly string[];
  /** In [0,1], from the record's relevance. */
  readonly importance?: number;
  /** The STM record ids and session entry ids the note rests on. */
  readonly sourceIds: readonly string[];
  readonly cues?: MemoryNoteCues;
  /** `kind: "procedure"` only (plan 220 Task 2): the shared procedure validator checks these in the write gate. */
  readonly when?: MemoryProcedureWhen;
  readonly steps?: readonly string[];
  readonly preconditions?: readonly string[];
  /** `kind: "trigger"` only (plan 220 Task 4): the cue and the response; the shared trigger validator checks them. */
  readonly cue?: MemoryTriggerInput["cue"];
  readonly response?: MemoryTriggerResponse;
  readonly key?: string;
  /** Why the new claim and the remaining same-subject notes can both stand. */
  readonly coexistReason?: string;
  /** Required exactly for `kind: "episode"`. */
  readonly episode?: MemoryEpisode;
  /** The cited records hold a user statement: an explicit statement is never refused as ephemeral (the retired gate's rule). */
  readonly explicit?: boolean;
  /**
   * A wider (user or agent scope) note this one contradicts here. The write becomes a narrower exception: it takes
   * the wider note's `key` and stores `overrides`, so narrowest-scope-wins shadowing applies, and the wider note
   * gains this project's id in `contradictedIn` (ids only). Never from a `user`-scope note.
   */
  readonly overrides?: string;
  /** The note this write corrects (plan 219 Task 5): a superseding note with lineage, in the corrected note's scope. */
  readonly supersedes?: string;
  /**
   * `kind: "episode"` only (plan 220.1 Task 2): the signatures of the episode's failed calls, set by the worker (not the
   * model). Stored as `failure:<signature>` tags, so a later session's Rehearsal finds the recurrence.
   */
  readonly failures?: readonly string[];
  /**
   * 1-8 note ids the note rests on, stored as `evidence` links (plan 221 Task 4: Sleep cites the episodes and notes a
   * semanticized claim recurs in). Each must be readable wherever the note is read, or the write is refused.
   */
  readonly evidence?: readonly string[];
}

/** A long-term note as Rehearsal sees it (plan 219 Task 5): its text and the fields the judgment and the pairing read. */
export interface RehearsalNoteView {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly status: "candidate" | "verified";
  readonly level: MemoryNoteScope;
  readonly appliesTo?: readonly string[];
  /** The note's stable subject id, when it was written with one (`memory.insert { key }`): matched like an entity. */
  readonly key?: string;
  /** Cue entities and `appliesTo`: what a passed outcome or a correction is matched against. */
  readonly entities: readonly string[];
  readonly reconsolidate: boolean;
  readonly harmful: number;
  readonly useSessions: number;
  /** An episode's head; a correction of it is a correcting episode. */
  readonly episode?: Pick<MemoryEpisode, "title" | "outcome" | "startedAt" | "endedAt" | "files">;
}

/** The lifecycle calls Rehearsal's note decisions make; the existing lifecycle events, no second counter. */
export interface RehearsalLifecycle {
  /** One use for this session (`recordUses`): a candidate verifies at `verifyAfterSessions` distinct sessions. */
  strengthen(sessionId: string, id: string, signal?: AbortSignal): Promise<boolean>;
  /** Harmful evidence (`recordEvidence`): never deletes; a verified note returns to candidate and leaves passive delivery. */
  flag(id: string, signal?: AbortSignal): Promise<boolean>;
  /** Retire a note Rehearsal judged wrong with nothing to replace it (`validTo` set, status `retired`). */
  retire(id: string, signal?: AbortSignal): Promise<boolean>;
  /** Notes marked `reconsolidate: true` in the active scopes, at most `limit`. */
  reconsolidating(limit: number, signal?: AbortSignal): Promise<readonly string[]>;
}

type CollisionCandidate = { readonly id: string; readonly kind: string; readonly text: string };

export type RehearsalWriteResult =
  | { readonly ok: true; readonly id: string }
  | {
      readonly ok: false;
      readonly reason: RehearsalRejection | "cue_limit" | "episode_excerpts_too_large";
      readonly text: string;
      readonly invalidCause?: "cue_time" | "cues" | "key" | "applies_to" | "supersedes" | "content" | "remember";
      readonly candidates?: readonly CollisionCandidate[];
    };

export interface RehearsalWriteContext {
  /** The session the write comes from; absent for a Sleep write, which is offline and belongs to no session. */
  readonly session?: string;
  /** Who writes through the gate: Rehearsal (default) or Sleep (plan 221 Task 4). Stamped as `generated.by`. */
  readonly writer?: "rehearsal" | "sleep";
  /** Descriptions of the STM records cited by this write, resolved by the worker. */
  readonly sourceTexts: readonly string[];
  /**
   * The trust scan's class when the note is drawn ({@link taintOf}) from a refused passage of a session entry a cited
   * record summarizes: a user turn or tool output (plan 221 Task 7 follow-up). STM's descriptions reword their entries,
   * so a scan of {@link sourceTexts} alone misses a refused turn; the worker resolves the entries. Such a write is
   * refused.
   */
  readonly untrustedSource?: string;
  /**
   * The trust scan's class of any refused source behind this write that the note is not drawn from by words (plan 221
   * Task 7 follow-up 3): a refused user turn or tool output behind a cited STM record, or a cited note flagged
   * `untrusted-source`. The note may reword it into other words, so it is written as a flagged candidate that no
   * channel delivers, and it may not override a wider rule.
   */
  readonly taintedSource?: string;
  /**
   * The most identical failure (`error`) events among the cited records, repeats included (plan 220 Task 4). A trigger
   * needs at least {@link REHEARSAL_TRIGGER_MIN_FAILURES}.
   */
  readonly failureRepeats?: number;
  /**
   * Per failure signature of the cited records (plan 220.1 Task 2), this session's and earlier sessions' failures
   * included. A trigger's `tool.result` cue must name a signature counted here at least
   * {@link REHEARSAL_TRIGGER_MIN_FAILURES} times.
   */
  readonly failureCounts?: Readonly<Record<string, number>>;
  /**
   * The tools of the cited failure records (plan 220.1 Task 9.1). A procedure that cites failures of exactly one tool
   * and gives no `when` is cued on that tool, so the cue lane can deliver it.
   */
  readonly failureTools?: readonly string[];
  readonly secrets?: readonly (string | undefined)[];
  readonly signal?: AbortSignal;
}

/** What the session tiers reach long-term memory through. Package-internal; never a service. */
export interface LtmRehearsalPort {
  write(input: RehearsalWriteInput, context: RehearsalWriteContext): Promise<RehearsalWriteResult>;
  /** The directory and standing-rules text already built for this session; empty before its first build. */
  projectContext(sessionId: string): string;
  /**
   * The readable, current notes among `ids`, then up to `reconsolidating` notes marked for reconsolidation (plan 219
   * Task 5). Archived, retired and superseded notes are left out.
   */
  notes?(
    ids: readonly string[],
    options: { readonly reconsolidating: number; readonly signal?: AbortSignal },
  ): Promise<{ readonly notes: readonly RehearsalNoteView[]; readonly reconsolidating: readonly RehearsalNoteView[] }>;
  /** The lifecycle calls behind `strengthen`, `flag` and `correct`. Absent: those tools answer `ltm_off`. */
  readonly lifecycle?: RehearsalLifecycle;
  /**
   * Plan 220.1 Task 2: for each signature, the current notes of this project from sessions other than `session` that
   * recorded it (an exchange's step trace or an episode, written by the host or Rehearsal): one id per session, at most
   * {@link MAX_PRIOR_FAILURE_NOTES}. Absent signatures found nothing.
   */
  priorFailures?(
    signatures: readonly string[],
    options: { readonly session: string; readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, readonly string[]>>;
  /**
   * Plan 220.1 Task 3: the current notes the agent wrote in `session` (`memory.insert`), one line each, newest last, at
   * most {@link MAX_SESSION_NOTES}. The project block is the frozen session prefix, so without these Rehearsal wrote
   * twins of what the agent had already saved. Empty when there are none.
   */
  sessionNotes?(session: string, options?: { readonly signal?: AbortSignal }): Promise<string>;
}

export interface CreateLtmRehearsalPortOptions {
  readonly remember: MemoryFabric["remember"];
  /** The write scopes this instance has. A note for any other scope is refused with `scope`. */
  readonly activeScopes: readonly MemoryNoteScope[];
  /** The project root the derivable files are read from. Absent: the derivable gate is off. */
  readonly root?: string;
  /** The scope memories, for reading and marking an overridden note. Absent: `overrides` is refused. */
  readonly scopes?: readonly MemoryFabricScopeBinding[];
  /** The project id `contradictedIn` records. Absent: `overrides` is refused. */
  readonly projectId?: string;
  readonly prefixBlocks: (sessionId: string) => readonly ContextBlock[];
  readonly lifecycle?: RehearsalLifecycle;
  /**
   * Plan 221 Task 7: replaces quotes of notes forgotten earlier in this process (`forgotten-quotes.ts`). A write whose
   * text it would change restates a forgotten note and is refused with `secret`: a note written after `memory.forget`
   * (the deleting session's own Rehearsal pass, or Sleep) must not carry the value back. Absent: no check.
   */
  readonly redactForgotten?: (text: string) => string;
}

const REDACTED_MARKER = "[REDACTED]";
const COLLISION_WINDOW = 32;
const SEMANTIC_KINDS = new Set<MemoryNoteKind>(["fact", "preference", "decision", "procedure"]);

function subjectEntities(cues: MemoryNoteCues | undefined): string[] {
  return [...new Set((cues?.entities ?? []).map((entity) => entity.trim().toLowerCase()))].sort();
}

export function createLtmRehearsalPort(options: CreateLtmRehearsalPortOptions): LtmRehearsalPort {
  let derivable: Promise<readonly DerivableSource[]> | undefined;
  const derivableSources = () =>
    (derivable ??= options.root === undefined ? Promise.resolve([]) : loadDerivableSources(options.root).catch(() => []));
  const memories = new Map<MemoryNoteScope, Memory>((options.scopes ?? []).map((binding) => [binding.level, binding.memory]));
  /** The overridden note, when the narrowing rule allows the exception; else the refusal text. */
  const wider = async (
    id: string,
    scope: RehearsalWriteScope,
  ): Promise<{ readonly id: string; readonly key: string; readonly memory: Memory } | string> => {
    if (!isMemoryId(id)) return "overrides must be a 12-hex note id shown in project memory";
    if (scope === "user") return "an exception is narrower than the note it overrides; a user-scope note has nothing wider";
    if (options.projectId === undefined) return "no project scope to record the exception in";
    for (const level of ["user", "agent"] as const) {
      const memory = memories.get(level);
      if (memory === undefined) continue;
      const [record] = await memory.get([id]);
      const metadata = record === undefined ? undefined : parseMemoryNoteMetadata(record.metadata);
      if (record === undefined || metadata === undefined) continue;
      if (SCOPE_DEPTH.indexOf(metadata.scope ?? level) <= SCOPE_DEPTH.indexOf(scope)) return "the overridden note is not wider";
      if (metadata.key === undefined) return "the overridden note has no key to shadow";
      return { id: record.id, key: metadata.key, memory };
    }
    return `overridden note ${id} is not a user or agent note here`;
  };
  const refuse = (reason: RehearsalRejection, text: string): RehearsalWriteResult => ({ ok: false, reason, text });
  /** One readable, current note across the scopes, as Rehearsal sees it. */
  const view = async (id: string, signal?: AbortSignal): Promise<RehearsalNoteView | undefined> => {
    for (const [level, memory] of memories) {
      const [record] = await memory.get([id], signal === undefined ? {} : { signal });
      const metadata = record === undefined ? undefined : parseMemoryNoteMetadata(record.metadata);
      if (record === undefined || metadata === undefined) continue;
      const status = record.metadata?.status ?? "verified";
      if ((status !== "candidate" && status !== "verified") || metadata.validTo !== undefined) return undefined;
      const appliesTo = metadata.appliesTo;
      return {
        id: record.id,
        kind: metadata.kind,
        text: record.text,
        status,
        level: metadata.scope ?? level,
        ...(appliesTo === undefined ? {} : { appliesTo }),
        ...(metadata.key === undefined ? {} : { key: metadata.key }),
        entities: [...new Set([...(metadata.cues?.entities ?? []), ...(appliesTo ?? [])])],
        reconsolidate: metadata.reconsolidate === true,
        harmful: metadata.harmful ?? 0,
        useSessions: metadata.useSessions ?? 0,
        ...(metadata.episode === undefined
          ? {}
          : {
              episode: {
                title: metadata.episode.title,
                outcome: metadata.episode.outcome,
                startedAt: metadata.episode.startedAt,
                endedAt: metadata.episode.endedAt,
                ...(metadata.episode.files === undefined ? {} : { files: metadata.episode.files }),
              },
            }),
      };
    }
    return undefined;
  };
  return {
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    async priorFailures(signatures, { session, signal }) {
      const wanted = new Set(signatures.filter((value) => SIGNATURE.test(value)));
      const found = new Map<string, Map<string, string>>();
      const memory = memories.get("project");
      if (wanted.size === 0 || memory === undefined) return new Map();
      for await (const record of exportedRecords(memory, signal)) {
        const metadata = parseMemoryNoteMetadata(record.metadata);
        if (metadata === undefined || (metadata.kind !== "exchange" && metadata.kind !== "episode")) continue;
        // Only what code wrote counts: the exchange archive (host) and Rehearsal's episodes; an agent insert cannot.
        const by = metadata.generated?.by;
        if (by !== "host" && by !== "rehearsal") continue;
        const status = record.metadata?.status;
        if (status === "archived" || status === "retired" || metadata.validTo !== undefined) continue;
        const from = metadata.session ?? metadata.generated?.session;
        if (from === undefined || from === session) continue;
        for (const tag of metadata.tags ?? []) {
          if (!tag.startsWith(FAILURE_TAG_PREFIX)) continue;
          const signature = tag.slice(FAILURE_TAG_PREFIX.length);
          if (!wanted.has(signature)) continue;
          const bySession = found.get(signature) ?? new Map<string, string>();
          if (!bySession.has(from) && bySession.size < MAX_PRIOR_FAILURE_NOTES) bySession.set(from, record.id);
          found.set(signature, bySession);
        }
      }
      return new Map([...found].map(([signature, bySession]) => [signature, [...bySession.values()]]));
    },
    async sessionNotes(session, { signal } = {}) {
      const lines: { readonly at: string; readonly line: string }[] = [];
      for (const [level, memory] of memories) {
        for await (const record of exportedRecords(memory, signal)) {
          const metadata = parseMemoryNoteMetadata(record.metadata);
          if (metadata === undefined || metadata.generated?.by !== "agent" || metadata.generated.session !== session) continue;
          const status = record.metadata?.status;
          if (status === "archived" || status === "retired" || metadata.validTo !== undefined) continue;
          const text = record.text.replace(/\s+/g, " ").trim();
          const clipped = text.length > SESSION_NOTE_CHARS ? `${text.slice(0, SESSION_NOTE_CHARS - 1)}…` : text;
          lines.push({ at: metadata.generated.at, line: `- [${record.id}] ${metadata.kind} (${metadata.scope ?? level}): ${clipped}` });
        }
      }
      return lines
        .sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0))
        .slice(-MAX_SESSION_NOTES)
        .map((item) => item.line)
        .join("\n");
    },
    async notes(ids, { reconsolidating, signal }) {
      const notes: RehearsalNoteView[] = [];
      for (const id of new Set(ids)) {
        const found = isMemoryId(id) ? await view(id, signal) : undefined;
        if (found !== undefined) notes.push(found);
      }
      const marked: RehearsalNoteView[] = [];
      if (reconsolidating > 0 && options.lifecycle !== undefined) {
        for (const id of await options.lifecycle.reconsolidating(reconsolidating, signal)) {
          if (ids.includes(id)) continue;
          const found = await view(id, signal);
          if (found !== undefined) marked.push(found);
        }
      }
      return { notes, reconsolidating: marked };
    },
    projectContext: (sessionId) =>
      options
        .prefixBlocks(sessionId)
        .map((block) => {
          const content =
            typeof block.content === "string"
              ? block.content
              : block.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
          return block.title ? `## ${block.title}\n${content}` : content;
        })
        .join("\n\n"),
    async write(input, context) {
      const level: MemoryNoteScope = input.scope === "path" ? "project" : input.scope;
      if ((input.scope as string) === "agent" || !options.activeScopes.includes(level))
        return refuse("scope", `scope ${input.scope} is not a Rehearsal write target here`);
      let invalidCause: "cues" | "key" | "applies_to" | "remember" = "cues";
      try {
        let cues = input.cues === undefined ? undefined : validateCuesInput(input.cues);
        invalidCause = "remember";
        // Procedural memory (plan 220 Task 2): the one validator every writer shares; a non-procedure refuses the fields.
        if (input.kind !== "procedure" && hasProcedureFields(input))
          return {
            ok: false,
            reason: "invalid",
            invalidCause: "remember",
            text: "when, steps and preconditions go with kind procedure only",
          };
        let procedure = input.kind === "procedure" ? validateProcedureInput(input) : undefined;
        // Plan 220.1 Task 9.1: a model may write the fix with steps and no `when` (live Claude Haiku 5.5 did), and a
        // procedure with no `when` is never cue-delivered. One failed tool among the cited records is its cue.
        const failedTools = [...new Set(context.failureTools ?? [])];
        if (procedure !== undefined && procedure.when === undefined && failedTools.length === 1)
          procedure = { ...procedure, when: { tool: failedTools[0]! } };
        // Conditioned responses (plan 220 Task 4): only from repeated identical failures, through the shared validator.
        if (input.kind !== "trigger" && (input.cue !== undefined || input.response !== undefined))
          return { ok: false, reason: "invalid", invalidCause: "remember", text: "cue and response go with kind trigger only" };
        let trigger: MemoryTriggerInput | undefined;
        if (input.kind === "trigger") {
          if ((context.failureRepeats ?? 0) < REHEARSAL_TRIGGER_MIN_FAILURES)
            return refuse(
              "ungrounded",
              `a trigger cites at least ${REHEARSAL_TRIGGER_MIN_FAILURES} identical failure events; these records hold ${context.failureRepeats ?? 0}`,
            );
          const validated = validateTriggerInput({ cue: input.cue, response: input.response, origin: "rehearsal" });
          // Plan 220.1 Task 2: when the cited records carry failure signatures, a tool.result cue guards one of them.
          if (validated.cue.on === "tool.result" && context.failureCounts !== undefined) {
            const counted = context.failureCounts[validated.cue.match.signature] ?? 0;
            if (counted < REHEARSAL_TRIGGER_MIN_FAILURES)
              return refuse(
                "ungrounded",
                `the cue's signature must be a cited failure's (failure=… on the record) seen at least ${REHEARSAL_TRIGGER_MIN_FAILURES} times; it was seen ${counted}`,
              );
          }
          trigger = {
            ...validated,
            ...(validated.cue.on === "tool.result" ? { guards: validated.cue.match.signature } : {}),
          };
        }
        // The body the note stores: the steps and preconditions are content, so they are scanned and grounded with it.
        const body = input.kind === "procedure" ? (procedureBody(input.text, procedure) ?? input.text) : input.text;
        // Grounding reads the writer's words (text, steps, preconditions), not the body's numbering or `Before:` label.
        const grounded = [input.text, ...(procedure?.preconditions ?? []), ...(procedure?.steps ?? [])].join("\n");
        const scanned = [
          body,
          procedureScanText(procedure),
          cueText(cues),
          input.key ?? "",
          input.episode?.title ?? "",
          ...(input.episode?.excerpts ?? []).map((excerpt) => excerpt.text),
        ].join("\n");
        const scan = scanScopedMemoryContent(scanned);
        if (!scan.ok) return refuse("trust", `refused by the trust scan: ${scan.class}`);
        // Taint: a cited text the trust scan refuses refuses the note (an episode included), and so does a refused
        // passage behind a cited record that the note is drawn from.
        const taint = context.untrustedSource ?? context.sourceTexts.map(untrustedClass).find((value) => value !== undefined);
        if (taint !== undefined) return refuse("trust", `restates a record the trust scan refused (${taint}); it is not stored`);
        if (scanned.includes(REDACTED_MARKER) || redactSecrets(scanned, context.secrets ?? []) !== scanned)
          return refuse("secret", "the note holds a secret or a redacted value");
        if (options.redactForgotten !== undefined && options.redactForgotten(scanned) !== scanned)
          return refuse("secret", "the note quotes a note the user had forgotten");
        if (input.kind !== "episode") {
          const ephemeral = ephemeralReason(input.text);
          if (ephemeral !== undefined && input.explicit !== true) return refuse("ephemeral", `only true for a moment (${ephemeral})`);
          const terms = analyzeLexical(input.text);
          if (terms.size > 0 && (await derivableSources()).some((source) => lexicalCoverage(terms, source.terms) >= DERIVABLE_COVERAGE))
            return refuse("derivable", "the repository's own documents already say this");
        }
        if (input.failures !== undefined && (input.kind !== "episode" || !input.failures.every((value) => SIGNATURE.test(value))))
          return { ok: false, reason: "invalid", invalidCause: "remember", text: "failures are an episode's 12-hex signatures" };
        if (context.taintedSource !== undefined && input.overrides !== undefined)
          return refuse("exception", "a note from a refused source cannot override a wider rule");
        const overridden = input.overrides === undefined ? undefined : await wider(input.overrides, input.scope);
        if (typeof overridden === "string") return refuse("exception", overridden);
        if (input.kind !== "episode") {
          const evidence = groundingTerms(context.sourceTexts.join("\n"));
          if (lexicalCoverage(groundingTerms(grounded, { note: true }), evidence) !== 1) {
            const missing = uncoveredWords(grounded, evidence);
            return refuse(
              "ungrounded",
              `every content term must appear in the cited STM records or notes; ${missing.length ? `these do not: ${missing.join(", ")}. Use the records' words, ` : ""}narrow the claim or cite its evidence`,
            );
          }
        }
        const target = memories.get(level);
        const now = Date.now();
        invalidCause = "applies_to";
        if (input.appliesTo !== undefined) validateAppliesTo(input.appliesTo);
        if ((input.scope === "path") !== (input.appliesTo !== undefined))
          return { ok: false, reason: "invalid", invalidCause, text: 'appliesTo is required exactly when scope is "path"' };
        const scope = noteScopeKey(input.scope, input.appliesTo);
        invalidCause = "key";
        let key = overridden?.key ?? (input.key === undefined ? undefined : validateNoteKey(input.key));
        // Plan 220.1 Task 12.5: a procedure citing exactly one failure takes the key the deterministic fix writer gives it,
        // so the two writers meet on one subject and the same-subject check below refuses a duplicate.
        const citedFailures = Object.keys(context.failureCounts ?? {}).filter((signature) => /^[0-9a-f]{12}$/.test(signature));
        const fixKey = key === undefined && input.kind === "procedure" && citedFailures.length === 1;
        if (fixKey) key = fixProcedureKey(citedFailures[0]!);
        // The deterministic writer's note for that failure, still a candidate, is replaced by this richer one; a verified one
        // keeps its counts and the same-subject check asks for an explicit supersedes.
        let supersedes = input.supersedes;
        if (fixKey && supersedes === undefined && input.scope !== "path") {
          const fixId = fixProcedureId(input.scope, key!);
          const fixRow = await target?.getEntry(fixId, { signal: context.signal });
          const fixNote = fixRow && parseMemoryNoteMetadata(fixRow.metadata);
          if (fixNote?.kind === "procedure" && fixNote.key === key && fixRow?.metadata?.status === "candidate") supersedes = fixId;
        }
        invalidCause = "remember";
        if (supersedes !== undefined) {
          if (!isMemoryId(supersedes))
            return { ok: false, reason: "invalid", invalidCause: "supersedes", text: "supersedes must be a 12-hex note id" };
          const row = await target?.getEntry(supersedes, { signal: context.signal });
          const prior = row && parseMemoryNoteMetadata(row.metadata);
          if (!prior || noteScopeKey(prior.scope ?? level, prior.appliesTo) !== scope)
            return refuse("scope", "supersedes must name a note in the same write scope");
          const sameSubject = key !== undefined && prior.key === key && SEMANTIC_KINDS.has(prior.kind);
          if (
            (prior.kind !== input.kind && !sameSubject) ||
            prior.status === "retired" ||
            prior.status === "archived" ||
            !isMemoryNoteValidAt(prior, now)
          )
            return {
              ok: false,
              reason: "invalid",
              invalidCause: "supersedes",
              text: "supersedes must name a current semantic note of the same kind or subject key",
            };
          key ??= prior.key;
          if (cues?.entities === undefined && prior.cues?.entities !== undefined) cues = { ...cues, entities: prior.cues.entities };
        }
        if (target !== undefined && input.kind !== "episode") {
          const subject = [key ?? "", ...(cues?.entities ?? [])].join("\n");
          if (redactSecrets(subject, context.secrets ?? []) !== subject)
            return refuse("secret", "the note holds a secret or a redacted value");
          const entities = subjectEntities(cues);
          if (key !== undefined || entities.length > 0) {
            // shortcut: use the bounded recall window, expand to a dedicated subject index if collisions saturate it.
            const keyTerm = key === undefined ? "" : `prismnotekey${createHash("md5").update(key).digest("hex")}`;
            const query = [keyTerm, ...entities].join(" ").trim();
            const candidates = (
              await recallIndexedCandidates(target, query, SEMANTIC_KINDS, now, COLLISION_WINDOW, {
                recallWindow: COLLISION_WINDOW,
                signal: context.signal,
              })
            ).filter(
              ({ hit, metadata }) =>
                hit.id !== supersedes &&
                metadata.status !== "retired" &&
                noteScopeKey(metadata.scope ?? level, metadata.appliesTo) === scope &&
                ((key !== undefined && metadata.key === key) ||
                  (metadata.kind === input.kind &&
                    entities.length > 0 &&
                    JSON.stringify(subjectEntities(metadata.cues)) === JSON.stringify(entities))),
            );
            if (candidates.length > 0 && !input.coexistReason?.trim()) {
              return {
                ok: false,
                reason: "collision",
                text: "Same-subject notes already exist. Retry with supersedes for a replacement, or explain in coexistReason why the remaining notes still apply.",
                candidates: candidates.map(({ hit, metadata }) => ({
                  id: hit.id,
                  kind: metadata.kind,
                  text: redactSecrets(hit.text, context.secrets ?? []).slice(0, 400),
                })),
              };
            }
          }
        }
        const note = await options.remember(
          {
            kind: input.kind,
            content: input.text,
            scope: input.scope,
            ...(context.session === undefined ? {} : { session: context.session }),
            sourceEntryIds: [...new Set(input.sourceIds)],
            ...(input.appliesTo === undefined ? {} : { appliesTo: input.appliesTo }),
            ...(input.importance === undefined ? {} : { importance: input.importance }),
            ...(cues === undefined ? {} : { cues }),
            ...(procedure?.when === undefined ? {} : { when: procedure.when }),
            ...(procedure?.steps === undefined ? {} : { steps: procedure.steps }),
            ...(procedure?.preconditions === undefined ? {} : { preconditions: procedure.preconditions }),
            ...(trigger === undefined ? {} : { trigger }),
            ...(input.episode === undefined ? {} : { episode: input.episode }),
            ...(key === undefined ? {} : { key }),
            ...(overridden === undefined ? {} : { overrides: overridden.id }),
            ...(supersedes === undefined ? {} : { supersedes: supersedes }),
            ...(input.failures?.length ? { tags: [...new Set(input.failures)].map((value) => `${FAILURE_TAG_PREFIX}${value}`) } : {}),
            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
          },
          {
            ...(context.session === undefined ? {} : { sessionId: context.session }),
            status: "candidate",
            generatedBy: context.writer ?? "rehearsal",
            ...(context.taintedSource === undefined ? {} : { untrustedSource: context.taintedSource }),
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          },
        );
        if (overridden !== undefined) await addContradictedIn(overridden.memory, overridden.id, options.projectId!);
        return { ok: true, id: note.id };
      } catch (error) {
        if (context.signal?.aborted) throw error;
        if (!(error instanceof MemoryError)) throw error;
        const code = error.code;
        if (code === "cue_limit" || code === "episode_excerpts_too_large") return { ok: false, reason: code, text: error.message };
        if (/trust scan/.test(error.message)) return refuse("trust", error.message);
        if (code === "scope") return refuse("scope", error.message);
        const cause =
          invalidCause === "cues" && error.message.startsWith("cues.when")
            ? "cue_time"
            : invalidCause === "remember" && code === "validation" && error.message.startsWith("content ")
              ? "content"
              : invalidCause;
        return { ok: false, reason: "invalid", invalidCause: cause, text: error.message };
      }
    },
  };
}

/** Add the project id to the wider note's `contradictedIn`, deduplicated; ids only, never text. */
async function addContradictedIn(memory: Memory, id: string, projectId: string): Promise<void> {
  const [record] = await memory.get([id]);
  const metadata = record === undefined ? undefined : parseMemoryNoteMetadata(record.metadata);
  if (record === undefined || metadata === undefined) return;
  const contradictedIn = [...new Set([...(metadata.contradictedIn ?? []), projectId])];
  await memory.patchMetadata(id, (current) => ({
    ...current,
    [MEMORY_NOTE_METADATA_KEY]: encodeMemoryNoteMetadata({ ...metadata, contradictedIn }),
  }));
}

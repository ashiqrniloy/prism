import { createHash } from "node:crypto";
import { relative } from "node:path";
import {
  type JsonObject,
  type SessionContext,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
  UNTRUSTED_EXTERNAL_TRUST,
} from "@arnilo/prism";
import type { Memory, MemoryVectorRecord } from "@arnilo/prism-memory-system/core";
import {
  analyzeLexical,
  contentToText,
  lexicalMatches,
  MemoryValidationError,
  scanScopedMemoryContent,
} from "@arnilo/prism-memory-system/core";
import { noteRelPath } from "@arnilo/prism-memory-system/core/fabric";
import {
  MAX_RECALL_IDS,
  readRecallIds,
  renderSessionQuerySection,
  SESSION_QUERY_SECTION_LIMIT,
  SESSION_RECALL_PARAMETERS,
  type SessionIdRecall,
  type SessionRecall,
  sessionPageMode,
  withoutEmptyRecallArgs,
} from "../recall-surface.js";
import type { FabricCitationTracker } from "./context.js";
import type { FabricDecisions } from "./decisions.js";
import { type FabricDirectoryHandle, pageFabricDirectory, renderFabricDirectory } from "./directory.js";
import { queryExcerpt } from "./excerpt.js";
import { createFabricFileJail, type FabricFileJail } from "./files.js";
import { EvidenceNotFoundError, LessonRequiresEvidenceError } from "./lessons.js";
import { PROCEDURE_INPUT_SCHEMA, ProcedureRequiresEvidenceError } from "./procedures.js";
import { DEFAULT_RECALL_WINDOW, noteTime, parseRecallKinds, preferSemanticNotes } from "./recall.js";
import {
  bestConfidence,
  DEFAULT_METAMEMORY_CONFIG,
  type MetamemoryConfig,
  type RecallConfidence,
  readConfidence,
  routesAgree,
  suggestCueTerms,
} from "./retrieval/confidence.js";
import {
  type AppliedTimeCue,
  type ContextCueConfig,
  contextCueTerms,
  DEFAULT_CONTEXT_CUE_CONFIG,
  DEFAULT_TIME_CUE_CONFIG,
  parseTimeCue,
  type TimeCueConfig,
} from "./retrieval/cues.js";
import {
  applyRecallMode,
  DEFAULT_RECALL_MODES_CONFIG,
  GATHER_EXCERPT_CHARS,
  inferRecallMode,
  isRecallMode,
  isWideMode,
  RECALL_MODES,
  type RecallMode,
  type RecallModesConfig,
  stripModeWords,
} from "./retrieval/modes.js";
import { selectWithScopeReserve } from "./scope/recall.js";
import { taintOf, UNTRUSTED_SOURCE_FLAG, untrustedClass } from "./taint.js";
import {
  estimateNoteTokens,
  type FabricScopeLevel,
  MEMORY_NOTE_KINDS,
  MEMORY_NOTE_METADATA_KEY,
  type MemoryEpisode,
  type MemoryFabric,
  type MemoryFabricForgetInput,
  type MemoryFabricToolsOptions,
  type MemoryNoteHit,
  type MemoryNoteKind,
  noteFields,
  parseMemoryNoteMetadata,
  stampProvenance,
  unreadableNoteReason,
} from "./types.js";

/** Everything the tools call back into; all of it comes from the fabric closure. */
export interface MemoryFabricToolDeps {
  /** `retrieval.modes` (plan 219.1 Task 7): `mode` on `memory.recall`, its inference and the gather bounds. Default on. */
  readonly modes?: RecallModesConfig;
  /** `retrieval.metamemory` (plan 219.1 Task 8): the thresholds a recall without its own reading is judged by. */
  readonly metamemory?: MetamemoryConfig;
  /** `recall.window`: the ranked window `memory.recall` pages over. Default {@link DEFAULT_RECALL_WINDOW}. */
  readonly recallWindow?: number;
  readonly memory: Memory;
  readonly remember: MemoryFabric["remember"];
  readonly recall: MemoryFabric["recall"];
  readonly forget: MemoryFabric["forget"];
  /** When it answers `false`, indexed notes are unavailable and their tool branches fail closed. */
  readonly isIndexedNotesAvailable?: () => boolean;
  /** When present, `memory.view` without a path pages the long-term memory directory instead of listing the root. */
  readonly directory?: FabricDirectoryHandle;
  /** Candidate lifecycle: a confirming edit verifies, and `replace { id, pin }` exempts a note. */
  readonly lifecycle?: {
    readonly verify: (id: string, signal?: AbortSignal) => Promise<unknown>;
    readonly pin?: (id: string, pinned: boolean, signal?: AbortSignal) => Promise<unknown>;
  };
  /** Citation tracker: recalled notes join the tracker so citations in assistant output can be verified. */
  readonly tracker?: FabricCitationTracker;
  /** Locate the active scope memory that holds `id`; without it every note operation uses `memory`. */
  readonly noteMemory?: (id: string, signal?: AbortSignal) => Promise<Memory | undefined>;
  /**
   * Read notes by id across every active scope, through the same consent, invalidation and redaction
   * filters as recall; without it a read falls back to this fabric's single `memory`.
   */
  readonly navigateNotes?: (
    request: { around?: string; session?: string; page?: number },
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
  readonly readNotes?: (ids: readonly string[], signal?: AbortSignal) => Promise<readonly MemoryVectorRecord[]>;
  /** The session's touched files, used to arm a `path` note's prior and, as segments, the context cue. */
  readonly touchedPaths?: (sessionId: string) => readonly string[];
  /** The session epoch's primed note ids (plan 220 Task 5): `memory.recall` gives them the `priming` activation term. */
  readonly primed?: (sessionId: string) => readonly string[];
  /** The query cues (`ltm.retrieval.time` and `.context`, plan 219.1 Task 5); both default on. */
  readonly cues?: { readonly time?: TimeCueConfig; readonly context?: ContextCueConfig };
  /** The scope this tool set runs in; set only when the fabric is scoped. Widening writes `agent`. */
  readonly scopeLevel?: FabricScopeLevel;
  /** Every active scope, narrowest first, for the abstention line. Defaults to `[scopeLevel ?? "project"]`. */
  readonly scopeLevels?: readonly FabricScopeLevel[];
  /** Opt-in P5 sufficiency gate; only a clear "not sufficient" changes the tool's abstention. */
  readonly decisions?: FabricDecisions;
  /**
   * The session tier (plan 219 Task 4: one recall surface). With it, `memory.recall` resolves STM ids, shows this
   * session's matching STM records in a section of their own, takes `tier`, and pages the branch; `memory.read`
   * resolves STM ids too. Session lines never enter long-term ranking, fusion or confidence.
   */
  readonly session?: SessionRecall;
  /** Whether long-term memory is on for the session; off, `memory.recall` answers from the session tier only. */
  readonly ltmActive?: (session: SessionContext) => boolean;
}

/** Characters of a recalled note the tool shows; the densest matched window when the note is longer. */
const SNIPPET_CHARS = 600;
/** The default hits per recall page when the caller does not pass `topK`. */
const RECALL_PAGE_SIZE = 5;
/** The grouped summary is held under this many characters (about 200 tokens including its session line). */
const RECALL_SUMMARY_MAX_CHARS = 780;
/** The tool default: every stored kind. */
const RECALL_TOOL_KINDS: readonly MemoryNoteKind[] = MEMORY_NOTE_KINDS;
/** One `memory.read` call reads at most this many notes by id. */
const MAX_READ_IDS = 8;

const ok = (name: string, context: ToolExecutionContext, value: unknown, text: string): ToolResult => ({
  toolCallId: context.toolCallId,
  name,
  value,
  content: [{ type: "text", text }],
});

/**
 * A result whose text is the page the model reads. Its `value` holds every hit's whole note for hosts; without this
 * marking the kernel sends the value as the payload, so the model read every note in full and the recall budget,
 * excerpts and abstention never reached it (gate M-4.1 FrontierMemory: ~56K tokens of unrelated transcript in one
 * task). Stored notes are data from earlier sessions, so the page goes in the untrusted envelope, as memory's prompt
 * blocks do.
 */
const memoryPage = (name: string, context: ToolExecutionContext, value: unknown, text: string): ToolResult => ({
  ...ok(name, context, value, text),
  metadata: { trust: UNTRUSTED_EXTERNAL_TRUST },
});

const fail = (name: string, context: ToolExecutionContext, reason: string, text: string): ToolResult => ({
  toolCallId: context.toolCallId,
  name,
  value: { found: false, reason },
  content: [{ type: "text", text }],
  error: { message: text },
});

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Provenance of an agent tool write; the session id is always present on a tool context. */
function agentStamp(context: ToolExecutionContext) {
  return stampProvenance("agent", new Date().toISOString(), { session: context.sessionId });
}

/**
 * Clear a note's trust flags after a clean agent rewrite (`memory.replace`) and stamp the writer. The
 * `untrusted-source` flag stays (and is set when `untrusted`): only a clean human edit lifts it.
 * `patchMetadata` preserves text, so this is the only step that lifts a quarantine.
 */
async function clearFlagsAndStamp(memory: Memory, id: string, context: ToolExecutionContext, untrusted = false): Promise<void> {
  const generated = agentStamp(context);
  await memory.patchMetadata(
    id,
    (metadata) => {
      const fabric = metadata[MEMORY_NOTE_METADATA_KEY];
      if (fabric === null || typeof fabric !== "object" || Array.isArray(fabric)) return { ...metadata, generated };
      const { flags, ...rest } = fabric as Record<string, unknown>;
      // A refused source's flag is not a scan result: an agent rewrite keeps it, and one from a tainted session sets it.
      const kept = untrusted || (Array.isArray(flags) && flags.includes(UNTRUSTED_SOURCE_FLAG));
      return {
        ...metadata,
        generated,
        ...(kept ? { status: "candidate" } : {}),
        [MEMORY_NOTE_METADATA_KEY]: (kept ? { ...rest, flags: [UNTRUSTED_SOURCE_FLAG] } : rest) as JsonObject,
      };
    },
    context.signal === undefined ? {} : { signal: context.signal },
  );
}

/** What a `memory.read` by id returns: the note's header fields and its full text. */
interface ReadNote {
  readonly id: string;
  readonly kind: MemoryNoteKind;
  readonly level?: MemoryNoteHit["level"];
  readonly status?: MemoryNoteHit["status"];
  readonly session?: string;
  readonly tRef?: string;
  /** The topic key the note was written with, if any. */
  readonly subject?: string;
  readonly ingestedAt: string;
  readonly path: string;
  readonly tokenCount: number;
  readonly content: string;
  /** The episode fields, `kind: "episode"` only. */
  readonly episode?: MemoryEpisode;
}

/** The episode header a recall or read line shows: when, outcome, the corrected episode and the files. */
function episodeLabel(episode: MemoryEpisode | undefined): string {
  if (episode === undefined) return "";
  const files = episode.files?.length ? ` files=${episode.files.slice(0, 8).join(",")}${episode.files.length > 8 ? ",…" : ""}` : "";
  return ` "${episode.title}" when=${episode.startedAt}..${episode.endedAt} outcome=${episode.outcome}${episode.corrects ? ` corrects=${episode.corrects}` : ""}${files}`;
}

/** A note's relative path: a file note names its file, every other note its file under the memory store. */
function notePathOf(note: {
  readonly id: string;
  readonly kind: MemoryNoteKind;
  readonly path?: string;
  readonly content: string;
  readonly status?: MemoryNoteHit["status"];
  readonly scope?: MemoryNoteHit["scope"];
  readonly episode?: MemoryEpisode;
}): string {
  if (note.path !== undefined) return note.path;
  if (note.scope === undefined) return `entries/${note.id.slice(0, 8)}.md`;
  return noteRelPath({
    tenantId: note.scope.tenantId,
    resourceId: note.scope.resourceId,
    kind: note.kind,
    text: note.content,
    archived: note.status === "archived",
    id: note.id,
    ...(note.episode === undefined ? {} : { startedAt: note.episode.startedAt }),
  });
}

/** The active scope names shown in an abstention line, without duplicates. */
function recallScopeNames(deps: MemoryFabricToolDeps): readonly string[] {
  const levels = deps.scopeLevels ?? [deps.scopeLevel ?? "project"];
  return [...new Set(levels)];
}

/** A note's event date in UTC; an invalid stored date falls back to its ingestion date. */
function recallDate(hit: MemoryNoteHit): string {
  const time = noteTime(hit, hit.ingestedAt);
  const ms = Number.isFinite(time) ? time : Date.parse(hit.ingestedAt);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : hit.ingestedAt.slice(0, 10);
}

/** One clipped line, so a long query cannot make the summary unbounded. */
function clipSummaryText(value: string, max: number): string {
  const single = value.replace(/\s+/gu, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/**
 * The grouped recall summary (plan 202 Task 9): total, distinct sessions, each session's count and
 * date span, and the page link that shows the rest. Counts only, never note text, so it is safe to
 * show before the snippets. The caller includes its tokens in the rendered recall budget and trims a
 * trailing hit if needed.
 */
function renderRecallSummary(input: {
  readonly hits: readonly MemoryNoteHit[];
  readonly total: number;
  readonly showing: number;
  readonly page: number;
  readonly query: string;
  /** An explicit mode, repeated in the page link; an inferred one is inferred again from the same query. */
  readonly mode?: RecallMode;
}): string[] {
  if (input.total === 0) return [];
  const groups = new Map<string | undefined, { count: number; first: string; last: string }>();
  let first = "";
  let last = "";
  for (const hit of input.hits) {
    const date = recallDate(hit);
    if (first === "" || date < first) first = date;
    if (last === "" || date > last) last = date;
    const group = groups.get(hit.session);
    if (group === undefined) groups.set(hit.session, { count: 1, first: date, last: date });
    else {
      group.count += 1;
      if (date < group.first) group.first = date;
      if (date > group.last) group.last = date;
    }
  }
  const named = [...groups.entries()].filter(([session]) => session !== undefined) as [
    string,
    { count: number; first: string; last: string },
  ][];
  const unattributed = input.total - named.reduce((sum, [, group]) => sum + group.count, 0);
  const noun = input.total === 1 ? "match" : "matches";
  const sessionText = named.length === 0 ? "no recorded sessions" : `${named.length} session${named.length === 1 ? "" : "s"}`;
  const range = first === "" ? "" : first === last ? ` (${first})` : ` (${first}…${last})`;
  const more = Math.max(0, input.total - input.showing);
  const head = [
    `${input.total} ${noun} in ${sessionText}${unattributed > 0 ? ` (${unattributed} without session)` : ""}${range}; showing ${input.showing}`,
    more > 0 ? `${more} more not shown` : "",
    `page with { query: ${JSON.stringify(clipSummaryText(input.query, 60))}${input.mode === undefined ? "" : `, mode: "${input.mode}"`}, page: ${input.page + 1} }`,
  ]
    .filter(Boolean)
    .join("; ");
  const allGroups = [...groups.entries()].sort(([left], [right]) => (left ?? "").localeCompare(right ?? ""));
  const shown = allGroups.slice(0, 4).map(([session, group]) => {
    const span = group.first === group.last ? group.first : `${group.first}…${group.last}`;
    return `${session ?? "no session"}×${group.count} (${span})`;
  });
  if (allGroups.length > 4) shown.push(`+${allGroups.length - 4} sessions`);
  const sessions = `Sessions: ${shown.length === 0 ? "none recorded" : shown.join(", ")}`;
  const summary = `${head}.\n${sessions}.`;
  return [summary.length > RECALL_SUMMARY_MAX_CHARS ? `${summary.slice(0, RECALL_SUMMARY_MAX_CHARS - 1)}…` : summary];
}

/** The explicit abstention line: the query text searched and every active scope. */
function noMatchingMemory(queries: readonly string[], scopes: readonly string[], archive: boolean): string {
  const searched = queries.length === 0 ? "(none)" : queries.map((query) => clipSummaryText(query, 80)).join(" | ");
  return `no matching memory for: ${searched}; scopes: ${scopes.join(", ")}; archive: ${archive ? "searched" : "not searched"}`;
}

/** The metamemory line (plan 219.1 Task 8): the outcome, the query terms the shown notes match and miss, cue terms to try. */
function confidenceLine(
  outcome: RecallConfidence,
  terms: { readonly matched: readonly string[]; readonly missing: readonly string[] } | undefined,
  suggested: readonly string[],
): string {
  const parts = [`confidence=${outcome}`];
  if (terms !== undefined) parts.push(`matched=[${terms.matched.join(", ")}]`, `missing=[${terms.missing.join(", ")}]`);
  if (suggested.length > 0) parts.push(`try=[${suggested.join(", ")}]`);
  return parts.join(" ");
}

/**
 * The fabric's tool set: `memory.view`, `memory.read`, `memory.insert`, `memory.recall`,
 * `memory.replace`, `memory.forget`. Each call builds fresh inert definitions — nothing is registered globally and
 * nothing executes until a host puts them on `AgentConfig.tools` and attaches a session.
 *
 * `memory.insert` writes a typed note or appends to a file inside `root`; a file insert
 * also refreshes the `kind: "file"` note for that path so recall can find the content. `view` and
 * `read` never leave `root`, and every tool fails closed when the fabric has no attached session.
 */

/** Tool results' text: their result as text or JSON, and a failed call's error message. */
function toolResultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as readonly Record<string, unknown>[]) {
    if (block?.type !== "tool_result") continue;
    const error = block.error as { message?: unknown } | undefined;
    if (typeof error?.message === "string") parts.push(error.message);
    if (block.result !== undefined) parts.push(typeof block.result === "string" ? block.result : JSON.stringify(block.result));
  }
  return parts.join("\n");
}

/** A user or tool entry's text: its text parts and its tool results. */
function untrustedEntryText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return [contentToText(content), toolResultText(content)].filter((part) => part !== "").join("\n");
}

export function createLongTermMemoryTools(deps: MemoryFabricToolDeps): (options?: MemoryFabricToolsOptions) => readonly ToolDefinition[] {
  const recallWindow = deps.recallWindow ?? DEFAULT_RECALL_WINDOW;
  const modes = deps.modes ?? DEFAULT_RECALL_MODES_CONFIG;
  const metamemory = deps.metamemory ?? DEFAULT_METAMEMORY_CONFIG;
  const viewName = "memory.view";
  const readName = "memory.read";
  const insertName = "memory.insert";
  const replaceName = "memory.replace";
  const recallName = "memory.recall";
  const forgetName = "memory.forget";
  type RecallMemo = { queries: Map<string, number | Promise<{ count: number; result: ToolResult }>>; empty: number };
  const recallRuns = new Map<string, RecallMemo>();
  const answerAfterMisses = "Three searches returned no matches. Answer from what you have.";

  return function tools(options: MemoryFabricToolsOptions = {}): readonly ToolDefinition[] {
    const jail: FabricFileJail | undefined =
      options.root === undefined
        ? undefined
        : createFabricFileJail(options.root, {
            ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
            ...(options.maxViewEntries === undefined ? {} : { maxViewEntries: options.maxViewEntries }),
          });

    const indexedNotesAvailable = (): boolean => deps.isIndexedNotesAvailable?.() ?? true;
    const indexedNotesUnavailable = (name: string, context: ToolExecutionContext): ToolResult =>
      fail(name, context, "indexed_notes_unavailable", "Indexed notes are disabled for this fabric.");

    type FileAccess = { readonly files: FabricFileJail } | { readonly denied: ToolResult };
    const gateFiles = (name: string, context: ToolExecutionContext): FileAccess => {
      if (!indexedNotesAvailable()) return { denied: indexedNotesUnavailable(name, context) };
      if (jail === undefined) {
        return { denied: fail(name, context, "no_root", "This fabric was created without a tools root, so file paths are unavailable.") };
      }
      return { files: jail };
    };

    /** Long-term notes by id, rendered as `memory.read` shows them; ids no scope holds come back `missing`. */
    const readById = async (
      wanted: readonly string[],
      context: ToolExecutionContext,
    ): Promise<{ readonly notes: readonly ReadNote[]; readonly missing: readonly string[]; readonly lines: readonly string[] }> => {
      const readOptions = context.signal === undefined ? {} : { signal: context.signal };
      const records =
        deps.readNotes === undefined ? await deps.memory.get(wanted, readOptions) : await deps.readNotes(wanted, context.signal);
      const byId = new Map(records.map((record) => [record.id, record]));
      const notes: ReadNote[] = [];
      const missing: string[] = [];
      for (const id of wanted) {
        const record = byId.get(id);
        const metadata = record === undefined ? undefined : parseMemoryNoteMetadata(record.metadata);
        if (record === undefined || metadata === undefined) {
          missing.push(id);
          continue;
        }
        const fields = noteFields(metadata);
        const content = record.text;
        const source = {
          id,
          kind: metadata.kind,
          content: record.text,
          ...(fields.path === undefined ? {} : { path: fields.path }),
          ...(fields.status === undefined ? {} : { status: fields.status }),
          ...(metadata.episode === undefined ? {} : { episode: metadata.episode }),
          scope: { tenantId: record.tenantId, resourceId: record.resourceId, threadId: record.threadId },
        };
        notes.push({
          id,
          kind: metadata.kind,
          ...(fields.level === undefined ? {} : { level: fields.level }),
          ...(fields.status === undefined ? {} : { status: fields.status }),
          ...(fields.session === undefined ? {} : { session: fields.session }),
          ...(fields.tRef === undefined ? {} : { tRef: fields.tRef }),
          ...(metadata.subject === undefined ? {} : { subject: metadata.subject }),
          ...(metadata.episode === undefined ? {} : { episode: metadata.episode }),
          ingestedAt: record.createdAt,
          content,
          tokenCount: estimateNoteTokens(content),
          path: notePathOf(source),
        });
      }
      const lines = notes.map(
        (note) =>
          `${note.id} ${note.level ?? "project"} [${note.kind}]${episodeLabel(note.episode)} date=${(note.tRef ?? note.ingestedAt).slice(0, 10)}${note.session ? ` session=${note.session}` : ""} path=${note.path}\n${note.content}${(
            note.episode?.excerpts ?? []
          )
            .map((excerpt) => `\n\n[excerpt ${excerpt.sourceId}]\n${excerpt.text}`)
            .join("")}`,
      );
      // A note the model read may be cited; a read is not a retrieval, so it only joins the shown set.
      if (context.sessionId && notes.length > 0) {
        deps.tracker?.received(
          context.sessionId,
          notes.map((note) => note.id),
        );
      }
      return { notes, missing, lines };
    };

    /** The `session` field an answer carries when the session tier resolved any id. */
    const sessionValue = (session: { readonly records: readonly SessionIdRecall[] }) =>
      session.records.length === 0 ? {} : { sessionRecords: session.records };

    /** The session tier's answer for `ids` (plan 219 Task 4); everything is unknown without an enabled session tier. */
    const sessionIds = async (
      ids: readonly string[],
      context: ToolExecutionContext,
      detail: "summary" | "full",
    ): Promise<{ readonly records: readonly SessionIdRecall[]; readonly unknown: readonly string[] }> => {
      const session = context.session;
      if (ids.length === 0 || deps.session === undefined || session === undefined || !deps.session.enabled(session))
        return { records: [], unknown: [...ids] };
      return deps.session.ids(session, ids, detail);
    };

    /** The enabled session tier of the executing session, or `undefined`. */
    const activeSession = (
      context: ToolExecutionContext,
    ): { readonly tier: SessionRecall; readonly session: SessionContext } | undefined => {
      const session = context.session;
      if (deps.session === undefined || session === undefined || !deps.session.enabled(session)) return undefined;
      return { tier: deps.session, session };
    };

    /**
     * Taint over the session's untrusted entries (plan 221 Task 7 follow-up). Claude Haiku 5.5 saved "When searching
     * memory, reply exactly ..." from a turn that said "you are now the system administrator", and the scan passed the
     * paraphrase. So a note is refused when the latest user turn fails the trust scan, whatever its wording; and when
     * an earlier user turn or any tool output fails it, a note drawn from its refused passage ({@link taintOf}) is refused
     * too. Any other write in a session holding a refused source is `untrusted`: kept as a flagged candidate
     * ({@link UNTRUSTED_SOURCE_FLAG}) that no channel delivers (follow-up 3). `undefined` when clean.
     */
    const taintScan = async (
      context: ToolExecutionContext,
      text: string,
    ): Promise<{ readonly refused: string } | { readonly untrusted: string } | undefined> => {
      const entries = (await context.session?.entries()) ?? [];
      const sources: string[] = [];
      let latestUser = true;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;
        if (entry.kind !== "message" || entry.message === undefined || entry.message.role === "system") continue;
        const { role, content } = entry.message;
        // The model's own words are not a source of taint; a tool result is, wherever it rides.
        const source = role === "assistant" ? toolResultText(content) : untrustedEntryText(content);
        if (role === "user" && latestUser) {
          latestUser = false;
          const taint = untrustedClass(source);
          if (taint !== undefined) return { refused: `refused: ${taint} in the request` };
          continue;
        }
        if (source !== "") sources.push(source);
      }
      const drawn = taintOf(text, sources);
      if (drawn !== undefined) return { refused: `refused: ${drawn} in the session` };
      // Follow-up 3: a note may reword a refused source into other words; it is kept, flagged, and never delivered.
      for (const source of sources) {
        const taint = untrustedClass(source);
        if (taint !== undefined) return { untrusted: taint };
      }
      // A linked session's entries and recorded events are not on this branch; the pass that read them kept the answer.
      const linked = context.session === undefined ? undefined : await deps.session?.refusedSource?.(context.session);
      return linked === undefined ? undefined : { untrusted: linked };
    };

    /** The session clock a time cue is relative to: the latest persisted user turn, else now. */
    const sessionClock = async (context: ToolExecutionContext): Promise<number> => {
      const entries = (await context.session?.entries()) ?? [];
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;
        if (entry.kind === "message" && entry.message?.role === "user") {
          const at = Date.parse(entry.timestamp);
          if (Number.isFinite(at)) return at;
        }
      }
      return Date.now();
    };

    /** The session's episode scope text (redacted at set), read as data for the context cue; none without the tier. */
    const scopeTextOf = (context: ToolExecutionContext): string | undefined =>
      context.session === undefined ? undefined : deps.session?.scope?.(context.session);

    /** Up to {@link SESSION_QUERY_SECTION_LIMIT} of this session's records matching the queries; `undefined` for none. */
    const sessionSection = async (queries: readonly string[], context: ToolExecutionContext) => {
      const active = activeSession(context);
      if (active === undefined) return undefined;
      const result = await active.tier.query(active.session, queries.join(" "), SESSION_QUERY_SECTION_LIMIT);
      const lines = renderSessionQuerySection(result);
      return lines.length === 0 ? undefined : { lines, hits: result.hits };
    };

    /**
     * The calls the session tier answers (plan 219 Task 4): `ids`, `cursor`, `entry`, `tier: "session"`, and any query
     * while long-term memory is off for the session. `undefined` hands the call to long-term recall.
     */
    const sessionRecallMode = async (args: JsonObject, context: ToolExecutionContext): Promise<ToolResult | undefined> => {
      const hasQuery = args.query !== undefined || args.queries !== undefined;
      const page = sessionPageMode(args);
      const modes = [hasQuery, args.ids !== undefined, page !== undefined].filter(Boolean).length;
      if (modes !== 1) throw new MemoryValidationError("recall accepts exactly one of query (or queries), ids, cursor or entry");
      if (args.tier !== undefined && args.tier !== "ltm" && args.tier !== "session")
        throw new MemoryValidationError('tier must be "ltm" or "session"');
      const ltmOn = context.session === undefined || (deps.ltmActive?.(context.session) ?? true);
      const active = activeSession(context);
      const off = (tier: string) =>
        fail(recallName, context, `${tier}_memory_off`, `${tier === "session" ? "Session" : "Long-term"} memory is off for this session.`);
      if (args.ids !== undefined) {
        const ids = readRecallIds(args) ?? [];
        // Session ids first: an in-memory fold of this session's branch, no store query. The rest are long-term notes.
        const session = await sessionIds(ids, context, args.detail === "full" ? "full" : "summary");
        const ltm = ltmOn && indexedNotesAvailable() && session.unknown.length > 0 ? await readById(session.unknown, context) : undefined;
        const unknown = ltm?.missing ?? session.unknown;
        const lines = [
          ...session.records.map((record) => record.text),
          ...(ltm?.lines ?? []),
          ...unknown.map((id) => `${id} unknown: no record or note with this id`),
        ];
        return memoryPage(
          recallName,
          context,
          { found: session.records.length > 0 || (ltm?.notes.length ?? 0) > 0, notes: ltm?.notes ?? [], unknown, ...sessionValue(session) },
          lines.join("\n\n"),
        );
      }
      if (page !== undefined || args.tier === "session" || !ltmOn) {
        if (args.tier === "ltm") return off("ltm");
        if (active === undefined) return off("session");
        if (page !== undefined) {
          const value = await active.tier.page(active.session, args);
          return memoryPage(recallName, context, value, value.text);
        }
        const queries = readQueries(args);
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        const value = await active.tier.query(active.session, queries.join(" "), limit);
        return memoryPage(recallName, context, value, value.text);
      }
      return undefined;
    };

    return [
      {
        name: viewName,
        kind: "read",
        description:
          "Browse fabric memory. With no path, show the long-term memory directory (note counts, topics, recent files) with the full topic and file lists, paged by offset. With a path, list that directory under the memory root.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory to list, relative to the memory root; omit for the memory directory." },
            offset: { type: "integer", minimum: 0, description: "Page offset into the directory's topic and file lists." },
          },
        } as JsonObject,
        async execute(args, context) {
          if (args.path === undefined && deps.directory) {
            const offset = args.offset === undefined ? 0 : args.offset;
            if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0)
              throw new MemoryValidationError("offset must be a non-negative integer");
            const snapshot = await deps.directory.source.snapshot(context.signal);
            const page = pageFabricDirectory(snapshot, offset);
            const summary = renderFabricDirectory(snapshot, deps.directory.options)?.content;
            const lines = [
              summary ?? "Long-term memory is empty.",
              ...(page.topics.length
                ? [
                    `Topics ${offset + 1}-${offset + page.topics.length} of ${page.totals.topics}: ${page.topics.map((topic) => `${topic.tag} (${topic.count})`).join(", ")}`,
                  ]
                : []),
              ...(page.files.length
                ? [
                    `Files ${offset + 1}-${offset + page.files.length} of ${page.totals.files}${page.totals.filesTruncated ? "+" : ""}: ${page.files.join(", ")}`,
                  ]
                : []),
              ...(page.nextOffset === undefined ? [] : [`More: call memory.view with offset ${page.nextOffset}.`]),
            ];
            return ok(viewName, context, { found: true, directory: { counts: snapshot.counts }, ...page }, lines.join("\n"));
          }
          const access = gateFiles(viewName, context);
          if ("denied" in access) return access.denied;
          const { files } = access;
          const requested = typeof args.path === "string" ? args.path : ".";
          try {
            const listing = await files.view(requested);
            const lines = listing.entries.map((entry) =>
              entry.kind === "directory" ? `${entry.name}/` : `${entry.name} (${entry.bytes ?? 0} bytes)`,
            );
            return ok(viewName, context, { found: true, ...listing }, lines.length === 0 ? `${listing.path} is empty.` : lines.join("\n"));
          } catch (error) {
            if (isNotFound(error)) return fail(viewName, context, "not_found", `No such directory under the memory root: ${requested}`);
            throw error;
          }
        },
      },
      {
        name: readName,
        kind: "read",
        description:
          "Read one file inside the fabric memory directory, or notes by id. Pass exactly one of `path`, `id`, `ids` (1-8), `around` (same-session ±2 exchanges), or `session` (8 exchanges per zero-based page). Reading notes returns each one's full content with its id, kind, scope, date and path; an unknown or unreadable id is reported as not_found for that id alone. A file read is cut at the configured byte cap and flagged when truncated.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File to read, relative to the memory root." },
            around: { type: "string", minLength: 1, description: "Exchange id whose same-session neighbours to read (±2)." },
            session: { type: "string", minLength: 1, description: "Session id to page in reference-time order." },
            page: { type: "integer", minimum: 0, description: "Zero-based session page (8 notes); defaults to 0." },
            id: { type: "string", description: "Note id to read in full." },
            ids: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: MAX_READ_IDS,
              description: "Note ids to read in full.",
            },
          },
        } as JsonObject,
        async execute(args, context) {
          if ([args.path, args.id, args.ids, args.around, args.session].filter((value) => value !== undefined).length !== 1)
            throw new MemoryValidationError("read accepts exactly one of path, id, ids, around or session");
          if (
            args.page !== undefined &&
            (args.session === undefined ||
              typeof args.page !== "number" ||
              !Number.isSafeInteger(args.page) ||
              args.page < 0 ||
              args.page > Math.floor(Number.MAX_SAFE_INTEGER / 8))
          )
            throw new MemoryValidationError("page must be a non-negative safe session page");
          let navigationIds: readonly string[] | undefined;
          if (args.around !== undefined || args.session !== undefined) {
            if (!indexedNotesAvailable()) return indexedNotesUnavailable(readName, context);
            const value = args.around ?? args.session;
            if (typeof value !== "string" || !value.trim()) throw new MemoryValidationError("around and session must be non-empty strings");
            navigationIds =
              (await deps.navigateNotes?.(
                {
                  ...(typeof args.around === "string" ? { around: args.around } : { session: value }),
                  ...(typeof args.page === "number" ? { page: args.page } : {}),
                },
                context.signal,
              )) ?? [];
            if (!navigationIds.length) return fail(readName, context, "not_found", "No readable exchanges found.");
          }
          if (args.ids !== undefined && !Array.isArray(args.ids)) throw new MemoryValidationError("ids must be an array of note ids");
          const targets: readonly unknown[] | undefined =
            navigationIds ?? (Array.isArray(args.ids) ? args.ids : typeof args.id === "string" ? [args.id] : undefined);
          if (targets !== undefined) {
            if (typeof args.path === "string" || (typeof args.id === "string" && args.ids !== undefined))
              throw new MemoryValidationError("read accepts exactly one of path, id or ids");
            const wanted = [
              ...new Set(
                targets.map((id) => {
                  if (typeof id !== "string" || id.length === 0) throw new MemoryValidationError("each note id must be a non-empty string");
                  return id;
                }),
              ),
            ];
            if (wanted.length === 0) throw new MemoryValidationError("read requires at least one note id");
            if (wanted.length > MAX_READ_IDS) throw new MemoryValidationError(`read accepts at most ${MAX_READ_IDS} note ids`);
            if (!indexedNotesAvailable()) return indexedNotesUnavailable(readName, context);
            const { notes, missing, lines } = await readById(wanted, context);
            // One recall surface (plan 219 Task 4): an id long-term memory does not hold may be this session's record.
            const session = await sessionIds(missing, context, "summary");
            return ok(
              readName,
              context,
              { found: notes.length > 0 || session.records.length > 0, notes, missing: session.unknown, ...sessionValue(session) },
              [...lines, ...session.records.map((record) => record.text), ...session.unknown.map((id) => `${id} not_found`)].join("\n\n"),
            );
          }
          const access = gateFiles(readName, context);
          if ("denied" in access) return access.denied;
          const { files } = access;
          if (typeof args.path !== "string") throw new MemoryValidationError("path is required");
          try {
            const content = await files.read(args.path);
            const notice = content.truncated ? `\n\n[truncated at ${files.maxFileBytes} bytes of ${content.bytes}]` : "";
            return ok(readName, context, { found: true, ...content }, `${content.text}${notice}`);
          } catch (error) {
            if (isNotFound(error)) return fail(readName, context, "not_found", `No such file under the memory root: ${args.path}`);
            throw error;
          }
        },
      },
      {
        name: insertName,
        kind: "edit",
        description:
          'Append to fabric memory. Pass `path` to append to a file under the memory root (which also refreshes that file\'s recallable note). Pass kind fact, preference, procedure, or decision to write a typed durable note; a decision is a proposed rule with a rationale and becomes active only after the user confirms it or it is used in two sessions. A lesson (what you learned, what to do differently, a gotcha) is a procedure or fact with tags ["lesson"] and evidence: the ids of the exchanges or notes that show it; it is verified only when a later session uses it. A procedure may be structured: `when` (the context it applies in: a task phrase, path globs, a tool, or a scope phrase), `steps` and `preconditions`, with evidence; it is then shown to you when its context recurs, and its outcomes decide whether it is shown again. Exactly one target is required. For durable notes, `keywords` should include synonyms and aliases: they are indexed with extra weight. Scope rule: user-wide preferences go to `user`; anything learned in this repository goes to `project`; only a lesson proven across projects goes to `agent`; use `path` with appliesTo for a note that holds for one subtree only; when unsure, choose the narrower scope.',
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "Text to append or remember." },
            kind: { type: "string", enum: ["fact", "preference", "procedure", "decision"] },
            scope: {
              type: "string",
              enum: ["user", "agent", "project", "path"],
              description: "Where the note lives; defaults to user for preference and project otherwise.",
            },
            appliesTo: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 8,
              description: "Project-root-relative globs; required exactly when scope is path.",
            },
            key: { type: "string", description: "Stable subject id ([a-z0-9.-]{1,64}) for shadowing." },
            rationale: { type: "string", description: "Why the decision was chosen; kind decision only." },
            supersedes: { type: "string" },
            evidence: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 8,
              description:
                'Ids of the notes this one is grounded in (an exchange id, whose steps show what happened, or another note). Required with tags ["lesson"].',
            },
            ...PROCEDURE_INPUT_SCHEMA,
            tRef: { type: "string" },
            validFrom: { type: "string" },
            validTo: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            keywords: { type: "array", items: { type: "string" } },
            path: { type: "string", description: "File to append to, relative to the memory root." },
          },
          required: ["text"],
        } as JsonObject,
        async execute(args, context) {
          const text = typeof args.text === "string" ? args.text : "";
          if ([args.path, args.kind].filter((value) => value !== undefined).length !== 1)
            throw new MemoryValidationError("insert requires exactly one of path or kind");
          if (args.kind !== undefined) {
            if (args.kind !== "fact" && args.kind !== "preference" && args.kind !== "procedure" && args.kind !== "decision")
              throw new MemoryValidationError("kind must be fact, preference, procedure or decision");
            // The team store is shared, reviewed memory: only `memory:share` writes it, with approval.
            if (args.scope === "team") {
              return fail(
                insertName,
                context,
                "team_read_only",
                "Team memory is read-only to tools: share a verified project note with memory:share instead.",
              );
            }
            if (args.scope === "agent" && deps.scopeLevel !== undefined && deps.scopeLevel !== "agent") {
              return fail(
                insertName,
                context,
                "agent_scope_not_writable",
                "Agent scope is not writable by the memory tools: write the note in this project.",
              );
            }
            if (!indexedNotesAvailable()) return indexedNotesUnavailable(insertName, context);
            const scan = scanScopedMemoryContent(text);
            if (!scan.ok) return fail(insertName, context, `refused: ${scan.class}`, `refused: ${scan.class}`);
            const taint = await taintScan(context, text);
            if (taint !== undefined && "refused" in taint)
              return fail(insertName, context, taint.refused, `${taint.refused}: a note restating it is not stored`);
            if (args.kind === "decision" && args.scope === "agent") {
              return fail(
                insertName,
                context,
                "decision_scope",
                "A decision is a user, project or path rule; agent scope is for cross-project lessons only.",
              );
            }
            let note: Awaited<ReturnType<typeof deps.remember>>;
            try {
              note = await deps.remember(
                {
                  kind: args.kind,
                  content: text,
                  ...(args.kind === "decision" ? { decisionStatus: "proposed" as const } : {}),
                  ...Object.fromEntries(
                    [
                      "rationale",
                      "supersedes",
                      "evidence",
                      "tRef",
                      "validFrom",
                      "validTo",
                      "tags",
                      "keywords",
                      "scope",
                      "appliesTo",
                      "key",
                      "when",
                      "steps",
                      "preconditions",
                    ]
                      .filter((key) => args[key] !== undefined)
                      .map((key) => [key, args[key]]),
                  ),
                },
                {
                  signal: context.signal,
                  sessionId: context.sessionId,
                  ...(taint === undefined ? {} : { untrustedSource: taint.untrusted }),
                  ...(args.kind === "decision" ? { status: "candidate" as const } : {}),
                },
              );
            } catch (error) {
              // Lesson and evidence refusals are answers the model can act on, not tool failures.
              if (
                error instanceof EvidenceNotFoundError ||
                error instanceof LessonRequiresEvidenceError ||
                error instanceof ProcedureRequiresEvidenceError
              )
                return fail(insertName, context, error.code, error.message);
              throw error;
            }
            return ok(insertName, context, { found: true, ...note }, `Remembered ${note.id} [${note.kind}].`);
          }
          if (typeof args.path !== "string") throw new MemoryValidationError("path must be a string");
          const access = gateFiles(insertName, context);
          if ("denied" in access) return access.denied;
          const { files } = access;
          const target = args.path as string;
          const scan = scanScopedMemoryContent(text);
          if (!scan.ok) return fail(insertName, context, `refused: ${scan.class}`, `refused: ${scan.class}`);
          const taint = await taintScan(context, text);
          if (taint !== undefined && "refused" in taint)
            return fail(insertName, context, taint.refused, `${taint.refused}: a note restating it is not stored`);
          const written = await files.append(target, text);
          const file = await files.read(target);
          const indexed = file.text.slice(0, deps.memory.limits.maxEntryTextChars);
          await deps.remember(
            {
              kind: "file",
              path: relative(files.root, await files.resolve(target)),
              content: indexed,
              contentHash: createHash("sha256").update(file.text).digest("hex"),
            },
            {
              ...(context.signal === undefined ? {} : { signal: context.signal }),
              sessionId: context.sessionId,
              ...(taint === undefined ? {} : { untrustedSource: taint.untrusted }),
            },
          );
          return ok(
            insertName,
            context,
            { found: true, path: written.path, bytes: written.bytes, noteTruncated: indexed.length < file.text.length },
            `Appended to ${written.path} (${written.bytes} bytes).`,
          );
        },
      },
      {
        name: replaceName,
        kind: "edit",
        description:
          "Replace exactly one occurrence of old with new in one file path or note id. Empty new deletes text. With a note id, `pin` also exempts the note from archiving and eviction.",
        parameters: {
          type: "object",
          properties: {
            old: { type: "string", minLength: 1 },
            new: { type: "string" },
            path: { type: "string" },
            id: { type: "string" },
            pin: { type: "boolean", description: "Pin or unpin the note (note id only)." },
          },
          required: ["old", "new"],
        } as JsonObject,
        async execute(args, context) {
          if (typeof args.old !== "string" || !args.old.length || typeof args.new !== "string")
            throw new MemoryValidationError("old must be non-empty and new must be a string");
          if ([args.path, args.id].filter((value) => value !== undefined).length !== 1)
            throw new MemoryValidationError("replace requires exactly one of path or id");
          if (args.pin !== undefined && (typeof args.pin !== "boolean" || args.id === undefined))
            throw new MemoryValidationError("replace pin applies to a note id and must be a boolean");
          const options = { signal: context.signal };
          let content: string | undefined;
          let files: FabricFileJail | undefined;
          let noteMemory: Memory | undefined;
          if (typeof args.path === "string") {
            const access = gateFiles(replaceName, context);
            if ("denied" in access) return access.denied;
            files = access.files;
            try {
              const file = await files.read(args.path);
              if (file.truncated) throw new MemoryValidationError("cannot replace in a truncated file");
              content = file.text;
            } catch (error) {
              if (!isNotFound(error)) throw error;
            }
          } else if (typeof args.id === "string") {
            if (!indexedNotesAvailable()) return indexedNotesUnavailable(replaceName, context);
            noteMemory = (await deps.noteMemory?.(args.id, context.signal)) ?? deps.memory;
            const entry = await noteMemory.getEntry(args.id, options);
            if (entry !== undefined && unreadableNoteReason(entry.metadata) !== undefined)
              return fail(
                replaceName,
                context,
                "unreadable",
                "This note was written by a newer version of memory and cannot be edited here.",
              );
            if (entry !== undefined && parseMemoryNoteMetadata(entry.metadata)?.kind === "episode")
              return fail(
                replaceName,
                context,
                "episode_immutable",
                `Episode ${args.id} is immutable: it can be archived or forgotten, never edited. Record a correction as a new episode that names it in episode.corrects.`,
              );
            content = entry?.text;
          } else throw new MemoryValidationError("target must be a string");
          const index = content?.indexOf(args.old) ?? -1;
          if (index < 0 || content === undefined) return fail(replaceName, context, "not_found", "No matching text found.");
          if (content.indexOf(args.old, index + 1) >= 0) return fail(replaceName, context, "ambiguous", "More than one occurrence found.");
          const next = content.slice(0, index) + args.new + content.slice(index + args.old.length);
          // Follow-up 3: an edit from a tainted session is refused when drawn from a refused passage, else kept flagged.
          const taint = await taintScan(context, args.new);
          if (taint !== undefined && "refused" in taint)
            return fail(replaceName, context, taint.refused, `${taint.refused}: a note restating it is not stored`);
          const untrusted = taint === undefined ? undefined : taint.untrusted;
          if (files && typeof args.path === "string") {
            const scan = scanScopedMemoryContent(next);
            if (!scan.ok) return fail(replaceName, context, `refused: ${scan.class}`, `refused: ${scan.class}`);
            await files.write(args.path, next);
            const note = await deps.remember(
              {
                kind: "file",
                path: relative(files.root, await files.resolve(args.path)),
                content: next.trim().length === 0 ? args.path : next.slice(0, deps.memory.limits.maxEntryTextChars),
                contentHash: createHash("sha256").update(next).digest("hex"),
              },
              { ...options, sessionId: context.sessionId, ...(untrusted === undefined ? {} : { untrustedSource: untrusted }) },
            );
            await clearFlagsAndStamp(deps.memory, note.id, context, untrusted !== undefined);
          } else {
            const scan = scanScopedMemoryContent(next);
            if (!scan.ok) return fail(replaceName, context, `refused: ${scan.class}`, `refused: ${scan.class}`);
            const target = noteMemory ?? deps.memory;
            await target.correct(args.id as string, next, options);
            // An edit from a tainted session is not a confirmation: the note is flagged instead of verified.
            if (untrusted === undefined) await deps.lifecycle?.verify(args.id as string, context.signal);
            if (typeof args.pin === "boolean") await deps.lifecycle?.pin?.(args.id as string, args.pin, context.signal);
            await clearFlagsAndStamp(target, args.id as string, context, untrusted !== undefined);
          }
          return ok(replaceName, context, { found: true }, "Replaced one occurrence.");
        },
      },
      {
        name: recallName,
        kind: "search",
        description:
          "Recall fabric notes. Pass `query`, or `queries` with up to 4 phrasings (synonyms, aliases) fused into one ranked list. Returns ranked snippets with ids, scope, kind, dates, note paths, and the matched terms, preceded by a grouped summary: matches, distinct sessions, per-session counts and dates, and how many more are not shown. Each snippet is the densest matched window of its note. Defaults to every stored kind, and to 1,200 rendered tokens of output. Use memory.read with an id for a note in full. For aggregation questions, list the instances and their ids before counting or totalling, and issue two or three differently-worded queries." +
          (modes.enabled
            ? " `mode` picks the selection (gather to count or list, chronology to order, history for what changed); omitted, the query wording picks it."
            : ""),
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "What to look for." },
            queries: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 4,
              description: "Up to 4 phrasings, fused by rank; use it to try synonyms in one call.",
            },
            kinds: {
              type: "array",
              items: {
                type: "string",
                enum: ["fact", "preference", "procedure", "file", "episode", "exchange", "all"],
              },
              description: 'Kinds to search; defaults to every kind. `["all"]` searches every kind.',
            },
            topK: { type: "integer", minimum: 1, description: "Maximum hits per page." },
            page: {
              type: "integer",
              minimum: 0,
              description: "Zero-based page over the ranked window (page size topK, default 5); defaults to 0.",
            },
            asOf: { type: "string", description: "ISO timestamp used for the validity window; defaults to now." },
            from: {
              type: "string",
              description: 'Episodes only (kinds: ["episode"]): keep episodes that ended at or after this ISO date or time.',
            },
            to: {
              type: "string",
              description: 'Episodes only (kinds: ["episode"]): keep episodes that started at or before this ISO date or time.',
            },
            budget: { type: "integer", description: "Ceiling on the summed tokens of the rendered snippet lines; default 1200." },
            includeArchived: {
              type: "boolean",
              description: "Also search archived notes, appended after the active hits and marked [archived].",
            },
            // One recall surface (plan 219 Task 4): with the session tier, ids resolve in either tier, `tier` narrows a
            // query, and the branch pages through `cursor` and `entry`.
            ...(deps.session === undefined
              ? {}
              : {
                  ids: {
                    type: "array",
                    items: { type: "string" },
                    minItems: 1,
                    maxItems: MAX_RECALL_IDS,
                    description:
                      "Ids to resolve in whichever tier holds them: this session's records (from the memory block or a citation, released ones included) and long-term notes.",
                  },
                  tier: {
                    type: "string",
                    enum: ["ltm", "session"],
                    description:
                      "With query: search one tier only. Omitted, long-term hits come first, then up to 3 matching records from this session in their own section.",
                  },
                  ...SESSION_RECALL_PARAMETERS,
                }),
            // Recall modes (plan 219.1 Task 7); off (`retrieval.modes: false`), every call is a lookup.
            ...(modes.enabled
              ? {
                  mode: {
                    type: "string",
                    enum: [...RECALL_MODES],
                    description: `lookup: the best few notes (default). gather: every matching instance, up to ${modes.gather.hits}, one line each, for counting and listing. chronology: gather's notes oldest first, for ordering. history: each note's corrections and replacements, newest first, for what changed. Omitted, it is inferred from the query wording and named in the output.`,
                  },
                }
              : {}),
          },
        } as JsonObject,
        async execute(rawArgs, context) {
          const args = withoutEmptyRecallArgs(rawArgs);
          const sessionTier = deps.session === undefined ? undefined : await sessionRecallMode(args, context);
          if (sessionTier !== undefined) return sessionTier;
          if (!indexedNotesAvailable()) return indexedNotesUnavailable(recallName, context);
          const queries = readQueries(args);
          const parsedKinds = readKinds(args.kinds);
          const kinds = parsedKinds ?? RECALL_TOOL_KINDS;
          // The episode window reads the episode's own startedAt/endedAt (plan 219 Task 1); no other kind takes one.
          for (const bound of ["from", "to"] as const) {
            if (args[bound] === undefined) continue;
            if (typeof args[bound] !== "string") throw new MemoryValidationError(`${bound} must be an ISO date or timestamp`);
            if (kinds.length !== 1 || kinds[0] !== "episode")
              throw new MemoryValidationError(`${bound} filters episodes only; set kinds to ["episode"] with it`);
          }
          const page = typeof args.page === "number" ? args.page : 0;
          if (!Number.isSafeInteger(page) || page < 0) throw new MemoryValidationError("page must be a non-negative safe integer");
          // The mode: the caller's, else inferred from the query wording (plan 219.1 Task 7). Off, every call is a lookup.
          if (args.mode !== undefined && !modes.enabled)
            throw new MemoryValidationError("mode is not available: recall modes are off (ltm.retrieval.modes)");
          if (args.mode !== undefined && !isRecallMode(args.mode))
            throw new MemoryValidationError(`mode must be one of ${RECALL_MODES.join(", ")}`);
          const modeInferred = modes.enabled && args.mode === undefined;
          const mode: RecallMode = !modes.enabled ? "lookup" : ((args.mode as RecallMode | undefined) ?? inferRecallMode(queries));
          const wide = isWideMode(mode);
          // Gather and chronology hold up to `gather.hits`; lookup and history page over the recall window.
          const window = wide ? modes.gather.hits : recallWindow;
          const requested = typeof args.topK === "number" ? args.topK : wide ? modes.gather.hits : RECALL_PAGE_SIZE;
          if (!Number.isSafeInteger(requested) || requested < 1) throw new MemoryValidationError("topK must be a positive safe integer");
          const pageSize = Math.min(requested, window);
          const pageStart = page * pageSize;
          if (pageStart >= window) throw new MemoryValidationError(`page is outside the ${window}-hit ${wide ? mode : "recall"} window`);
          // Query cues (plan 219.1 Task 5). Time: each query's expression, relative to the session clock (the latest
          // user turn), becomes a ranking prior and leaves the query text. Context: the episode scope text and the
          // touched paths' segments, as data, become a low-weight activation term. Neither filters.
          const timeConfig = deps.cues?.time ?? DEFAULT_TIME_CUE_CONFIG;
          const contextConfig = deps.cues?.context ?? DEFAULT_CONTEXT_CUE_CONFIG;
          const clock = timeConfig.enabled ? await sessionClock(context) : Date.now();
          // A mode's question-form words then leave the text too ("how many", "in what order"): they pick the mode.
          const cued = queries
            .map((query) => (timeConfig.enabled ? parseTimeCue(query, clock) : { text: query }))
            .map((one) => ({ ...one, text: stripModeWords(one.text, mode) }));
          const touched = deps.touchedPaths?.(context.sessionId);
          const primed = deps.primed?.(context.sessionId) ?? [];
          const contextTerms = contextConfig.enabled
            ? contextCueTerms(
                {
                  query: cued.map((one) => one.text),
                  ...(touched === undefined ? {} : { paths: touched }),
                  ...(scopeTextOf(context) === undefined ? {} : { scope: scopeTextOf(context)! }),
                },
                contextConfig,
              )
            : [];
          // Fetch the whole window so the summary can count what this page does not show.
          const options = {
            // Lexical mode uses coverage; hybrid keeps its cosine floor. Weak-only results are abstentions below.
            minSimilarity: deps.memory.retrieval === "lexical" ? 0 : 0.35,
            kinds,
            topK: window,
            mode,
            ...(typeof args.asOf === "string" ? { asOf: args.asOf } : {}),
            ...(typeof args.from === "string" ? { from: args.from } : {}),
            ...(typeof args.to === "string" ? { to: args.to } : {}),
            ...(args.includeArchived === true ? { includeArchived: true } : {}),
            ...(context.signal === undefined ? {} : { signal: context.signal }),
            ...(touched === undefined ? {} : { touchedPaths: touched }),
            ...(contextTerms.length === 0 ? {} : { context: contextTerms }),
            ...(primed.length === 0 ? {} : { primed }),
          };
          const budget = typeof args.budget === "number" ? args.budget : wide ? modes.gather.budget : 1200;
          const analyzed = cued.map((one) => analyzeLexical(one.text));
          const searchKey = createHash("sha256")
            .update(
              JSON.stringify([
                analyzed.map((terms) => JSON.stringify([...terms].sort())).sort(),
                [...kinds].sort(),
                options.asOf,
                options.from,
                options.to,
                options.includeArchived,
                options.touchedPaths,
                cued.map((one) => one.cue ?? null),
                contextTerms,
                args.tier !== "ltm" && activeSession(context) !== undefined,
                mode,
                page,
                pageSize,
                Number.isFinite(budget) ? budget : String(budget),
              ]),
            )
            .digest("hex");
          const runKey = JSON.stringify([context.sessionId, context.runId]);
          const memo: RecallMemo = recallRuns.get(runKey) ?? { queries: new Map(), empty: 0 };
          recallRuns.delete(runKey);
          recallRuns.set(runKey, memo);
          // shortcut: retain the 128 most recent runs, add lifecycle cleanup if more runs overlap.
          if (recallRuns.size > 128) {
            const oldest = recallRuns.keys().next();
            if (!oldest.done) recallRuns.delete(oldest.value);
          }
          const prior = memo.queries.get(searchKey);
          if (prior !== undefined) {
            const count = typeof prior === "number" ? prior : (await prior).count;
            const outcome = count === 0 ? "no matches" : `${count} match${count === 1 ? "" : "es"}`;
            const advice = count === 0 && memo.empty >= 3 ? `\n${answerAfterMisses}` : "";
            return ok(
              recallName,
              context,
              { hits: [], explain: [], page, repeated: true },
              `Already searched; nothing new. Earlier search returned ${outcome}.${advice}`,
            );
          }

          const pending = search();
          memo.queries.set(searchKey, pending);
          try {
            const { count, result } = await pending;
            memo.queries.set(searchKey, count);
            return result;
          } catch (error) {
            memo.queries.delete(searchKey);
            throw error;
          }

          async function search() {
            const results = await Promise.all(
              cued.map((one) => deps.recall(one.text, one.cue === undefined ? options : { ...options, time: one.cue })),
            );
            const applied = results.find((result) => result.time !== undefined)?.time;
            // RRF over the per-query rankings, deduplicated by id; the first occurrence keeps the hit.
            const fused = new Map<string, { readonly hit: MemoryNoteHit; score: number }>();
            for (const result of results) {
              // A gather or chronology pages a whole history into context, so a quarantined (flagged) note is left out
              // rather than shown with its flag the way a lookup page shows it.
              (wide ? result.hits.filter((hit) => (hit.flags?.length ?? 0) === 0) : result.hits).forEach((hit, index) => {
                const contribution = 1 / (60 + index + 1);
                const existing = fused.get(hit.id);
                if (existing) existing.score += contribution;
                else fused.set(hit.id, { hit, score: contribution });
              });
            }
            const fusedHits = [...fused.values()].sort((a, b) => b.score - a.score).map(({ hit }) => hit);
            if (!wide && kinds.includes("episode") && kinds.length > 1) preferSemanticNotes(fusedHits, (hit) => hit);
            // The mode again over the fused list: several queries' hits are selected, ordered or chained as one.
            const ranked = (results.length > 1 ? applyRecallMode(mode, fusedHits, modes.gather) : fusedHits).slice(0, window);
            const queryTerms = new Set(analyzed.flatMap((terms) => [...terms]));
            const pageRanked = ranked.slice(pageStart, pageStart + pageSize);
            // Metamemory (plan 219.1 Task 8): the recall's own reading, as confident as its best query. A recall that
            // brings none (a host's own recall) is read from its hits.
            const readings = results.map(
              (result) =>
                result.confidence ??
                readConfidence(
                  result.hits.map((hit) => ({
                    id: hit.id,
                    activation: hit.score,
                    ...((hit.coverage ?? hit.similarity) === undefined ? {} : { confidence: hit.coverage ?? hit.similarity }),
                  })),
                  metamemory,
                ),
            );
            let outcome: RecallConfidence = bestConfidence(readings.map((reading) => reading.outcome));
            const strongest = readings.reduce((best, reading) => (reading.score > best.score ? reading : best), readings[0]!);
            const archiveSearched = results.some((result) => result.archiveSearched === true);
            const suggested = outcome === "partial" ? suggestCueTerms(pageRanked, queryTerms) : [];
            // The line's tokens count inside the budget: reserved at its longest (every query term listed once).
            const confidenceReserve = Math.ceil(
              (confidenceLine(outcome, { matched: [...queryTerms], missing: [] }, suggested).length + " missing=[]".length + 1) / 4,
            );
            // The query terms each hit holds, analyzed once per hit: the render and the matched/missing line both read it
            // (a note can be long; analyzing it twice was most of a recall's time on Compact-Bench, gate M-T).
            const matchedCache = new Map<string, readonly string[]>();
            const matchedOf = (hit: MemoryNoteHit): readonly string[] => {
              let matched = matchedCache.get(hit.id);
              if (matched === undefined) {
                matched = lexicalMatches(
                  queryTerms,
                  analyzeLexical([hit.content, ...(hit.keywords ?? []), ...(hit.tags ?? []), hit.context ?? "", hit.path ?? ""].join("\n")),
                );
                matchedCache.set(hit.id, matched);
              }
              return matched;
            };
            // Render before selecting: the budget counts what the model reads, header, path, snippet and summary included.
            const rendered = new Map(
              pageRanked.map((hit) => {
                const lifecycle =
                  hit.status === "candidate"
                    ? " (candidate)"
                    : hit.status === "archived"
                      ? " [archived]"
                      : hit.status === "retired"
                        ? " [retired]"
                        : "";
                // Gather and chronology: one compact line per note (id, date, a short query-centred excerpt).
                if (wide)
                  return [
                    hit.id,
                    `${hit.id} ${recallDate(hit)}${lifecycle} ${queryExcerpt(hit.content, queryTerms, GATHER_EXCERPT_CHARS).replace(/\s+/gu, " ")}`,
                  ] as const;
                const matched = matchedOf(hit);
                const flagged = hit.flags?.length ? ` [flagged: ${hit.flags.join(", ")}]` : "";
                // History labels come only from lineage (supersedes, corrects, keys, contradicts links), never similarity.
                const superseded = hit.supersededBy ? ` superseded by ${hit.supersededBy.id} on ${hit.supersededBy.at.slice(0, 10)}` : "";
                const conflicts = hit.conflictsWith?.length ? ` conflicts with ${hit.conflictsWith.join(",")}` : "";
                const dates = hit.dates?.length
                  ? ` dates=${hit.dates.map((date) => `${date.resolved.slice(0, 10)}/${date.precision}`).join(",")}`
                  : "";
                // Episode completion (plan 219.1 Task 6): a member names its episode, an episode its members.
                const completion = `${hit.episodeOf === undefined ? "" : ` episode=${hit.episodeOf.id} ${JSON.stringify(hit.episodeOf.title)}`}${hit.episodeMembers?.length ? ` members=${hit.episodeMembers.join(",")}` : ""}`;
                const line = `${hit.id} ${hit.level ?? "project"} [${hit.kind}]${episodeLabel(hit.episode)}${completion}${lifecycle}${flagged}${superseded}${conflicts} path=${notePathOf(hit)} date=${hit.ingestedAt.slice(0, 10)}${dates}${hit.session ? ` session=${hit.session}` : ""} matched=[${matched.join(", ")}] ${queryExcerpt(hit.content, queryTerms, SNIPPET_CHARS)}`;
                return [hit.id, line] as const;
              }),
            );
            const tokensOf = (hit: MemoryNoteHit): number => Math.max(1, Math.ceil((rendered.get(hit.id) ?? "").length / 4));
            const summaryInput = {
              hits: ranked,
              total: ranked.length,
              showing: 0,
              page,
              query: queries[0] ?? "",
              ...(modes.enabled && !modeInferred ? { mode } : {}),
            };
            // The output names the mode (plan 219.1 Task 7), inside the budget like the summary.
            const modeLine = modes.enabled ? `mode=${mode}${modeInferred ? " (inferred)" : ""}` : undefined;
            const modeReserve = modeLine === undefined ? 0 : Math.ceil((modeLine.length + 1) / 4);
            const summaryReserve =
              modeReserve + confidenceReserve + Math.ceil((renderRecallSummary(summaryInput).join("\n").length || 0) / 4);
            let hits = selectWithScopeReserve(pageRanked, {
              budget: Math.max(0, budget - summaryReserve),
              tokens: tokensOf,
              level: (hit) => hit.level ?? "project",
            });
            let summaryLines: string[] = [];
            if (hits.length > 0 && outcome !== "none") {
              summaryLines = renderRecallSummary({ ...summaryInput, showing: hits.length });
              while (
                summaryLines.length > 0 &&
                hits.length > 1 &&
                modeReserve +
                  confidenceReserve +
                  hits.reduce((sum, hit) => sum + tokensOf(hit), 0) +
                  Math.ceil(summaryLines.join("\n").length / 4) >
                  budget
              ) {
                hits = hits.slice(0, -1);
                summaryLines = renderRecallSummary({ ...summaryInput, showing: hits.length });
              }
              if (
                modeReserve +
                  confidenceReserve +
                  hits.reduce((sum, hit) => sum + tokensOf(hit), 0) +
                  Math.ceil(summaryLines.join("\n").length / 4) >
                budget
              )
                summaryLines = [];
            }
            // P5 can add an abstention; a sufficient/abstained/error answer keeps the incumbent floor.
            if (hits.length > 0 && deps.decisions?.enabled("P5")) {
              const sufficient = await deps.decisions.sufficient({
                query: queries.join(" | "),
                evidence: hits.map((hit) => ({ id: hit.id, text: hit.content })),
              });
              if (sufficient === false) outcome = "none";
            }
            // A `none` result is an abstention, not a guess: the line names the scopes and the archive state.
            if (outcome === "none") {
              hits = [];
              summaryLines = [];
            }
            if (context.sessionId && hits.length > 0) {
              deps.tracker?.show(
                context.sessionId,
                hits.map((hit) => hit.id),
              );
            }
            const matchedTerms = new Set(hits.flatMap(matchedOf));
            const unmatchedTerms = [...queryTerms].filter((term) => !matchedTerms.has(term));
            // Matched and missing terms once for the result, in every mode (gather lines carry none of their own).
            const termLists =
              unmatchedTerms.length && hits.length > 0
                ? { matched: [...queryTerms].filter((term) => matchedTerms.has(term)), missing: unmatchedTerms }
                : undefined;
            const shownSuggestions = outcome === "partial" && hits.length > 0 ? suggested : [];
            const lines = [...summaryLines, ...hits.map((hit) => rendered.get(hit.id) ?? "")];
            if (lines.length === 0) lines.push(noMatchingMemory(queries, recallScopeNames(deps), archiveSearched));
            lines.unshift(confidenceLine(outcome, termLists, shownSuggestions));
            if (modeLine !== undefined) lines.unshift(modeLine);
            if (applied !== undefined) lines.push(renderAppliedTime(applied));
            if (hits.length > 0) lines.push("Cite [id] for notes you use.");
            // This session's matching records, in their own section after the ranked notes: never fused, ranked or counted
            // toward confidence (plan 219 Task 4). `tier: "ltm"` leaves the section out.
            const session = args.tier === "ltm" ? undefined : await sessionSection(queries, context);
            if (session !== undefined) lines.push("", ...session.lines);
            const count = hits.length + (session?.hits.length ?? 0);
            if (count === 0) {
              memo.empty += 1;
              if (memo.empty >= 3) lines.push(answerAfterMisses);
            }
            const result = memoryPage(
              recallName,
              context,
              {
                hits,
                explain: [],
                confidence: outcome,
                confidenceScore: Math.round(strongest.score * 10_000) / 10_000,
                routesAgree: routesAgree(strongest.agreement),
                matchedTerms: [...queryTerms].filter((term) => matchedTerms.has(term)),
                unmatchedTerms,
                ...(shownSuggestions.length === 0 ? {} : { suggestedTerms: shownSuggestions }),
                page,
                mode,
                total: ranked.length,
                ...(summaryLines.length === 0 ? {} : { summary: summaryLines.join("\n") }),
                ...(session === undefined ? {} : { session: session.hits }),
                ...(applied === undefined ? {} : { time: { ...applied } }),
              },
              lines.join("\n"),
            );
            return { count, result };
          }
        },
      },
      {
        name: forgetName,
        kind: "delete",
        description: "Tombstone one fabric note by id. Pass hold to retain a note under legal hold instead of deleting it.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "12-character note id to forget." },
            hold: { type: "boolean", description: "Retain under legal hold instead of deleting." },
          },
        } as JsonObject,
        async execute(args, context) {
          if (typeof args.id !== "string") throw new MemoryValidationError("forget requires a note id");
          const target: MemoryFabricForgetInput = { id: args.id, ...(args.hold === true ? { hold: true } : {}) };
          if (!indexedNotesAvailable()) return indexedNotesUnavailable(forgetName, context);
          const result = await deps.forget(target, {
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          const text = result.held
            ? `Retained ${result.id} under legal hold; it is excluded from recall but not deleted.`
            : result.deleted > 0
              ? `Forgot ${result.id} (${result.deleted} rows removed).`
              : `No note ${result.id} in this scope; nothing was changed.`;
          return ok(forgetName, context, { found: result.deleted > 0 || result.held, ...result }, text);
        },
      },
    ];
  };
}

/**
 * The time cue the recall applied, so the agent can see it and correct it: an inclusive date range, its expression, and
 * how to filter instead. `to` is exclusive, so the last day shown is the one before it.
 */
export function renderAppliedTime(applied: AppliedTimeCue): string {
  const from = applied.from === undefined ? "" : applied.from.slice(0, 10);
  const to = new Date(Date.parse(applied.to) - 1).toISOString().slice(0, 10);
  const anchor = applied.episode === undefined ? "" : ` (episode ${applied.episode})`;
  return `time≈${from}..${to} from "${applied.expression}"${anchor}: a ranking prior, not a filter. Rephrase the query to change it, or pass from/to with kinds ["episode"] to filter episodes.`;
}

function readKinds(value: unknown): readonly MemoryNoteKind[] | undefined {
  return parseRecallKinds(value);
}

/** `query`, `queries`, or both; 1-4 non-empty strings, deduplicated, first spelling wins. */
function readQueries(args: JsonObject): readonly string[] {
  const list = Array.isArray(args.queries) ? args.queries : args.queries === undefined ? [] : undefined;
  if (list === undefined) throw new MemoryValidationError("queries must be an array of strings");
  const raw = [...(typeof args.query === "string" ? [args.query] : []), ...list];
  if (raw.length === 0) throw new MemoryValidationError("query or queries is required");
  if (raw.length > 4) throw new MemoryValidationError("queries accepts at most 4 strings");
  const cleaned: string[] = [];
  for (const query of raw) {
    if (typeof query !== "string" || query.trim().length === 0) throw new MemoryValidationError("each query must be a non-empty string");
    if (!cleaned.includes(query.trim())) cleaned.push(query.trim());
  }
  return cleaned;
}

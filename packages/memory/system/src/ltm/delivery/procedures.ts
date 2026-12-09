/**
 * Procedure delivery by cue (plan 220 Task 2, design §5.6.2): the procedural analogue of path cues.
 *
 * A verified procedure whose `when` matches the current context is shown once per session in the tail: a touched path
 * (the touched-path tracker), the first call of a tool, a task phrase in the user turn, or a scope phrase in the
 * episode scope. At most `maxPerTurn` (1) per turn, within `budgetTokens` (300). A candidate procedure that matches is
 * shown once as a pointer line (`[id] unverified procedure: <title> — memory.read id`), never its body, inside the
 * probation channel's allowance (plan 219 Task 5). A matching procedure another block already shows this request (a
 * verified procedure is a standing rule too) gets no line of its own, but its use is tracked (plan 220.1 Task 3). A flagged procedure (trust, policy bypass, or failing outcomes) is
 * never shown, and neither is one that graduated into a skill (plan 220 Task 3).
 *
 * Outcome evidence (operant): the first outcome command after a delivery (for a pointer, after the agent read the
 * note) counts a success when it passed and a failure when it did not; the lifecycle writes the counters. An outcome
 * command is a default outcome pattern (`npm test`, `bun test`, …) or the procedure's own final step command (plan
 * 220.1 Task 3): following the procedure through is its outcome, even when no test command runs.
 *
 * No model call. The index is one metadata scan per write version, bucketed like path cues; a build with nothing new
 * (no new touched path, tool, turn or scope) does no matching and no read.
 */
import { resolveRedactor, type SecretRedactor, type SessionContext, type SessionEntry } from "@arnilo/prism";
import {
  type Memory,
  MemoryValidationError,
  type MemoryVectorMetadataPage,
  redactJson,
  type VectorScanMetadataQuery,
} from "@arnilo/prism-memory-system/core";
import { memoryWriteVersion } from "../directory.js";
import { isActiveNote, normalizeNoteStatus, type StorageWeights, storageStrength } from "../lifecycle/index.js";
import { isGraduatedProcedure, isProcedureFailing, type MemoryProcedureWhen, procedureMatch } from "../procedures.js";
import { outcomeResults, TRANSCRIPT_SIGNAL_PATTERNS } from "../transcript-signals.js";
import { isMemoryNoteValidAt, parseMemoryNoteMetadata } from "../types.js";

export interface MemoryFabricProceduresConfig {
  /** Verified procedures one turn may add. Default 1. */
  readonly maxPerTurn?: number;
  /** Ceiling on one turn's procedure lines, in tokens (4 characters each). Default 300. */
  readonly budgetTokens?: number;
}

export interface ResolvedFabricProceduresOptions {
  readonly maxPerTurn: number;
  readonly budgetTokens: number;
}

export const DEFAULT_PROCEDURES_OPTIONS: ResolvedFabricProceduresOptions = Object.freeze({ maxPerTurn: 1, budgetTokens: 300 });

/** Off by default: `true` or an object turns delivery on. */
export function resolveFabricProceduresOptions(
  input: boolean | MemoryFabricProceduresConfig | undefined,
): false | ResolvedFabricProceduresOptions {
  if (input === undefined || input === false) return false;
  const config = input === true ? {} : input;
  const maxPerTurn = config.maxPerTurn ?? DEFAULT_PROCEDURES_OPTIONS.maxPerTurn;
  if (!Number.isSafeInteger(maxPerTurn) || maxPerTurn < 1)
    throw new MemoryValidationError("delivery.procedures.maxPerTurn must be a positive integer");
  const budgetTokens = config.budgetTokens ?? DEFAULT_PROCEDURES_OPTIONS.budgetTokens;
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens < 1)
    throw new MemoryValidationError("delivery.procedures.budgetTokens must be a positive integer");
  return { maxPerTurn, budgetTokens };
}

/** One procedure use awaiting its outcome: delivered (or pointed at) after entry `after`; a pointer needs a read first. */
export interface ProcedureUse {
  readonly id: string;
  readonly after: string;
  readonly read: boolean;
}

/** The session-state record this tier owns: what it delivered and the uses awaiting an outcome. */
export interface FabricProcedureSessionState {
  get(session: SessionContext): unknown;
  set(session: SessionContext, value: { readonly delivered: readonly string[]; readonly pending: readonly ProcedureUse[] }): Promise<void>;
}

export interface FabricProcedureContext {
  /** The persisted user turn's entry id: the per-turn cap and the use point. */
  readonly turnKey: string;
  readonly turn?: string;
  readonly paths: readonly string[];
  readonly tools: readonly string[];
  readonly scope?: string;
  /** Ids already visible this request (rules, topic block, cues). */
  readonly exclude?: () => ReadonlySet<string>;
  readonly signal?: AbortSignal;
}

export interface FabricProcedureBlock {
  readonly lines: readonly string[];
  readonly itemIds: readonly string[];
  readonly candidateIds: readonly string[];
  readonly tokens: number;
  /** The ids this call added (a rebuild of the turn adds none). */
  readonly fresh: readonly string[];
}

export interface FabricProcedures {
  /** The procedure lines for this turn so far, or nothing; a rebuild of the same turn returns the same lines. */
  render(session: SessionContext, context: FabricProcedureContext): Promise<FabricProcedureBlock | undefined>;
  /** The uses whose outcome arrived in `entries`: each decided once, then dropped from the pending list. */
  settle(session: SessionContext, entries: readonly SessionEntry[]): Promise<readonly { readonly id: string; readonly passed: boolean }[]>;
  invalidate(): void;
  forget(sessionId: string): void;
}

export interface CreateFabricProceduresOptions {
  /** The scopes procedures are delivered from, narrowest first (project, then user). */
  readonly scopes: readonly { readonly level: string; readonly memory: Memory }[];
  readonly options: ResolvedFabricProceduresOptions;
  readonly scanMetadata: (query: VectorScanMetadataQuery) => Promise<MemoryVectorMetadataPage>;
  readonly state: FabricProcedureSessionState;
  /** The probation allowance a candidate pointer draws on: what is left of its notes and tokens this session. */
  readonly probation?: (sessionId: string) => { readonly notes: number; readonly tokens: number };
  /** Told about each candidate pointer line, so the probation allowance counts it. */
  readonly onPointer?: (sessionId: string, tokens: number) => void;
  readonly storageWeights?: StorageWeights;
  /** The name of the read tool a pointer names; default `memory.read`. */
  readonly readTool?: string;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
}

const SCAN_PAGE = 500;
const SCAN_MAX_PAGES = 8;
/** Session-state lists are bounded (64 KiB state cap); the oldest fall out first. */
const MAX_DELIVERED = 512;
const MAX_PENDING = 64;
const TITLE_CHARS = 80;
const HEADER = "Procedures for this context (from memory; cite [id] when you follow one):";

interface ProcedureEntry {
  readonly id: string;
  readonly memory: Memory;
  readonly when: MemoryProcedureWhen;
  /** Outcome patterns of the procedure's final step command (see {@link stepOutcomePatterns}). */
  readonly outcomes: readonly string[];
  readonly status: "verified" | "candidate";
  readonly storage: number;
}

interface SessionProcedures {
  readonly paths: Set<string>;
  readonly tools: Set<string>;
  turnKey: string | undefined;
  scope: string | undefined;
  lines: string[];
  itemIds: string[];
  candidateIds: string[];
  tokens: number;
  verifiedThisTurn: number;
}

function readState(value: unknown): { delivered: string[]; pending: ProcedureUse[] } {
  const record = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const delivered = Array.isArray(record.delivered) ? record.delivered.filter((id): id is string => typeof id === "string") : [];
  const pending = Array.isArray(record.pending)
    ? record.pending.flatMap((item): ProcedureUse[] => {
        if (item === null || typeof item !== "object") return [];
        const use = item as Record<string, unknown>;
        return typeof use.id === "string" && typeof use.after === "string" && typeof use.read === "boolean"
          ? [{ id: use.id, after: use.after, read: use.read }]
          : [];
      })
    : [];
  return { delivered, pending };
}

const STEP_COMMAND_MIN_CHARS = 3;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The outcome patterns a procedure's own steps add (plan 220.1 Task 3): the command of its last step that names one.
 * A command is a backticked span (`` `npm run e2e` ``), else the text after a leading "run". Matched literally,
 * case-folded, against a later tool call's name and arguments (what the agent ran, never tool output).
 */
export function stepOutcomePatterns(steps: readonly string[] | undefined): readonly string[] {
  for (const step of [...(steps ?? [])].reverse()) {
    const ticked = [...step.matchAll(/`([^`]+)`/g)].map((match) => match[1]!.trim());
    const commands = ticked.length > 0 ? ticked : [/^\s*run\s+(.+?)[.;:]?\s*$/i.exec(step)?.[1]?.trim() ?? ""];
    const found = commands.filter((command) => command.length >= STEP_COMMAND_MIN_CHARS);
    if (found.length > 0) return found.map(escapeRegExp);
  }
  return [];
}

/** The entry index of a `memory.read` call naming `id` after index `from`, or -1. */
function readIndex(entries: readonly SessionEntry[], from: number, id: string, tool: string): number {
  for (let index = from + 1; index < entries.length; index += 1) {
    for (const block of entries[index]!.message?.content ?? []) {
      if (block.type === "tool_call" && block.name === tool && JSON.stringify(block.arguments).includes(id)) return index;
    }
  }
  return -1;
}

export function createFabricProcedures(input: CreateFabricProceduresOptions): FabricProcedures {
  const redactor = resolveRedactor(input.redactor, input.secrets);
  const redact = (text: string): string => redactJson(text, redactor).replace(/\s+/g, " ").trim();
  const { maxPerTurn, budgetTokens } = input.options;
  const readTool = input.readTool ?? "memory.read";
  const sessions = new Map<string, SessionProcedures>();
  let forced = 0;
  let cached: { readonly key: string; readonly entries: readonly ProcedureEntry[] } | undefined;

  async function buildIndex(signal: AbortSignal | undefined): Promise<readonly ProcedureEntry[]> {
    const entries: ProcedureEntry[] = [];
    const now = Date.now();
    for (const scope of input.scopes) {
      let cursor: string | undefined;
      for (let pages = 0; pages < SCAN_MAX_PAGES; pages += 1) {
        const page: MemoryVectorMetadataPage = await input.scanMetadata({
          scope: { tenantId: scope.memory.scope.tenantId, resourceId: scope.memory.scope.resourceId },
          limit: SCAN_PAGE,
          ...(cursor === undefined ? {} : { cursor }),
          ...(signal === undefined ? {} : { signal }),
        });
        for (const row of page.rows) {
          if (row.metadata === null || typeof row.metadata !== "object") continue;
          const metadata = parseMemoryNoteMetadata(row.metadata);
          const when = metadata?.procedure?.when;
          if (metadata === undefined || metadata.kind !== "procedure" || when === undefined) continue;
          // Flagged (trust scan, policy bypass, failing outcomes), retired, archived or invalid: never delivered.
          if ((metadata.flags?.length ?? 0) > 0 || isProcedureFailing(metadata.procedure)) continue;
          // Graduated into a skill (plan 220 Task 3): the skill replaces it.
          if (isGraduatedProcedure(metadata.procedure)) continue;
          if (!isMemoryNoteValidAt(metadata, now)) continue;
          const status = normalizeNoteStatus(row.metadata.status as string | undefined, "verified");
          if (status !== "verified" && status !== "candidate") continue;
          if (!isActiveNote(metadata, status === "candidate" ? { allowCandidate: true } : {})) continue;
          entries.push({
            id: row.id,
            memory: scope.memory,
            when,
            outcomes: stepOutcomePatterns(metadata.procedure?.steps),
            status,
            storage: storageStrength(metadata, input.storageWeights),
          });
        }
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
    }
    // Strongest first, then id: the order delivery takes them in.
    return entries.sort((left, right) => right.storage - left.storage || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }

  async function indexFor(signal: AbortSignal | undefined): Promise<readonly ProcedureEntry[]> {
    const key = `${input.scopes.map((scope) => memoryWriteVersion(scope.memory)).join(":")}:${forced}`;
    if (cached?.key === key) return cached.entries;
    const entries = await buildIndex(signal);
    cached = { key, entries };
    return entries;
  }

  function sessionFor(sessionId: string): SessionProcedures {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = {
        paths: new Set(),
        tools: new Set(),
        turnKey: undefined,
        scope: undefined,
        lines: [],
        itemIds: [],
        candidateIds: [],
        tokens: 0,
        verifiedThisTurn: 0,
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  const block = (state: SessionProcedures, fresh: readonly string[] = []): FabricProcedureBlock | undefined =>
    state.lines.length === 0
      ? undefined
      : {
          lines: [HEADER, ...state.lines],
          itemIds: [...state.itemIds],
          candidateIds: [...state.candidateIds],
          tokens: state.tokens,
          fresh: [...fresh],
        };

  return {
    async render(session, context) {
      const state = sessionFor(session.id);
      const newTurn = context.turnKey !== state.turnKey;
      if (newTurn) {
        state.turnKey = context.turnKey;
        state.lines = [];
        state.itemIds = [];
        state.candidateIds = [];
        state.tokens = 0;
        state.verifiedThisTurn = 0;
      }
      const freshPaths = context.paths.filter((path) => !state.paths.has(path));
      const freshTools = context.tools.filter((tool) => !state.tools.has(tool));
      const newScope = context.scope !== undefined && context.scope !== state.scope;
      for (const path of freshPaths) state.paths.add(path);
      for (const tool of freshTools) state.tools.add(tool);
      if (context.scope !== undefined) state.scope = context.scope;
      // Nothing new since the last build: no matching and no read; a rebuild of the turn gets the same lines.
      if (!newTurn && freshPaths.length === 0 && freshTools.length === 0 && !newScope) return block(state);
      const index = await indexFor(context.signal);
      if (index.length === 0) return block(state);
      const persisted = readState(input.state.get(session));
      const delivered = new Set(persisted.delivered);
      const excluded = context.exclude?.();
      const match = {
        paths: [...state.paths],
        tools: [...state.tools],
        ...(context.turn === undefined ? {} : { turn: context.turn }),
        ...(state.scope === undefined ? {} : { scope: state.scope }),
      };
      // Plan 220.1 Task 3: a matching procedure already visible this request (a verified procedure is also a standing
      // rule) gets no second line, but its use is tracked the same way, so its outcome still counts.
      const visible: ProcedureUse[] = [];
      const matched = index.flatMap((entry) => {
        if (delivered.has(entry.id)) return [];
        const reason = procedureMatch(entry.when, match);
        if (reason === undefined) return [];
        if (excluded?.has(entry.id) === true) {
          visible.push({ id: entry.id, after: context.turnKey, read: false });
          return [];
        }
        return [{ entry, reason }];
      });
      if (visible.length > 0 && matched.length === 0) {
        await input.state.set(session, {
          delivered: [...persisted.delivered, ...visible.map((use) => use.id)].slice(-MAX_DELIVERED),
          pending: [...persisted.pending, ...visible].slice(-MAX_PENDING),
        });
        return block(state);
      }
      if (matched.length === 0) return block(state);
      // One read per scope for the matched notes; a revoked or unreadable note has no text and never shows.
      const text = new Map<string, string>();
      for (const scope of input.scopes) {
        const ids = matched.filter((item) => item.entry.memory === scope.memory).map((item) => item.entry.id);
        if (ids.length === 0) continue;
        for (const record of await scope.memory.get(ids, context.signal === undefined ? {} : { signal: context.signal }))
          text.set(record.id, record.text);
      }
      const added: string[] = [];
      const pending: ProcedureUse[] = [];
      let allowance = input.probation?.(session.id);
      for (const { entry, reason } of matched) {
        const body = text.get(entry.id);
        if (body === undefined) continue;
        let line: string;
        if (entry.status === "verified") {
          if (state.verifiedThisTurn >= maxPerTurn) continue;
          line = `- [${entry.id}] procedure (${reason}): ${redact(body)}`;
        } else {
          // A candidate is a pointer only, inside what the probation channel has left this session.
          if (allowance === undefined || allowance.notes <= 0) continue;
          const title = redact(body.split("\n")[0] ?? "");
          line = `- [${entry.id}] unverified procedure: ${title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1)}…` : title} — ${readTool} ${entry.id}`;
        }
        const cost = Math.ceil((line.length + 1) / 4);
        if (state.tokens + cost > budgetTokens) continue;
        if (entry.status === "candidate") {
          if (allowance === undefined || cost > allowance.tokens) continue;
          input.onPointer?.(session.id, cost);
          allowance = { notes: allowance.notes - 1, tokens: allowance.tokens - cost };
          state.candidateIds.push(entry.id);
        } else state.verifiedThisTurn += 1;
        state.lines.push(line);
        state.itemIds.push(entry.id);
        state.tokens += cost;
        added.push(entry.id);
        pending.push({ id: entry.id, after: context.turnKey, read: entry.status === "candidate" });
      }
      if (added.length > 0 || visible.length > 0)
        await input.state.set(session, {
          delivered: [...persisted.delivered, ...visible.map((use) => use.id), ...added].slice(-MAX_DELIVERED),
          pending: [...persisted.pending, ...visible, ...pending].slice(-MAX_PENDING),
        });
      return block(state, added);
    },
    async settle(session, entries) {
      const persisted = readState(input.state.get(session));
      if (persisted.pending.length === 0) return [];
      const positions = new Map(entries.map((entry, index) => [entry.id, index]));
      const steps = new Map((await indexFor(undefined)).map((entry) => [entry.id, entry.outcomes]));
      const decided: { id: string; passed: boolean }[] = [];
      const left: ProcedureUse[] = [];
      for (const use of persisted.pending) {
        const after = positions.get(use.after);
        if (after === undefined) {
          left.push(use);
          continue;
        }
        // A pointer is a use only once the agent read the note; the outcome must follow the read.
        const from = use.read ? readIndex(entries, after, use.id, readTool) : after;
        const own = steps.get(use.id) ?? [];
        const patterns = own.length === 0 ? TRANSCRIPT_SIGNAL_PATTERNS.outcomes : [...TRANSCRIPT_SIGNAL_PATTERNS.outcomes, ...own];
        const outcome = from < 0 ? undefined : outcomeResults(entries, from, patterns)[0];
        if (outcome === undefined) left.push(use);
        else decided.push({ id: use.id, passed: outcome.passed });
      }
      if (decided.length > 0) await input.state.set(session, { delivered: persisted.delivered, pending: left });
      return decided;
    },
    invalidate() {
      forced += 1;
    },
    forget(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

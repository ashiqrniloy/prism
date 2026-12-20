/**
 * The probation channel (plan 219 Task 5, design §14): a candidate is never delivered passively except here, once per
 * session at episode start, so trust by use can start. At most `maxNotes` candidates whose relevance to the opening
 * turn clears the recall confidence floor, inside the untrusted envelope, marked `unverified`, within `budgetTokens`,
 * in the tail only: the cached prefix, the standing rules and the directory stay verified-only.
 *
 * Only candidates Rehearsal or Sleep wrote in the project or user scope, that pass the trust scan, carry no flag, no harmful
 * evidence and no reconsolidation mark. No model call.
 *
 * The query is the opening turn's cues, not the whole line (plan 219.2 Task 3). Lexical confidence is matched query
 * terms over query terms, so a 16–20-term opening line put any one note below the floor. The cues (keys, paths and
 * entities, else the turn's longest content terms) are packed into at most {@link PROBATION_MAX_CUE_GROUPS} groups of
 * {@link PROBATION_GROUP_TERMS} terms, one bounded recall each; a candidate is delivered when one group's recall clears
 * the floor.
 *
 * The same queries carry verified user-scope preferences and procedures to the session start, in their own block
 * (gate M-T, 2026-12-05): the user scope is the one scope every project reads, but passive injection is the project's
 * exchanges, so a rule the user gave in one project reached another only when the agent thought to recall it.
 */
import type { ContextBlock, SessionContext } from "@arnilo/prism";
import { analyzeLexical, MemoryValidationError, scanScopedMemoryContent } from "@arnilo/prism-memory-system/core";
import { UNTRUSTED_ENVELOPE } from "../context.js";
import { hitConfidence } from "../recall.js";
import type { MemoryFabric, MemoryNoteHit, MemoryNoteKind } from "../types.js";

export interface MemoryFabricProbationConfig {
  /** Candidates delivered per session. Default 2. */
  readonly maxNotes?: number;
  /** Tail tokens the block may use (4 characters each). Default 200. */
  readonly budgetTokens?: number;
}

export interface ResolvedFabricProbationOptions {
  readonly maxNotes: number;
  readonly budgetTokens: number;
}

export const DEFAULT_PROBATION_OPTIONS: ResolvedFabricProbationOptions = Object.freeze({ maxNotes: 2, budgetTokens: 200 });
/** The kinds the user lane delivers verified: rules about how the user wants work done, not one project's facts. */
const USER_LANE_KINDS: ReadonlySet<string> = new Set(["preference", "procedure"]);
const USER_LANE_HEADER = "User memory (verified preferences and procedures that apply in every project; cite [id] when it helps):";
/** Hits each probation query asks for before the filter. */
export const PROBATION_QUERY_TOP_K = 8;
/** Recalls one session start may run: one per cue group. */
export const PROBATION_MAX_CUE_GROUPS = 3;
/**
 * The share of a cue group's terms a candidate must hold. On the unweighted term share, not the IDF-weighted
 * confidence: the metamemory thresholds are fitted on large stores and an IDF weight sinks in a small one (gate M-T).
 */
export const PROBATION_SHARE_FLOOR = 0.34;
/** Terms per cue group: one shared term then scores 1/2, above {@link PROBATION_SHARE_FLOOR}; three would score 0.33. */
export const PROBATION_GROUP_TERMS = 2;
/** A fallback term (no explicit cue in the turn) is at least this long: short words are the noise the floor keeps out. */
const PROBATION_FALLBACK_MIN_CHARS = 4;
/** The writers whose candidates may enter probation: Rehearsal, and Sleep's semanticized notes (plan 221 Task 4). */
const PROBATION_WRITERS: ReadonlySet<string> = new Set(["rehearsal", "sleep"]);
const PROBATION_SCOPES: ReadonlySet<string> = new Set(["project", "path", "user"]);
const PROBATION_KINDS: readonly MemoryNoteKind[] = ["fact", "preference", "decision", "procedure"];
const PROBATION_HEADER =
  "Unverified memory (candidates from earlier sessions, not yet confirmed by use; check one before relying on it, and cite [id] when it helps):";

export function resolveFabricProbationOptions(
  input: boolean | MemoryFabricProbationConfig | undefined,
): false | ResolvedFabricProbationOptions {
  if (input === false) return false;
  const config = input === true || input === undefined ? {} : input;
  const maxNotes = config.maxNotes ?? DEFAULT_PROBATION_OPTIONS.maxNotes;
  if (!Number.isSafeInteger(maxNotes) || maxNotes < 1)
    throw new MemoryValidationError("delivery.probation.maxNotes must be a positive integer");
  const budgetTokens = config.budgetTokens ?? DEFAULT_PROBATION_OPTIONS.budgetTokens;
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens < 1)
    throw new MemoryValidationError("delivery.probation.budgetTokens must be a positive integer");
  return { maxNotes, budgetTokens };
}

/**
 * Whether a recall hit may be delivered on probation: a clean Rehearsal or Sleep candidate in the project or user scope whose
 * own term share clears `floor` ({@link PROBATION_SHARE_FLOOR}).
 */
export function probationEligible(hit: MemoryNoteHit, floor: number = PROBATION_SHARE_FLOOR): boolean {
  return (
    hit.status === "candidate" &&
    hit.generated !== undefined &&
    PROBATION_WRITERS.has(hit.generated.by) &&
    PROBATION_SCOPES.has(hit.level ?? "project") &&
    (hit.flags?.length ?? 0) === 0 &&
    (hit.harmful ?? 0) === 0 &&
    hit.reconsolidate !== true &&
    hit.validTo === undefined &&
    (hit.termShare ?? hitConfidence(hit)) >= floor &&
    scanScopedMemoryContent(hit.content).ok
  );
}

/**
 * Whether a recall hit goes to the session start's user lane: a verified (not candidate, not archived) preference or
 * procedure in the user scope, clean of flags, harmful evidence and reconsolidation marks, whose own term share clears
 * `floor`.
 */
export function userLaneEligible(hit: MemoryNoteHit, floor: number = PROBATION_SHARE_FLOOR): boolean {
  return (
    hit.status !== "candidate" &&
    hit.status !== "archived" &&
    hit.level === "user" &&
    USER_LANE_KINDS.has(hit.kind) &&
    (hit.flags?.length ?? 0) === 0 &&
    (hit.harmful ?? 0) === 0 &&
    hit.reconsolidate !== true &&
    hit.validTo === undefined &&
    (hit.termShare ?? hitConfidence(hit)) >= floor &&
    scanScopedMemoryContent(hit.content).ok
  );
}

/**
 * The opening turn's cue groups, in query order: keys (`key=` names, the items of a colon list, then backticked
 * spans that are not code or a path), then paths (file name, then its directory), then entities (capitalised words inside a sentence, identifiers with
 * digits, `-`, `_` or inner capitals). With no cue, the turn's longest content terms. Each group holds the surface
 * words of distinct lexical terms, so the store analyses them exactly as it analyses the notes.
 */
export function probationCueGroups(turn: string): string[][] {
  const text = turn.slice(0, 2_000);
  const keys: string[] = [];
  const paths: string[] = [];
  const entities: string[] = [];
  // The names the turn gives values to come first: a value template in backticks (`export default {...};`) is format,
  // and its words filled every group, so the fields themselves were never queried (gate M-T, 2026-12-05).
  for (const match of text.matchAll(/([\p{L}\p{N}_.-]+)\s*=/gu)) keys.push(match[1]!);
  for (const match of text.matchAll(/:\s*([^:.!?\n]+)/g)) {
    const items = match[1]!
      .split(/,|\band\b|\bor\b/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (items.length >= 2 && items.every((item) => item.split(/\s+/).length <= 3)) keys.push(...items);
  }
  for (const match of text.matchAll(/`([^`\n]{1,80})`/g))
    if (!/[{}()[\];<>"'/\\]/.test(match[1]!) && match[1]!.trim().split(/\s+/).length <= 3) keys.push(match[1]!);
  for (const match of text.matchAll(/(?:[\w@.-]+\/)+[\w@.-]+|\b[\w-]{2,}\.[a-z][a-z0-9]{0,4}\b/g)) {
    const segments = match[0].replace(/\.+$/, "").split("/").filter(Boolean);
    const file = segments.at(-1)!.replace(/\.[a-z][a-z0-9]{0,4}$/, "");
    paths.push(file, ...segments.slice(0, -1).reverse());
  }
  for (const sentence of text.split(/[.!?](?:\s+|$)|\n+/)) {
    const words = sentence.split(/\s+/).map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
    words.forEach((word, index) => {
      if (!word || word.includes("/")) return;
      const named = index > 0 && /^\p{Lu}/u.test(word);
      const identifier = /\p{N}|\p{Ll}\p{Lu}|[_-]/u.test(word) && /\p{L}/u.test(word);
      if (named || identifier) entities.push(word);
    });
  }
  const seen = new Set<string>();
  const words: string[] = [];
  const take = (word: string, minChars = 0) => {
    for (const raw of word.match(/[\p{L}\p{N}]+/gu) ?? []) {
      const [term] = analyzeLexical(raw);
      if (term === undefined || seen.has(term) || raw.length < minChars) continue;
      seen.add(term);
      words.push(raw.toLowerCase());
    }
  };
  for (const cue of [...keys, ...paths, ...entities]) take(cue);
  if (words.length === 0) {
    const content = (text.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= PROBATION_FALLBACK_MIN_CHARS);
    // Longest first, the turn's order on a tie: a long word is the rarer one.
    for (const word of content
      .map((value, index) => ({ value, index }))
      .sort((a, b) => b.value.length - a.value.length || a.index - b.index))
      take(word.value, PROBATION_FALLBACK_MIN_CHARS);
  }
  const groups: string[][] = [];
  for (let index = 0; index < words.length && groups.length < PROBATION_MAX_CUE_GROUPS; index += PROBATION_GROUP_TERMS)
    groups.push(words.slice(index, index + PROBATION_GROUP_TERMS));
  return groups;
}

/**
 * A session start's delivery: the unverified candidates (`block`, `candidateIds`) and the verified user-scope notes
 * (`userBlock`, `userIds`); either may be absent, never both.
 */
export interface FabricProbationDelivery {
  readonly block?: ContextBlock;
  readonly candidateIds: readonly string[];
  readonly userBlock?: ContextBlock;
  readonly userIds: readonly string[];
  readonly fresh: boolean;
}

export interface FabricProbation {
  /**
   * The session's probation block for the turn `turnKey`: built on the session's first turn (one query per cue
   * group, at most {@link PROBATION_MAX_CUE_GROUPS}), the same block again on a rebuild of that turn, and nothing after
   * it. `fresh` is true only when it was just built.
   */
  block(session: SessionContext, turnKey: string, query: string, signal?: AbortSignal): Promise<FabricProbationDelivery | undefined>;
  /**
   * What is left of this session's probation allowance (`maxNotes`, `budgetTokens`) after its candidates and any
   * candidate-procedure pointer lines (plan 220 Task 2) drew on it.
   */
  allowance(sessionId: string): { readonly notes: number; readonly tokens: number };
  /** Count one candidate-procedure pointer line of `tokens` against the allowance. */
  spend(sessionId: string, tokens: number): void;
  forget(sessionId: string): void;
}

/**
 * One lane's lines: round robin over the cue groups by rank (two cues each get their best note before one cue gets
 * two), at most `maxNotes`, inside `budgetTokens`.
 */
function renderLane(
  results: readonly (readonly MemoryNoteHit[])[],
  header: string,
  marker: string,
  options: ResolvedFabricProbationOptions,
): { content: string; ids: string[] } | undefined {
  const ranked: MemoryNoteHit[] = [];
  const taken = new Set<string>();
  for (let rank = 0; rank < PROBATION_QUERY_TOP_K; rank++)
    for (const hits of results) {
      const hit = hits[rank];
      if (hit !== undefined && !taken.has(hit.id)) {
        taken.add(hit.id);
        ranked.push(hit);
      }
    }
  const budget = options.budgetTokens * 4 - header.length - 1;
  const lines: string[] = [];
  const ids: string[] = [];
  let used = 0;
  for (const hit of ranked) {
    if (ids.length >= options.maxNotes) break;
    const head = `- [${hit.id}] (${marker}${hit.kind}) `;
    const room = budget - used - head.length - 1;
    if (room < 24) break;
    const text = hit.content.replace(/\s+/g, " ").trim();
    const line = head + (text.length <= room ? text : `${text.slice(0, room - 1)}…`);
    lines.push(line);
    ids.push(hit.id);
    used += line.length + 1;
  }
  return ids.length === 0 ? undefined : { content: [header, ...lines].join("\n"), ids };
}

export function createFabricProbation(
  recall: MemoryFabric["recall"],
  options: ResolvedFabricProbationOptions,
  floor: number = PROBATION_SHARE_FLOOR,
): FabricProbation {
  const sessions = new Map<string, { readonly key: string; readonly delivery?: FabricProbationDelivery }>();
  const pointers = new Map<string, { notes: number; tokens: number }>();
  return {
    allowance(sessionId) {
      const delivery = sessions.get(sessionId)?.delivery;
      const spent = pointers.get(sessionId) ?? { notes: 0, tokens: 0 };
      const notes = options.maxNotes - (delivery?.candidateIds.length ?? 0) - spent.notes;
      const tokens = options.budgetTokens - Number(delivery?.block?.metadata?.tokens ?? 0) - spent.tokens;
      return { notes: Math.max(0, notes), tokens: Math.max(0, tokens) };
    },
    spend(sessionId, tokens) {
      const spent = pointers.get(sessionId) ?? { notes: 0, tokens: 0 };
      pointers.set(sessionId, { notes: spent.notes + 1, tokens: spent.tokens + tokens });
    },
    async block(session, turnKey, query, signal) {
      const seen = sessions.get(session.id);
      if (seen !== undefined) return seen.key === turnKey && seen.delivery !== undefined ? { ...seen.delivery, fresh: false } : undefined;
      // Claim the session before the query: a concurrent build never delivers a second block.
      sessions.set(session.id, { key: turnKey });
      const groups = probationCueGroups(query);
      if (groups.length === 0) return undefined;
      const results: MemoryNoteHit[][] = [];
      const userResults: MemoryNoteHit[][] = [];
      for (const group of groups) {
        const result = await recall(group.join(" "), {
          kinds: PROBATION_KINDS,
          topK: PROBATION_QUERY_TOP_K,
          // The probation floor, not the recall default: a candidate between them would never reach eligibility.
          minSimilarity: floor,
          archiveSearch: false,
          ...(signal === undefined ? {} : { signal }),
        });
        // Eligibility reads each hit's confidence on its own group: one group clearing the floor delivers it.
        results.push(result.hits.filter((hit) => probationEligible(hit, floor)));
        userResults.push(result.hits.filter((hit) => userLaneEligible(hit, floor)));
      }
      const candidates = renderLane(results, PROBATION_HEADER, "unverified ", options);
      const user = renderLane(userResults, USER_LANE_HEADER, "", options);
      if (candidates === undefined && user === undefined) return undefined;
      const block = (title: string, source: string, lane: { content: string; ids: string[] }): ContextBlock => ({
        title,
        content: lane.content,
        metadata: { source, itemIds: lane.ids, tokens: Math.ceil(lane.content.length / 4), ...UNTRUSTED_ENVELOPE },
      });
      const delivery: FabricProbationDelivery = {
        ...(candidates === undefined ? {} : { block: block("Unverified memory", "fabric-probation", candidates) }),
        candidateIds: candidates?.ids ?? [],
        ...(user === undefined ? {} : { userBlock: block("User memory", "fabric-user-notes", user) }),
        userIds: user?.ids ?? [],
        fresh: true,
      };
      sessions.set(session.id, { key: turnKey, delivery });
      return delivery;
    },
    forget(sessionId) {
      sessions.delete(sessionId);
      pointers.delete(sessionId);
    },
  };
}

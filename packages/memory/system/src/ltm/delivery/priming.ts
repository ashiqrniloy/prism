/**
 * Priming (plan 220 Task 5, design §5.6.2): an activation state over long-term memory, not a store. One config section,
 * `ltm.delivery.priming`, holds every mechanism that brings memory to the agent before it asks:
 *
 * - `directory`, `rules`, `cues` and `inject`: the long-term memory index, the standing rules block, path cues and the
 *   passive tail. Their fields moved here unchanged (no alias); the old top-level keys fail with `priming_fields_moved`.
 * - `scope`: scope pre-activation. At episode start (a scope set, or the first context build of a session that has one)
 *   one lexical recall per cue group of the scope text (the probation cue groups: keys, paths, entities; at most three,
 *   so the floor reads a note's share of a short group, not of a whole task sentence) fills a `memory-priming` prefix
 *   block with up to `maxTokens` (400) of
 *   verified, unflagged semantic notes and procedures as `[id] text` lines, de-duplicated against the rules block. The
 *   block is pinned for the session epoch, like the rules block (I7): rebuilt only on a scope change, a compaction or a
 *   retraction. No model call.
 * - `exemplar` (opt-in): the best-matching verified successful `episode` from the same recall, as one pointer line. Its
 *   body is never inlined.
 *
 * The block's ids and the exemplar's id are the session's primed notes: every later recall in the session gives them
 * the `priming` activation term (plan 219.1), so they are lifted inside `ltm.retrieval.priorBand` and never past it (I13).
 * The recency prior stays the `retrieval` term. `priming: false` turns every mechanism off and the `priming` term to 0.
 */
import { resolveRedactor, type SecretRedactor } from "@arnilo/prism";
import { MemoryValidationError, redactJson } from "@arnilo/prism-memory-system/core";
import type { MemoryFabricInjectConfig } from "../config.js";
import { type MemoryFabricDirectoryConfig, type ResolvedFabricDirectoryOptions, resolveFabricDirectoryOptions } from "../directory.js";
import { isActiveNote } from "../lifecycle/index.js";
import { isGraduatedProcedure } from "../procedures.js";
import type { MemoryFabric, MemoryNoteHit, MemoryNoteKind } from "../types.js";
import { type MemoryFabricCuesConfig, type ResolvedFabricCuesOptions, resolveFabricCuesOptions } from "./cues.js";
import { probationCueGroups } from "./probation.js";
import { type MemoryFabricRulesConfig, type ResolvedFabricRulesOptions, resolveFabricRulesOptions } from "./rules.js";

export interface MemoryFabricPrimingScopeConfig {
  /** Tokens the scope pre-activation block may use (4 characters each). Default 400. */
  readonly maxTokens?: number;
}

/** `ltm.delivery.priming`: every priming mechanism under one section. */
export interface MemoryFabricPrimingConfig {
  /** The long-term memory index in the prompt prefix. Default on when `semantic` or `tools.root` is set. */
  readonly directory?: boolean | MemoryFabricDirectoryConfig;
  /**
   * Standing rules (plan 209 Task 3): a small always-loaded slice of verified rules in the prompt prefix, stable between
   * rebuilds, an editable `rules.md` per scope (markdown store), and opt-in confirmed capture of rules from user turns
   * (`capture: "confirm"`). Default on, capture off; `false` computes and shows nothing.
   */
  readonly rules?: false | MemoryFabricRulesConfig;
  /** Path cues: path-scoped notes shown once when a file tool touches a matching file. Default on. */
  readonly cues?: false | MemoryFabricCuesConfig;
  /** The passive tail: recall over the user turn, injected after the transcript. Default off. */
  readonly inject?: false | MemoryFabricInjectConfig;
  /**
   * Scope pre-activation: the `memory-priming` prefix block at episode start. Default off (gate M-4.1 row N5: no gain,
   * owner decision 2026-12-17-ltm-default-setup); `true` or an object turns it on, and so does `exemplar: true` when
   * `scope` is unset (the exemplar's line rides this block).
   */
  readonly scope?: boolean | MemoryFabricPrimingScopeConfig;
  /** Exemplar priming: one past successful episode for a similar scope, as a pointer line. Default `false`. */
  readonly exemplar?: boolean;
}

export interface ResolvedFabricPrimingOptions {
  /** `false` only when `ltm.delivery.priming` is `false`: every mechanism below is then off. */
  readonly enabled: boolean;
  readonly directory: false | ResolvedFabricDirectoryOptions;
  readonly rules: false | ResolvedFabricRulesOptions;
  readonly cues: false | ResolvedFabricCuesOptions;
  readonly inject: false | MemoryFabricInjectConfig;
  readonly scope: false | { readonly maxTokens: number };
  readonly exemplar: boolean;
}

export const DEFAULT_PRIMING_SCOPE_TOKENS = 400;
/** Hits the one scope recall asks for before the verified, unflagged and kind filters. */
export const PRIMING_QUERY_TOP_K = 24;
/** The unweighted share of the scope's terms a note must hold, as the passive tail's default floor. */
export const PRIMING_SHARE_FLOOR = 0.2;
/** The scope text the recall reads; a longer scope is cut, never sent whole. */
const PRIMING_SCOPE_CHARS = 2000;
/** Semantic notes and procedures: what the episode is about and how it is done. Episodes only as the exemplar. */
const PRIMING_KINDS: ReadonlySet<MemoryNoteKind> = new Set(["fact", "preference", "decision", "procedure"]);
const PRIMING_HEADER = "Primed for this episode's scope (verified notes; cite [id] when it helps):";

const OFF: ResolvedFabricPrimingOptions = Object.freeze({
  enabled: false,
  directory: false,
  rules: false,
  cues: false,
  inject: false,
  scope: false,
  exemplar: false,
});

function resolveInject(input: false | MemoryFabricInjectConfig | undefined): false | MemoryFabricInjectConfig {
  if (input === undefined || input === false) return false;
  if (input.cardExcerpt !== undefined && input.cardExcerpt !== "head" && input.cardExcerpt !== "query")
    throw new MemoryValidationError('delivery.priming.inject.cardExcerpt must be "head" or "query"');
  return input;
}

/** An unset `scope` is off, except under `exemplar: true`, whose pointer line rides the scope block. */
function resolveScope(
  input: boolean | MemoryFabricPrimingScopeConfig | undefined,
  exemplar: boolean,
): false | { readonly maxTokens: number } {
  if (input === false || (input === undefined && !exemplar)) return false;
  if (input === undefined) return { maxTokens: DEFAULT_PRIMING_SCOPE_TOKENS };
  const maxTokens = (input === true ? undefined : input.maxTokens) ?? DEFAULT_PRIMING_SCOPE_TOKENS;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
    throw new MemoryValidationError("delivery.priming.scope.maxTokens must be a positive integer");
  return { maxTokens };
}

/** Resolve `ltm.delivery.priming`; `directoryDefault` is whether the index is on when not named. */
export function resolveFabricPrimingOptions(
  input: false | MemoryFabricPrimingConfig | undefined,
  directoryDefault: boolean,
): ResolvedFabricPrimingOptions {
  if (input === false) return OFF;
  if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input)))
    throw new MemoryValidationError("delivery.priming must be false or an object");
  const config = input ?? {};
  if (config.exemplar !== undefined && typeof config.exemplar !== "boolean")
    throw new MemoryValidationError("delivery.priming.exemplar must be a boolean");
  return {
    enabled: true,
    inject: resolveInject(config.inject),
    directory: resolveFabricDirectoryOptions(config.directory, directoryDefault),
    // The rules block is on by default: it is the always-present tier, and it costs nothing after the first
    // cached turn. A store without `scanMetadata` turns it off at setup instead.
    rules: resolveFabricRulesOptions(config.rules, true),
    // Path cues are on by default: no model call, and a turn with no new touched path does no work.
    cues: resolveFabricCuesOptions(config.cues, true),
    scope: resolveScope(config.scope, config.exemplar === true),
    exemplar: config.exemplar === true,
  };
}

/** The keys that moved into `ltm.delivery.priming` (plan 220 Task 5). */
export const PRIMING_MOVED_FIELDS = ["directory", "rules", "cues", "inject"] as const;

/** A moved top-level field: a named error, so a host can tell a migration from a malformed config. */
export function primingFieldsMovedError(field: string): MemoryValidationError {
  return new MemoryValidationError(
    `priming_fields_moved: ltm.${field} moved to ltm.delivery.priming.${field} (plan 220 Task 5); move the value there unchanged`,
    "priming_fields_moved",
  );
}

/** The scope pre-activation block: rendered lines, the ids they show, and the exemplar's id when one was chosen. */
export interface FabricPrimingBlock {
  readonly content: string;
  readonly tokens: number;
  /** The notes whose text the block shows. */
  readonly itemIds: readonly string[];
  /** The exemplar episode the block points to, if any. */
  readonly exemplarId?: string;
}

export interface FabricPriming {
  /**
   * One recall over the scope text (no model call). `exclude` holds the ids the rules block already shows. Returns
   * nothing when no verified note qualifies; a recall fault returns nothing too, so the turn never fails on it.
   */
  block(scope: string, exclude: ReadonlySet<string>, signal?: AbortSignal): Promise<FabricPrimingBlock | undefined>;
}

/** Whether a hit may enter the block: verified (not a candidate), active, unflagged, deliverable. */
function primable(hit: MemoryNoteHit, asOfMs: number): boolean {
  return (
    isActiveNote(hit, { asOfMs }) &&
    (hit.flags?.length ?? 0) === 0 &&
    (hit.harmful ?? 0) === 0 &&
    hit.reconsolidate !== true &&
    !isGraduatedProcedure(hit.procedure)
  );
}

export function createFabricPriming(input: {
  readonly recall: MemoryFabric["recall"];
  readonly options: { readonly maxTokens: number };
  readonly exemplar: boolean;
  readonly redactor?: SecretRedactor;
}): FabricPriming {
  const redactor = resolveRedactor(input.redactor);
  const redact = (text: string): string => redactJson(text, redactor).replace(/\s+/g, " ").trim();
  return {
    async block(scope, exclude, signal) {
      const query = scope.slice(0, PRIMING_SCOPE_CHARS).trim();
      if (query.length === 0) return undefined;
      let hits: readonly MemoryNoteHit[];
      try {
        hits = await recallScope(input.recall, query, input.exemplar, signal === undefined ? {} : { signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        return undefined;
      }
      const asOfMs = Date.now();
      const lines: string[] = [];
      const itemIds: string[] = [];
      let tokens = Math.ceil((PRIMING_HEADER.length + 1) / 4);
      let exemplarId: string | undefined;
      let exemplarLine: string | undefined;
      for (const hit of hits) {
        if (!primable(hit, asOfMs) || exclude.has(hit.id)) continue;
        if ((hit.termShare ?? 1) < PRIMING_SHARE_FLOOR) continue;
        if (hit.kind === "episode") {
          // The best-ranked successful episode only; its body stays behind `memory.read`.
          if (!input.exemplar || exemplarId !== undefined || hit.episode?.outcome !== "done") continue;
          const title = redact(hit.episode.title);
          if (title.length === 0) continue;
          exemplarId = hit.id;
          exemplarLine = `[${hit.id}] episode ${title} — memory.read ${hit.id}`;
          continue;
        }
        if (!PRIMING_KINDS.has(hit.kind)) continue;
        const text = redact(hit.content);
        if (text.length === 0) continue;
        const line = `[${hit.id}] ${text}`;
        const cost = Math.ceil((line.length + 1) / 4);
        if (tokens + cost > input.options.maxTokens) continue;
        lines.push(line);
        itemIds.push(hit.id);
        tokens += cost;
      }
      if (exemplarLine !== undefined) {
        const cost = Math.ceil((exemplarLine.length + 1) / 4);
        if (tokens + cost <= input.options.maxTokens) {
          lines.push(exemplarLine);
          tokens += cost;
        } else exemplarId = undefined;
      }
      if (lines.length === 0) return undefined;
      const content = [PRIMING_HEADER, ...lines].join("\n");
      return {
        content,
        tokens: Math.ceil(content.length / 4),
        itemIds,
        ...(exemplarId === undefined ? {} : { exemplarId }),
      };
    },
  };
}

/**
 * The scope recall: lexical, the active store only, no archive query, one query per cue group of the scope (plan 220
 * Task 8: one query over a task sentence of ~25 terms never let a short note clear the share floor). Hits merge round
 * robin by rank across the groups (each group's best first), one per id, so every cue gets its best note.
 */
async function recallScope(
  recall: MemoryFabric["recall"],
  query: string,
  exemplar: boolean,
  options: { readonly signal?: AbortSignal },
): Promise<readonly MemoryNoteHit[]> {
  const groups = probationCueGroups(query);
  const lists: (readonly MemoryNoteHit[])[] = [];
  for (const group of groups.length > 0 ? groups.map((terms) => terms.join(" ")) : [query])
    lists.push(
      (
        await recall(group, {
          kinds: [...PRIMING_KINDS, ...(exemplar ? (["episode"] as const) : [])],
          topK: PRIMING_QUERY_TOP_K,
          minSimilarity: PRIMING_SHARE_FLOOR,
          archiveSearch: false,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      ).hits,
    );
  const seen = new Set<string>();
  const merged: MemoryNoteHit[] = [];
  for (let rank = 0; lists.some((list) => rank < list.length); rank += 1)
    for (const list of lists) {
      const hit = list[rank];
      if (hit === undefined || seen.has(hit.id)) continue;
      seen.add(hit.id);
      merged.push(hit);
    }
  return merged;
}

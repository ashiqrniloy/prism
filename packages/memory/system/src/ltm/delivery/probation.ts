/**
 * The probation channel (plan 219 Task 5, design §14): a candidate is never delivered passively except here, once per
 * session at episode start, so trust by use can start. At most `maxNotes` candidates whose relevance to the opening
 * turn clears the recall confidence floor, inside the untrusted envelope, marked `unverified`, within `budgetTokens`,
 * in the tail only: the cached prefix, the standing rules and the directory stay verified-only.
 *
 * Only candidates Rehearsal wrote in the project or user scope, that pass the trust scan, carry no flag, no harmful
 * evidence and no reconsolidation mark. One bounded query per session; no model call.
 */
import type { ContextBlock, SessionContext } from "@arnilo/prism";
import { MemoryValidationError, scanScopedMemoryContent } from "@arnilo/prism-memory-system/core";
import { UNTRUSTED_ENVELOPE } from "../context.js";
import { hitConfidence, RECALL_NO_MATCH_CONFIDENCE } from "../recall.js";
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
/** Hits the one probation query asks for before the filter. */
export const PROBATION_QUERY_TOP_K = 8;
/** The writers whose candidates may enter probation. Sleep (plan 222) joins when it writes. */
const PROBATION_WRITERS: ReadonlySet<string> = new Set(["rehearsal"]);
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

/** Whether a recall hit may be delivered on probation: a clean Rehearsal candidate in the project or user scope. */
export function probationEligible(hit: MemoryNoteHit): boolean {
  return (
    hit.status === "candidate" &&
    hit.generated !== undefined &&
    PROBATION_WRITERS.has(hit.generated.by) &&
    PROBATION_SCOPES.has(hit.level ?? "project") &&
    (hit.flags?.length ?? 0) === 0 &&
    (hit.harmful ?? 0) === 0 &&
    hit.reconsolidate !== true &&
    hit.validTo === undefined &&
    hitConfidence(hit) >= RECALL_NO_MATCH_CONFIDENCE &&
    scanScopedMemoryContent(hit.content).ok
  );
}

export interface FabricProbation {
  /**
   * The session's probation block for the turn `turnKey`: built on the session's first turn (one query), the same
   * block again on a rebuild of that turn, and nothing after it. `fresh` is true only when it was just built.
   */
  block(
    session: SessionContext,
    turnKey: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<{ readonly block: ContextBlock; readonly fresh: boolean } | undefined>;
  forget(sessionId: string): void;
}

export function createFabricProbation(recall: MemoryFabric["recall"], options: ResolvedFabricProbationOptions): FabricProbation {
  const sessions = new Map<string, { readonly key: string; readonly block?: ContextBlock }>();
  return {
    async block(session, turnKey, query, signal) {
      const seen = sessions.get(session.id);
      if (seen !== undefined) return seen.key === turnKey && seen.block !== undefined ? { block: seen.block, fresh: false } : undefined;
      // Claim the session before the query: a concurrent build never delivers a second block.
      sessions.set(session.id, { key: turnKey });
      if (!query.trim()) return undefined;
      const result = await recall(query.slice(0, 2_000), {
        kinds: PROBATION_KINDS,
        topK: PROBATION_QUERY_TOP_K,
        archiveSearch: false,
        ...(signal === undefined ? {} : { signal }),
      });
      const budget = options.budgetTokens * 4 - PROBATION_HEADER.length - 1;
      const lines: string[] = [];
      const ids: string[] = [];
      let used = 0;
      for (const hit of result.hits) {
        if (ids.length >= options.maxNotes) break;
        if (!probationEligible(hit)) continue;
        const head = `- [${hit.id}] (unverified ${hit.kind}) `;
        const room = budget - used - head.length - 1;
        if (room < 24) break;
        const text = hit.content.replace(/\s+/g, " ").trim();
        const line = head + (text.length <= room ? text : `${text.slice(0, room - 1)}…`);
        lines.push(line);
        ids.push(hit.id);
        used += line.length + 1;
      }
      if (ids.length === 0) return undefined;
      const content = [PROBATION_HEADER, ...lines].join("\n");
      const block: ContextBlock = {
        title: "Unverified memory",
        content,
        metadata: { source: "fabric-probation", itemIds: ids, tokens: Math.ceil(content.length / 4), ...UNTRUSTED_ENVELOPE },
      };
      sessions.set(session.id, { key: turnKey, block });
      return { block, fresh: true };
    },
    forget(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

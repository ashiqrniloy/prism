/**
 * Plan 219.2 Task 17: the counts behind plan 202 Task 13's pre-registered shared-entity condition
 * (cleanup-criteria `preRegistered.task13SharedEntity`): "failures where the gold evidence shares an entity with a hit
 * but no query term (counted from evidenceCounts and the term sets, no text)".
 *
 * Replay calls {@link sharedEntityCounts} with the question, the history's rounds, the gold round ids and the rounds
 * the answer recalled (the hits). The row keeps counts only; the gate reads them with `task13SharedEntityRow`
 * (`cleanup-campaign.mjs`). Fixed before any leg result.
 *
 * - Term set: the store's own analysis (`analyzeLexical`), so a "query term" is what recall would match on.
 * - Entity: a word the probation cue rule counts as one (`probationCueGroups`): capitalised inside a sentence, or an
 *   identifier with digits, `-`, `_` or inner capitals, analysed by `analyzeLexical`. Message text only (not the
 *   replay's `[date] User:` framing).
 * - Entities on more than half of the history's rounds (speaker names, the assistant's name) are dropped: they link
 *   every round to every other, as the read-time grouping's near-universal terms do.
 */
import { analyzeLexical } from "@arnilo/prism-memory-system/core";

export const SHARED_ENTITY_COUNT_VERSION = 1;
/** An entity on more than this share of the history's rounds names no particular subject. */
export const SHARED_ENTITY_MAX_ROUND_SHARE = 0.5;

const roundText = (round) => (round.messages ?? []).map((message) => String(message.text ?? "")).join("\n");

/** The entity terms of one text (see the module comment). */
export function entityTerms(text) {
  const terms = new Set();
  for (const sentence of String(text).split(/[.!?](?:\s+|$)|\n+/)) {
    const words = sentence.split(/\s+/).map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
    words.forEach((word, index) => {
      if (!word || word.includes("/")) return;
      const named = index > 0 && /^\p{Lu}/u.test(word);
      const identifier = /\p{N}|\p{Ll}\p{Lu}|[_-]/u.test(word) && /\p{L}/u.test(word);
      if (named || identifier) for (const term of analyzeLexical(word)) terms.add(term);
    });
  }
  return terms;
}

/**
 * Counts for one answered question. `rounds` is the causal history; `goldIds` the gold evidence round ids; `hitIds`
 * the round ids the answer recalled. Returns ids-free counts:
 * - `goldMissed`: gold rounds not among the hits;
 * - `goldMissedNotInQuery`: of those, rounds sharing no term with the query;
 * - `goldMissedSharedEntityNotInQuery`: of those, rounds sharing an entity with some hit (the Task 13 residual).
 */
export function sharedEntityCounts({ query, rounds, goldIds, hitIds }) {
  const hits = new Set(hitIds);
  const gold = [...new Set(goldIds)];
  const byId = new Map(rounds.map((round) => [round.id, round]));
  const entitiesOf = new Map(rounds.map((round) => [round.id, entityTerms(roundText(round))]));
  const frequency = new Map();
  for (const terms of entitiesOf.values()) for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const common = new Set([...frequency].filter(([, n]) => n > rounds.length * SHARED_ENTITY_MAX_ROUND_SHARE).map(([term]) => term));
  const specific = (id) => new Set([...(entitiesOf.get(id) ?? [])].filter((term) => !common.has(term)));
  const hitEntities = new Set([...hits].filter((id) => byId.has(id)).flatMap((id) => [...specific(id)]));
  const queryTerms = analyzeLexical(String(query ?? ""));
  const missed = gold.filter((id) => byId.has(id) && !hits.has(id));
  const notInQuery = missed.filter((id) => ![...analyzeLexical(roundText(byId.get(id)))].some((term) => queryTerms.has(term)));
  const shared = notInQuery.filter((id) => [...specific(id)].some((term) => hitEntities.has(term)));
  return {
    version: SHARED_ENTITY_COUNT_VERSION,
    goldRounds: gold.length,
    hitRounds: [...hits].filter((id) => byId.has(id)).length,
    goldMissed: missed.length,
    goldMissedNotInQuery: notInQuery.length,
    goldMissedSharedEntityNotInQuery: shared.length,
  };
}

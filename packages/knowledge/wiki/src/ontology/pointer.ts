/**
 * Passive delivery of the ontology (plan 207 Task 4; the wiki's own context block since plan 216 Task 3): a pointer,
 * never content.
 *
 * A concept is pulled by the agent (`wiki.read`), not pushed. The wiki's passive block carries at most one concept
 * per turn, and only when its subject is in play: a touched path falls inside its `appliesTo` globs, a whole
 * multi-token name appears in the turn's words, or a single-token name appears with at least one additional distinct
 * turn token overlapping the concept's claims/body. The line costs about fifteen tokens and carries no claim, so a
 * stale or wrong claim cannot be injected this way.
 */
import { analyzeLexical } from "@arnilo/prism-memory-system/core";
import { parseConceptBody } from "./codec.js";
import { globMatches } from "./types.js";

export interface PointerHit {
  readonly subject?: string;
  readonly title?: string;
  readonly aliases?: readonly string[];
  readonly appliesTo?: readonly string[];
  /** Concept body (concept grammar or plain text), used to verify claim-term overlap for 1-token names. */
  readonly body?: string;
  /** Pre-tokenized claim/body terms (takes precedence over `body` when provided). */
  readonly claimTerms?: ReadonlySet<string>;
  /** Item ids whose citations are stale; excluded when extracting claim terms from a concept body. */
  readonly stale?: readonly string[];
}

function extractClaimTerms(hit: PointerHit): ReadonlySet<string> {
  if (hit.claimTerms !== undefined) return hit.claimTerms;
  if (hit.body === undefined || hit.body.length === 0) return new Set();
  try {
    const doc = parseConceptBody(hit.body, { allowUncited: true });
    const stale = new Set(hit.stale ?? []);
    const terms = new Set<string>();
    for (const item of [...doc.claims, ...doc.questions, ...doc.contradictions]) {
      if (stale.has(item.id)) continue;
      for (const token of analyzeLexical(item.text)) terms.add(token);
    }
    return terms;
  } catch {
    return analyzeLexical(hit.body);
  }
}

/**
 * Whether a concept's subject is in play this turn: a touched path in its `appliesTo` globs, a whole multi-token name
 * in the turn's terms, or a single-token name paired with at least one additional distinct turn token overlapping the
 * concept's claims/body.
 */
export function conceptInPlay(hit: PointerHit, turnTerms: ReadonlySet<string>, touchedPaths: readonly string[]): boolean {
  if ((hit.appliesTo ?? []).some((glob) => touchedPaths.some((path) => globMatches(glob, path)))) return true;
  const names = [hit.subject?.replace(/[.-]+/g, " "), hit.title, ...(hit.aliases ?? [])];
  let claimTerms: ReadonlySet<string> | undefined;
  for (const name of names) {
    if (name === undefined) continue;
    const tokens = analyzeLexical(name);
    if (tokens.size === 0 || ![...tokens].every((token) => turnTerms.has(token))) continue;
    if (tokens.size >= 2) return true;
    const [only] = tokens;
    claimTerms ??= extractClaimTerms(hit);
    for (const token of turnTerms) {
      if (token !== only && claimTerms.has(token)) return true;
    }
  }
  return false;
}

/** The one pointer line a concept adds to the tail. */
export function conceptPointerLine(id: string, subject: string | undefined): string {
  return `- [${id}] concept ${subject ?? "?"} — wiki.read ${id}`;
}

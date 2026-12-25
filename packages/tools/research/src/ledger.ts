import { isRecord } from "@arnilo/prism/util";
import { redactUrl } from "./urls.js";

const MAX_TITLE = 200;
const MAX_DOC_ID = 256;

/** How a source reached the ledger. `search` is a listing (a search or a crawl) of pages the model has not read. */
export type LedgerVia = "search" | "fetch" | "rag";

export interface LedgerEntry {
  readonly id: string;
  readonly tool: string;
  /** Absent on entries written before this field existed; read as `fetch`. */
  readonly via?: LedgerVia;
  readonly toolCallId: string;
  readonly fetchedAt: string;
  readonly url?: string;
  readonly docId?: string;
  readonly title?: string;
}

export interface ResearchState {
  readonly next: number;
  readonly entries: readonly LedgerEntry[];
  readonly capped: boolean;
  readonly repairs: number;
  /** The run whose repairs `repairs` counts. A new run id starts the count again. */
  readonly repairsRunId?: string;
  readonly verdict: "pending" | "passed" | "failed";
  readonly unresolved: readonly string[];
}

export const EMPTY_STATE: ResearchState = {
  next: 1,
  entries: [],
  capped: false,
  repairs: 0,
  verdict: "pending",
  unresolved: [],
};

export interface SourceHit {
  readonly key: string;
  readonly url?: string;
  readonly docId?: string;
  readonly title?: string;
}

function titleOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > MAX_TITLE ? trimmed.slice(0, MAX_TITLE) : trimmed;
}

function docIdOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DOC_ID) return undefined;
  return trimmed;
}

function hitFromUrl(raw: unknown, title: unknown, redactQuery: readonly string[]): SourceHit | undefined {
  if (typeof raw !== "string") return undefined;
  const url = redactUrl(raw, redactQuery);
  if (url === undefined) return undefined;
  const storedTitle = titleOf(title);
  return { key: url, url, ...(storedTitle === undefined ? {} : { title: storedTitle }) };
}

function pushHit(out: SourceHit[], seen: Set<string>, hit: SourceHit | undefined): void {
  if (hit === undefined || seen.has(hit.key)) return;
  seen.add(hit.key);
  out.push(hit);
}

/** The tool that produced a source decides its kind. `web_crawl` gives a short excerpt per page, so it counts as a listing. */
export function viaOf(tool: string): LedgerVia {
  if (tool === "web_search" || tool === "web_crawl") return "search";
  if (tool === "rag_search") return "rag";
  return "fetch";
}

/** Search-only entries are citable unless `requireFetched` is set. */
export function isSearchOnly(entry: LedgerEntry): boolean {
  return entry.via === "search";
}

/** The pages of a `web_fetch` of several URLs, or of a `web_crawl`. */
function pagesOf(tool: string, value: Record<string, unknown>): readonly unknown[] | undefined {
  const pages = tool === "web_fetch" ? value.items : tool === "web_crawl" ? value.pages : undefined;
  return Array.isArray(pages) ? pages : undefined;
}

function ragSources(value: Record<string, unknown>): readonly SourceHit[] {
  const out: SourceHit[] = [];
  const seen = new Set<string>();
  for (const list of [value.hits, value.citations]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const docId = docIdOf(entry.sourceId) ?? docIdOf(entry.docId);
      if (docId === undefined) continue;
      pushHit(out, seen, { key: `doc:${docId}`, docId });
    }
  }
  return out;
}

/** Named fields only. Result bodies, snippets, and arguments are never read. */
export function sourcesIn(tool: string, value: unknown, redactQuery: readonly string[]): readonly SourceHit[] {
  if (!isRecord(value)) return [];
  const out: SourceHit[] = [];
  const seen = new Set<string>();
  if (tool === "web_search" && Array.isArray(value.results)) {
    for (const entry of value.results) {
      if (!isRecord(entry)) continue;
      pushHit(out, seen, hitFromUrl(entry.url, entry.title, redactQuery));
    }
    return out;
  }
  if (tool === "web_extract" && Array.isArray(value.urls)) {
    for (const entry of value.urls) pushHit(out, seen, hitFromUrl(entry, undefined, redactQuery));
    return out;
  }
  const pages = pagesOf(tool, value);
  if (pages !== undefined) {
    for (const entry of pages) {
      // A page that failed is not a source.
      if (isRecord(entry) && entry.error === undefined)
        pushHit(out, seen, hitFromUrl(entry.finalUrl ?? entry.url, entry.title, redactQuery));
    }
    return out;
  }
  if (tool === "rag_search") return ragSources(value);
  const urlHit = hitFromUrl(value.url, value.title, redactQuery);
  if (urlHit !== undefined) {
    pushHit(out, seen, urlHit);
    return out;
  }
  const docId = docIdOf(value.docId) ?? docIdOf(value.sourceId) ?? docIdOf(value.documentId);
  const title = titleOf(value.title);
  if (docId !== undefined) pushHit(out, seen, { key: `doc:${docId}`, docId, ...(title === undefined ? {} : { title }) });
  return out;
}

export function recordSources(
  state: ResearchState,
  hits: readonly SourceHit[],
  meta: { readonly tool: string; readonly toolCallId: string; readonly fetchedAt: string; readonly maxSources: number },
): { readonly state: ResearchState; readonly added: readonly LedgerEntry[]; readonly cappedNow: boolean } {
  if (hits.length === 0) return { state, added: [], cappedNow: false };
  const via = viaOf(meta.tool);
  const byKey = new Map<string, number>();
  for (const [index, entry] of state.entries.entries()) byKey.set(entry.url ?? `doc:${entry.docId ?? ""}`, index);
  const entries = [...state.entries];
  // `added` holds new entries and search hits now fetched; both get a ledger line.
  const added: LedgerEntry[] = [];
  let next = state.next;
  let cappedNow = false;
  for (const hit of hits) {
    const existing = byKey.get(hit.key);
    if (existing !== undefined) {
      const entry = entries[existing];
      if (entry !== undefined && isSearchOnly(entry) && via !== "search") {
        const upgraded: LedgerEntry = { ...entry, via, tool: meta.tool, toolCallId: meta.toolCallId, fetchedAt: meta.fetchedAt };
        entries[existing] = upgraded;
        added.push(upgraded);
      }
      continue;
    }
    if (state.capped || entries.length >= meta.maxSources) {
      cappedNow = !state.capped;
      continue;
    }
    const id = `S${next}`;
    next += 1;
    const entry: LedgerEntry = {
      id,
      tool: meta.tool,
      via,
      toolCallId: meta.toolCallId,
      fetchedAt: meta.fetchedAt,
      ...(hit.url === undefined ? {} : { url: hit.url }),
      ...(hit.docId === undefined ? {} : { docId: hit.docId }),
      ...(hit.title === undefined ? {} : { title: hit.title }),
    };
    entries.push(entry);
    added.push(entry);
    byKey.set(hit.key, entries.length - 1);
  }
  if (added.length === 0 && !cappedNow) return { state, added, cappedNow: false };
  return {
    state: { ...state, next, entries, capped: state.capped || cappedNow },
    added,
    cappedNow,
  };
}

export function ledgerLine(added: readonly LedgerEntry[]): string {
  return added.map((entry) => `ledger: ${entry.id}${isSearchOnly(entry) ? " (search result)" : ""}`).join("\n");
}

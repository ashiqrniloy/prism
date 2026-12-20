import type { JsonObject } from "@arnilo/prism";
import { analyzeLexicalTokens } from "./lexical.js";
import type { AssociationNeighbours, MemoryVectorRecord } from "./types.js";

/**
 * The association index (plan 219.1 Task 6, design §5.11 I15): a derived, disposable graph beside the lexical index.
 *
 * Each row is one undirected edge between a note (`n:<id>`) and another node:
 * - an entity or participant the note's writer named (`e:<analyzed terms>`, the one analyzer of I14);
 * - an id the note cites: an explicit `links` target, a `sourceEntryIds` entry or a lineage source (`n:<id>`). A cited
 *   id that is no long-term note (an STM record or session entry) is a hub: an episode and the notes written from the
 *   same records meet there, which is the episode's membership.
 *
 * It holds ids and analyzed entity terms only: no concept, claim, schema or text, so the ontology stays in the wiki.
 * Every store derives the rows with {@link associationNodes} when it writes the note, in the same transaction, and
 * drops a note's rows (and every edge naming it) in the same transaction as its delete. Dropping the whole index
 * changes ranking only.
 */

/** Bumped when {@link associationNodes} changes: a store whose index was built by another version rebuilds it. */
// 2: the lexical analyzer folds a final "e" (LEXICAL_ANALYZER_VERSION 2), so the term nodes change.
export const ASSOCIATION_INDEX_VERSION = 2;
/** Nodes one note contributes at most; cues are already capped, cited ids are not. */
export const MAX_ASSOCIATION_NODES_PER_NOTE = 128;

const NOTE_PREFIX = "n:";
const ENTITY_PREFIX = "e:";

/** The node of one note. */
export function noteAssociationNode(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

/** The note id a node names, or undefined for an entity node. */
export function associationNoteId(node: string): string | undefined {
  return node.startsWith(NOTE_PREFIX) ? node.slice(NOTE_PREFIX.length) : undefined;
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

/**
 * The nodes a note is joined to, in a stable order: entities and participants (analyzed, so "Alice's" and "alice"
 * meet), then explicit links, then cited source ids, then lineage sources. The note's own id is never one of them.
 */
export function associationNodes(record: Pick<MemoryVectorRecord, "id" | "metadata">): string[] {
  const fabric = object(record.metadata?.fabric);
  const out = new Set<string>();
  if (fabric !== undefined) {
    const cues = object(fabric.cues);
    for (const item of [...strings(cues?.entities), ...strings(cues?.participants)]) {
      const terms = analyzeLexicalTokens(item).join(" ");
      if (terms !== "") out.add(`${ENTITY_PREFIX}${terms}`);
    }
    const links = Array.isArray(fabric.links) ? fabric.links : [];
    for (const link of links) {
      const id = object(link)?.id;
      if (typeof id === "string" && id.length > 0) out.add(noteAssociationNode(id));
    }
    for (const id of strings(fabric.sourceEntryIds)) out.add(noteAssociationNode(id));
  }
  for (const id of strings(object(record.metadata?._lineage)?.sourceIds)) out.add(noteAssociationNode(id));
  out.delete(noteAssociationNode(record.id));
  return [...out].slice(0, MAX_ASSOCIATION_NODES_PER_NOTE);
}

/** One stored edge: the note that wrote it and the node it joins. */
export interface AssociationEdge {
  readonly id: string;
  readonly node: string;
}

/**
 * Neighbours of each asked node over a set of edges: a note node meets the nodes it wrote and the notes that wrote it;
 * any other node meets the notes that wrote it. `fan` is the node's whole degree; `neighbours` keeps the first
 * `perNode` in id order. The in-memory store answers with this; the SQL stores run the same rule in one statement.
 */
export function associationNeighbours(
  edges: Iterable<AssociationEdge>,
  nodes: readonly string[],
  perNode: number,
): AssociationNeighbours[] {
  const wanted = new Set(nodes);
  const found = new Map<string, Set<string>>();
  const add = (node: string, other: string): void => {
    if (!wanted.has(node)) return;
    let set = found.get(node);
    if (set === undefined) found.set(node, (set = new Set()));
    set.add(other);
  };
  for (const edge of edges) {
    const own = noteAssociationNode(edge.id);
    add(own, edge.node);
    add(edge.node, own);
  }
  return nodes.flatMap((node) => {
    const set = found.get(node);
    if (set === undefined) return [];
    return [{ node, fan: set.size, neighbours: [...set].sort().slice(0, perNode) }];
  });
}

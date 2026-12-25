import type { JsonValue } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { assertAccessConstraint, assertAccessGrants, assertAuthorizationTenant, grantAllows, sourceIdFromRecord } from "./acl.js";
import { type AssociationEdge, associationNeighbours, associationNodes, associationNoteId } from "./association.js";
import { rankDirectoryTags, resolveDirectoryAsOf, resolveDirectoryLimit, scanDirectory } from "./directory.js";
import { MemoryScopeError, MemoryValidationError } from "./errors.js";
import { type LexicalFields, lexicalFieldLength, lexicalFields, lexicalFieldTerms, lexicalQueryTerms } from "./lexical.js";
import { assertInvalidationBatch, assertShareGrant, HARD_LINEAGE_EDGES, recordBlocked } from "./lineage.js";
import {
  compareMemoryRecord,
  compareMemoryRecords,
  decodeMemoryCursor,
  decodeMetadataCursor,
  encodeMemoryCursor,
  encodeMetadataCursor,
} from "./pagination.js";
import { normalizeImportance } from "./scoring.js";
import type {
  MemoryInvalidationRecord,
  MemoryLexicalCandidate,
  MemoryLexicalMatch,
  MemoryScope,
  MemoryShareGrant,
  MemoryVectorHit,
  MemoryVectorMetadataPage,
  MemoryVectorOrder,
  MemoryVectorRecord,
  RagAccessConstraint,
  ScopeCounterKey,
  ScopeCounterStore,
  ScopeMarkKey,
  ScopeMarkStore,
  StoreDenial,
  StoreDenialReason,
  VectorDeleteFilter,
  VectorListResourcesQuery,
  VectorQuery,
  VectorScanMetadataQuery,
  VectorStore,
} from "./types.js";
import {
  assertFiniteVector,
  assertNotAborted,
  assertRecordEmbedding,
  assertSameScope,
  assertTextLimit,
  cosineSimilarity,
  encodeScopeMark,
  requireNonEmptyString,
  requireScope,
  scopeMarkArgs,
} from "./util.js";

const DEFAULT_MAX_ENTRY_TEXT_CHARS = 64_384;

export interface MemoryVectorStoreOptions {
  readonly maxEntryTextChars?: number;
  /** Answer association reads (plan 219.1 Task 6); default true. Edges are derived from the stored notes on read. */
  readonly associations?: boolean;
}

interface StoredGrant {
  principalIds: string[];
  groupIds: string[];
  accessVersion: number;
}

type SourceStore = VectorStore & {
  readonly authorization: "acl";
  getByIds: NonNullable<VectorStore["getByIds"]>;
  getByThread(scope: { tenantId: string; resourceId: string; threadId: string }): Promise<readonly MemoryVectorRecord[]>;
  listByThread: NonNullable<VectorStore["listByThread"]>;
  countByThread: NonNullable<VectorStore["countByThread"]>;
  countByKind: NonNullable<VectorStore["countByKind"]>;
  topTags: NonNullable<VectorStore["topTags"]>;
  getBySource(
    scope: { tenantId: string; resourceId: string; threadId: string },
    sourceId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly MemoryVectorRecord[]>;
  setSourceAccess: NonNullable<VectorStore["setSourceAccess"]>;
  checkSourceAccess: NonNullable<VectorStore["checkSourceAccess"]>;
  readonly lineage: "invalidation";
  invalidate: NonNullable<VectorStore["invalidate"]>;
  listInvalidated: NonNullable<VectorStore["listInvalidated"]>;
  clearInvalidation: NonNullable<VectorStore["clearInvalidation"]>;
  setShareGrant: NonNullable<VectorStore["setShareGrant"]>;
  getShareGrant: NonNullable<VectorStore["getShareGrant"]>;
  scanMetadata: NonNullable<VectorStore["scanMetadata"]>;
  listResources: NonNullable<VectorStore["listResources"]>;
  scopeCounter: ScopeCounterStore;
};

export function createMemoryVectorStore(options: MemoryVectorStoreOptions = {}): SourceStore & {
  scopeMarks: ScopeMarkStore;
  transaction<T>(operation: (store: SourceStore) => Promise<T>, transactionOptions?: { readonly signal?: AbortSignal }): Promise<T>;
} {
  const maxEntryTextChars = options.maxEntryTextChars ?? DEFAULT_MAX_ENTRY_TEXT_CHARS;
  const records = new Map<string, MemoryVectorRecord>();
  // Explicit generation pointer per exact scope; set by setCurrentGeneration (rollback/swap).
  const generationPointers = new Map<string, bigint | number>();
  const accessGrants = new Map<string, StoredGrant>();
  const invalidations = new Map<string, MemoryInvalidationRecord>();
  const shareGrants = new Map<string, MemoryShareGrant>();
  function recordKey(record: Pick<MemoryVectorRecord, "tenantId" | "resourceId" | "threadId" | "id">): string {
    return `${record.tenantId}\0${record.resourceId}\0${record.threadId}\0${record.id}`;
  }

  function maxPresentGeneration(
    target: Map<string, MemoryVectorRecord>,
    tenantId: string,
    resourceId: string,
    threadId: string,
  ): number | undefined {
    let max: number | undefined;
    for (const record of target.values()) {
      if (record.tenantId !== tenantId || record.resourceId !== resourceId || record.threadId !== threadId) continue;
      if (record.generation === undefined) continue;
      const value = Number(record.generation);
      if (max === undefined || value > max) max = value;
    }
    return max;
  }

  function requireValidGeneration(generation: bigint | number): void {
    if (
      !(
        (typeof generation === "number" && Number.isInteger(generation) && generation >= 0) ||
        (typeof generation === "bigint" && generation >= 0)
      )
    ) {
      throw new MemoryValidationError("generation must be a non-negative integer");
    }
  }

  function grantKey(tenantId: string, resourceId: string, threadId: string, sourceId: string): string {
    return `${tenantId}\u0000${resourceId}\u0000${threadId}\u0000${sourceId}`;
  }

  function invKey(tenantId: string, resourceId: string, threadId: string, id: string): string {
    return `${tenantId}\u0000${resourceId}\u0000${threadId}\u0000${id}`;
  }

  function shareKey(tenantId: string, parentThreadId: string, childThreadId: string): string {
    return `${tenantId}\u0000${parentThreadId}\u0000${childThreadId}`;
  }

  function scopeInvalidations(
    table: Map<string, MemoryInvalidationRecord>,
    tenantId: string,
    resourceId: string,
    threadId: string,
  ): Map<string, MemoryInvalidationRecord> {
    const prefix = `${tenantId}\u0000${resourceId}\u0000${threadId}\u0000`;
    const out = new Map<string, MemoryInvalidationRecord>();
    for (const [key, value] of table) if (key.startsWith(prefix)) out.set(value.id, value);
    return out;
  }

  function idsAllowed(ids: readonly string[] | undefined, id: string): boolean {
    if (!ids) return true;
    if (ids.length === 0) return false;
    if (ids.length > HARD_LINEAGE_EDGES) throw new MemoryValidationError(`query ids exceed hard cap ${HARD_LINEAGE_EDGES}`);
    return ids.includes(id);
  }

  function recordAllowed(
    record: MemoryVectorRecord,
    tenantId: string,
    resourceId: string,
    threadId: string,
    authorization: RagAccessConstraint | undefined,
    grants: Map<string, StoredGrant>,
  ): boolean {
    if (!authorization) return true;
    const sourceId = sourceIdFromRecord(record);
    if (!sourceId) return false;
    const grant = grants.get(grantKey(tenantId, resourceId, threadId, sourceId));
    return grant !== undefined && grantAllows(grant, authorization);
  }

  /**
   * Plan 102 Task 6: the store-level denial report. The reference store already sees every row, so it
   * classifies what its own ACL check refused by construction — `no_grant` when no grant covers this
   * principal, `version_mismatch` when one exists at another `accessVersion`. Rows without a
   * `_rag.sourceId` cannot be attributed to a source and are left out of the report.
   */
  function createDenialReporter(
    grants: Map<string, StoredGrant>,
    scope: { readonly tenantId: string; readonly resourceId: string; readonly threadId: string },
    authorization: RagAccessConstraint | undefined,
    onDenied: ((denials: readonly StoreDenial[]) => void) | undefined,
  ): { note(record: MemoryVectorRecord): void; flush(): void } | undefined {
    if (!authorization || !onDenied) return undefined;
    const denials = new Map<string, StoreDenialReason>();
    return {
      note(record: MemoryVectorRecord): void {
        const sourceId = sourceIdFromRecord(record);
        if (!sourceId || denials.has(sourceId)) return;
        const grant = grants.get(grantKey(scope.tenantId, scope.resourceId, scope.threadId, sourceId));
        const reason: StoreDenialReason =
          grant !== undefined && authorization.accessVersion !== undefined && grant.accessVersion !== authorization.accessVersion
            ? "version_mismatch"
            : "no_grant";
        denials.set(sourceId, reason);
      },
      flush(): void {
        onDenied(Object.freeze([...denials].map(([sourceId, reason]) => Object.freeze({ sourceId, reason }))));
      },
    };
  }

  function createStore(
    target: Map<string, MemoryVectorRecord>,
    pointers: Map<string, bigint | number>,
    grants: Map<string, StoredGrant>,
    invTable: Map<string, MemoryInvalidationRecord>,
    shares: Map<string, MemoryShareGrant>,
    counters: Map<string, number>,
    /** Deleted note ids per thread scope: an edge naming one is dropped, as the SQL stores delete it (I15). */
    forgotten: Set<string>,
  ): SourceStore {
    /** The change sequence (plan 221 Task 2): one tick per write call per resource. */
    function bumpChanges(resources: Iterable<readonly [string, string]>): void {
      const seen = new Set<string>();
      for (const [tenantId, resourceId] of resources) {
        const key = counterKey({ tenantId, resourceId, name: "changes" });
        if (seen.has(key)) continue;
        seen.add(key);
        counters.set(key, (counters.get(key) ?? 0) + 1);
      }
    }
    function inThread(scope: Required<MemoryScope>): MemoryVectorRecord[] {
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      return [...target.values()].filter(
        (record) =>
          record.tenantId === required.tenantId && record.resourceId === required.resourceId && record.threadId === required.threadId,
      );
    }
    function directoryInvalidations(scope: Required<MemoryScope>) {
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      return scopeInvalidations(invTable, required.tenantId, required.resourceId, required.threadId);
    }
    return {
      authorization: "acl",
      lineage: "invalidation",
      async upsert(input, upsertOptions = {}) {
        assertNotAborted(upsertOptions.signal);
        for (const record of input) {
          requireScope(record, true);
          requireNonEmptyString(record.id, "id");
          assertTextLimit(record.text, maxEntryTextChars, "vector text");
          assertRecordEmbedding(record);
          if (!Number.isInteger(record.sequence)) throw new MemoryValidationError("sequence must be an integer");
          if (record.generation !== undefined) requireValidGeneration(record.generation);
          const importance = normalizeImportance(record.importance);
          if (
            record.embedderId !== undefined &&
            (typeof record.embedderId !== "string" || record.embedderId.length === 0 || record.embedderId.length > 256)
          ) {
            throw new MemoryValidationError("embedderId must be a non-empty string of at most 256 characters");
          }
          forgotten.delete(recordKey(record));
          target.set(
            recordKey(record),
            Object.freeze({ ...record, embedding: [...record.embedding], ...(importance !== undefined ? { importance } : {}) }),
          );
        }
        bumpChanges(input.map((record) => [record.tenantId, record.resourceId] as const));
      },

      async query(query: VectorQuery) {
        assertNotAborted(query.signal);
        const scope = requireScope(query, true) as Required<typeof query>;
        // An embedding-less (lexical-only) memory has no vector leg.
        if (query.embedding.length === 0) return [];
        assertFiniteVector(query.embedding, "query embedding");
        const scopeKey = `${scope.tenantId}\0${scope.resourceId}\0${scope.threadId}`;
        // # ponytail: memory adapter derives current from max present unless explicitly pointed (rollback); durable adapter keeps a real pointer table
        const current = pointers.get(scopeKey) ?? maxPresentGeneration(target, scope.tenantId, scope.resourceId, scope.threadId);
        const currentValue = current === undefined ? undefined : Number(current);
        const authorization = query.authorization ? assertAccessConstraint(query.authorization) : undefined;
        if (authorization) assertAuthorizationTenant(authorization, scope.tenantId);
        const blocked = scopeInvalidations(invTable, scope.tenantId, scope.resourceId, scope.threadId);
        const denied = createDenialReporter(grants, scope, authorization, query.onDeniedSources);
        const hits: MemoryVectorHit[] = [];
        for (const record of target.values()) {
          if (record.tenantId !== scope.tenantId || record.resourceId !== scope.resourceId || record.threadId !== scope.threadId) continue;
          if (record.embedding.length !== query.embedding.length) continue;
          // Generation visibility: legacy rows stay retrievable; generated rows only at the current generation.
          if (currentValue !== undefined && record.generation !== undefined && Number(record.generation) !== currentValue) continue;
          if (!idsAllowed(query.ids, record.id)) continue;
          if (recordBlocked(record, blocked)) continue;
          if (!recordAllowed(record, scope.tenantId, scope.resourceId, scope.threadId, authorization, grants)) {
            denied?.note(record);
            continue;
          }
          hits.push({ ...record, score: cosineSimilarity(query.embedding, record.embedding) });
        }
        denied?.flush();
        hits.sort((a, b) => b.score - a.score || a.sequence - b.sequence || a.id.localeCompare(b.id));
        return hits.slice(0, query.topK);
      },

      async delete(filter: VectorDeleteFilter, deleteOptions = {}) {
        assertNotAborted(deleteOptions.signal);
        const scope = requireScope(filter);
        let removed = 0;
        for (const [key, record] of target) {
          if (record.tenantId !== scope.tenantId || record.resourceId !== scope.resourceId) continue;
          if (scope.threadId !== undefined && record.threadId !== scope.threadId) continue;
          if (filter.ids && !filter.ids.includes(record.id)) continue;
          assertSameScope(scope, record, "vector delete");
          target.delete(key);
          forgotten.add(key);
          removed += 1;
        }
        if (removed > 0) bumpChanges([[scope.tenantId, scope.resourceId]]);
        return removed;
      },

      async getByIds(scope, ids, options = {}) {
        assertNotAborted(options.signal);
        const required = requireScope(scope, true);
        const selected = new Set(ids);
        return sorted(
          [...target.values()].filter(
            (record) =>
              selected.has(record.id) &&
              record.tenantId === required.tenantId &&
              record.resourceId === required.resourceId &&
              record.threadId === required.threadId,
          ),
        );
      },

      async getByThread(scope) {
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        return sorted(
          [...target.values()].filter(
            (record) =>
              record.tenantId === required.tenantId && record.resourceId === required.resourceId && record.threadId === required.threadId,
          ),
        );
      },

      async listByThread(query) {
        assertNotAborted(query.signal);
        const required = requireScope(query, true) as Required<MemoryVectorRecord>;
        if (!Number.isInteger(query.limit) || query.limit < 1)
          throw new MemoryValidationError("memory page limit must be a positive integer");
        const order: MemoryVectorOrder = query.order ?? "sequence";
        const cursor = decodeMemoryCursor(query.cursor, order);
        const candidates = [...target.values()]
          .filter(
            (record) =>
              record.tenantId === required.tenantId && record.resourceId === required.resourceId && record.threadId === required.threadId,
          )
          .filter((record) => compareMemoryRecord(record, cursor, order) > 0)
          .sort((a, b) => compareMemoryRecords(a, b, order));
        const page = candidates.slice(0, query.limit);
        const last = page.at(-1);
        return {
          records: Object.freeze(page),
          ...(last && candidates.length > page.length ? { nextCursor: encodeMemoryCursor(last, order) } : {}),
        };
      },

      async countByThread(scope, countOptions = {}) {
        assertNotAborted(countOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        let count = 0;
        for (const record of target.values()) {
          if (record.tenantId === required.tenantId && record.resourceId === required.resourceId && record.threadId === required.threadId)
            count += 1;
        }
        return count;
      },

      async countByKind(scope, query = {}) {
        assertNotAborted(query.signal);
        return scanDirectory(inThread(scope), directoryInvalidations(scope), resolveDirectoryAsOf(query.asOf)).counts;
      },

      async topTags(scope, query = {}) {
        assertNotAborted(query.signal);
        const limit = resolveDirectoryLimit(query.limit);
        return rankDirectoryTags(
          scanDirectory(inThread(scope), directoryInvalidations(scope), resolveDirectoryAsOf(query.asOf)).tags,
          limit,
        );
      },

      async getBySource(scope, sourceId, sourceOptions = {}) {
        assertNotAborted(sourceOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        requireNonEmptyString(sourceId, "sourceId");
        return sorted(
          [...target.values()].filter(
            (record) =>
              record.tenantId === required.tenantId &&
              record.resourceId === required.resourceId &&
              record.threadId === required.threadId &&
              sourceIdFromRecord(record) === sourceId,
          ),
        );
      },

      lexicalModes: ["fts", "bm25"],

      async lexicalQuery(lexicalQuery) {
        assertNotAborted(lexicalQuery.signal);
        const required = requireScope(lexicalQuery, true) as Required<MemoryVectorRecord>;
        const terms = lexicalQueryTerms(lexicalQuery.terms);
        if (terms.length === 0) return [];
        const authorization = lexicalQuery.authorization ? assertAccessConstraint(lexicalQuery.authorization) : undefined;
        if (authorization) assertAuthorizationTenant(authorization, required.tenantId);
        const scopeKey = `${required.tenantId}\0${required.resourceId}\0${required.threadId}`;
        const current = pointers.get(scopeKey) ?? maxPresentGeneration(target, required.tenantId, required.resourceId, required.threadId);
        const blocked = scopeInvalidations(invTable, required.tenantId, required.resourceId, required.threadId);
        const denied = createDenialReporter(grants, required, authorization, lexicalQuery.onDeniedSources);
        const matched: MemoryLexicalCandidate[] = [];
        for (const record of target.values()) {
          if (record.tenantId !== required.tenantId || record.resourceId !== required.resourceId || record.threadId !== required.threadId) {
            continue;
          }
          // Generation visibility, as in the vector leg and the durable stores.
          if (current !== undefined && record.generation !== undefined && Number(record.generation) !== Number(current)) continue;
          if (!idsAllowed(lexicalQuery.ids, record.id)) continue;
          if (recordBlocked(record, blocked)) continue;
          const fields = fieldsOf(record);
          const present = lexicalFieldTerms(fields);
          if (!(lexicalQuery.skipMatch && lexicalQuery.ids) && !terms.some((term) => present.has(term))) continue;
          if (!recordAllowed(record, required.tenantId, required.resourceId, required.threadId, authorization, grants)) {
            denied?.note(record);
            continue;
          }
          matched.push({ ...record, score: 0, fields });
        }
        denied?.flush();
        return matched;
      },

      async lexicalMatch(lexicalQuery) {
        assertNotAborted(lexicalQuery.signal);
        const required = requireScope(lexicalQuery, true) as Required<MemoryVectorRecord>;
        const terms = lexicalQueryTerms(lexicalQuery.terms);
        if (terms.length === 0) return [];
        // Ids and fields only; `queryLexical` reads the returned records through `lexicalQuery`, which applies visibility.
        const matched: MemoryLexicalMatch[] = [];
        for (const record of target.values()) {
          if (record.tenantId !== required.tenantId || record.resourceId !== required.resourceId || record.threadId !== required.threadId) {
            continue;
          }
          if (!idsAllowed(lexicalQuery.ids, record.id)) continue;
          const fields = fieldsOf(record);
          const present = lexicalFieldTerms(fields);
          if (terms.some((term) => present.has(term))) matched.push({ id: record.id, fields });
        }
        return matched;
      },

      async associations(query) {
        assertNotAborted(query.signal);
        const required = requireScope(query, true) as Required<MemoryVectorRecord>;
        if (!Number.isSafeInteger(query.perNode) || query.perNode < 1)
          throw new MemoryValidationError("association perNode must be a positive integer");
        if (options.associations === false) return [];
        // Derived on read from the notes themselves, so a deleted note leaves no edge behind.
        const edges: AssociationEdge[] = [];
        for (const record of target.values()) {
          if (record.tenantId !== required.tenantId || record.resourceId !== required.resourceId || record.threadId !== required.threadId)
            continue;
          for (const node of associationNodes(record)) {
            const cited = associationNoteId(node);
            if (cited === undefined || !forgotten.has(recordKey({ ...record, id: cited }))) edges.push({ id: record.id, node });
          }
        }
        return associationNeighbours(edges, [...new Set(query.nodes)], query.perNode);
      },

      async rebuildAssociations(rebuildOptions = {}) {
        assertNotAborted(rebuildOptions.signal);
        if (options.associations === false) return 0;
        let edges = 0;
        for (const record of target.values()) edges += associationNodes(record).length;
        return edges;
      },

      async lexicalStats(scope, terms, statsOptions = {}) {
        assertNotAborted(statsOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        const wanted = lexicalQueryTerms(terms);
        const df: Record<string, number> = Object.fromEntries(wanted.map((term) => [term, 0]));
        const length = { body: 0, keys: 0, cues: 0 };
        let n = 0;
        for (const record of target.values()) {
          if (record.tenantId !== required.tenantId || record.resourceId !== required.resourceId || record.threadId !== required.threadId) {
            continue;
          }
          const fields = fieldsOf(record);
          n += 1;
          length.body += lexicalFieldLength(fields.body);
          length.keys += lexicalFieldLength(fields.keys);
          length.cues += lexicalFieldLength(fields.cues);
          const present = lexicalFieldTerms(fields);
          for (const term of wanted) if (present.has(term)) df[term] = (df[term] ?? 0) + 1;
        }
        return { n, length, df };
      },

      async getCurrentGeneration(scope) {
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        const key = `${required.tenantId}\0${required.resourceId}\0${required.threadId}`;
        return pointers.get(key) ?? maxPresentGeneration(target, required.tenantId, required.resourceId, required.threadId);
      },

      async setCurrentGeneration(scope, generation) {
        requireValidGeneration(generation);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        pointers.set(`${required.tenantId}\0${required.resourceId}\0${required.threadId}`, generation);
      },

      async setSourceAccess(scope, input, accessOptions = {}) {
        assertNotAborted(accessOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        for (const grant of assertAccessGrants(input)) {
          grants.set(grantKey(required.tenantId, required.resourceId, required.threadId, grant.sourceId), {
            principalIds: [...(grant.principalIds ?? [])],
            groupIds: [...(grant.groupIds ?? [])],
            accessVersion: grant.accessVersion,
          });
        }
      },

      async checkSourceAccess(scope, sourceId, authorization, accessOptions = {}) {
        assertNotAborted(accessOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        requireNonEmptyString(sourceId, "sourceId");
        const auth = assertAccessConstraint(authorization);
        assertAuthorizationTenant(auth, required.tenantId);
        const grant = grants.get(grantKey(required.tenantId, required.resourceId, required.threadId, sourceId));
        return grant !== undefined && grantAllows(grant, auth);
      },

      async invalidate(scope, entries, invalidateOptions = {}) {
        assertNotAborted(invalidateOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        for (const entry of assertInvalidationBatch(entries)) {
          const key = invKey(required.tenantId, required.resourceId, required.threadId, entry.id);
          const prior = invTable.get(key);
          const hold = prior?.hold === true || entry.hold === true || entry.reason === "legal_hold";
          const reason = prior?.hold === true || prior?.reason === "legal_hold" ? prior.reason : entry.reason;
          invTable.set(key, Object.freeze({ ...entry, reason, ...(hold ? { hold: true } : {}) }));
        }
        if (entries.length > 0) bumpChanges([[required.tenantId, required.resourceId]]);
      },

      async listInvalidated(scope, listOptions = {}) {
        assertNotAborted(listOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        return Object.freeze([...scopeInvalidations(invTable, required.tenantId, required.resourceId, required.threadId).values()]);
      },

      async clearInvalidation(scope, ids, clearOptions = {}) {
        assertNotAborted(clearOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        for (const id of ids) {
          const key = invKey(required.tenantId, required.resourceId, required.threadId, id);
          const prior = invTable.get(key);
          if (!prior || prior.hold === true || prior.reason === "legal_hold") continue;
          invTable.delete(key);
        }
        if (ids.length > 0) bumpChanges([[required.tenantId, required.resourceId]]);
      },

      async setShareGrant(scope, input, shareOptions = {}) {
        assertNotAborted(shareOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        const grant = assertShareGrant({ ...input, tenantId: required.tenantId, parentThreadId: required.threadId });
        const key = shareKey(grant.tenantId, grant.parentThreadId, grant.childThreadId);
        if (grant.sourceIds.length === 0) shares.delete(key);
        else shares.set(key, grant);
      },

      async getShareGrant(scope, childThreadId, shareOptions = {}) {
        assertNotAborted(shareOptions.signal);
        const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
        return shares.get(shareKey(required.tenantId, required.threadId, requireNonEmptyString(childThreadId, "childThreadId")));
      },

      async scanMetadata(query: VectorScanMetadataQuery) {
        assertNotAborted(query.signal);
        const { tenantId, resourceId } = requireScanScope(query);
        const cursor = decodeMetadataCursor(query.cursor);
        const matches = [...target.values()]
          .filter(
            (record) =>
              record.tenantId === tenantId &&
              record.resourceId === resourceId &&
              record.consent?.visible === true &&
              !recordBlocked(record, scopeInvalidations(invTable, record.tenantId, record.resourceId, record.threadId)) &&
              (cursor === undefined || record.threadId > cursor.threadId || (record.threadId === cursor.threadId && record.id > cursor.id)),
          )
          .sort((a, b) => a.threadId.localeCompare(b.threadId) || a.id.localeCompare(b.id));
        const page = matches.slice(0, query.limit);
        const last = page.at(-1);
        return Object.freeze({
          rows: Object.freeze(
            page.map((record) =>
              Object.freeze({
                id: record.id,
                ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
                createdAt: record.createdAt,
                ...(record.lastAccessedAt === undefined ? {} : { lastAccessedAt: record.lastAccessedAt }),
              }),
            ),
          ),
          ...(last && matches.length > page.length ? { nextCursor: encodeMetadataCursor({ threadId: last.threadId, id: last.id }) } : {}),
        }) satisfies MemoryVectorMetadataPage;
      },

      async listResources(query: VectorListResourcesQuery) {
        assertNotAborted(query.signal);
        requireNonEmptyString(query.tenantId, "tenantId");
        const prefix = query.prefix ?? "";
        const found = new Set<string>();
        for (const record of target.values()) {
          if (record.tenantId !== query.tenantId) continue;
          if (prefix.length > 0 && !record.resourceId.startsWith(prefix)) continue;
          found.add(record.resourceId);
        }
        return Object.freeze([...found].sort());
      },

      scopeCounter: {
        async get(key: ScopeCounterKey, counterOptions = {}) {
          assertNotAborted(counterOptions.signal);
          return counters.get(counterKey(key)) ?? 0;
        },
        async increment(key: ScopeCounterKey, counterOptions = {}) {
          assertNotAborted(counterOptions.signal);
          if (key.name === "changes") throw new MemoryValidationError("the changes counter is advanced by the store's writes only");
          const next = (counters.get(counterKey(key)) ?? 0) + 1;
          counters.set(counterKey(key), next);
          return next;
        },
      },
    };
  }

  const counters = new Map<string, number>();
  const forgotten = new Set<string>();
  const store = createStore(records, generationPointers, accessGrants, invalidations, shareGrants, counters, forgotten);
  // Marks are not transactional: a mark is Sleep's cursor, set after the writes it records have committed.
  const marks = new Map<string, string>();
  /** Transactions run one at a time: each works on a copy, so two at once would each miss what the other wrote. */
  let tail: Promise<unknown> = Promise.resolve();
  return {
    ...store,
    scopeMarks: {
      async get(key: ScopeMarkKey, markOptions = {}) {
        assertNotAborted(markOptions.signal);
        const text = marks.get(scopeMarkArgs(key).join("\u0000"));
        return text === undefined ? undefined : (JSON.parse(text) as JsonValue);
      },
      async set(key: ScopeMarkKey, value: JsonValue, markOptions = {}) {
        assertNotAborted(markOptions.signal);
        marks.set(scopeMarkArgs(key).join("\u0000"), encodeScopeMark(value));
      },
    },
    transaction(operation, transactionOptions = {}) {
      const run = tail.then(async () => {
        assertNotAborted(transactionOptions.signal);
        const live: StoreTables = { records, generationPointers, accessGrants, invalidations, shareGrants };
        const before = copyTables(live);
        const staged = copyTables(live);
        const countersBefore = new Map(counters);
        const stagedCounters = new Map(counters);
        const forgottenBefore = new Set(forgotten);
        const stagedForgotten = new Set(forgotten);
        const result = await operation(
          createStore(
            staged.records,
            staged.generationPointers,
            staged.accessGrants,
            staged.invalidations,
            staged.shareGrants,
            stagedCounters,
            stagedForgotten,
          ),
        );
        assertNotAborted(transactionOptions.signal);
        commitChanges(records, before.records, staged.records);
        commitChanges(generationPointers, before.generationPointers, staged.generationPointers);
        commitChanges(accessGrants, before.accessGrants, staged.accessGrants);
        commitChanges(invalidations, before.invalidations, staged.invalidations);
        commitChanges(shareGrants, before.shareGrants, staged.shareGrants);
        for (const [key, count] of stagedCounters) {
          const added = count - (countersBefore.get(key) ?? 0);
          if (added !== 0) counters.set(key, (counters.get(key) ?? 0) + added);
        }
        for (const key of forgottenBefore) if (!stagedForgotten.has(key)) forgotten.delete(key);
        for (const key of stagedForgotten) if (!forgottenBefore.has(key)) forgotten.add(key);
        return result;
      });
      tail = run.catch(ignore("the caller awaits run itself; the queue only needs it settled"));
      return run;
    },
  };
}

interface StoreTables {
  readonly records: Map<string, MemoryVectorRecord>;
  readonly generationPointers: Map<string, bigint | number>;
  readonly accessGrants: Map<string, StoredGrant>;
  readonly invalidations: Map<string, MemoryInvalidationRecord>;
  readonly shareGrants: Map<string, MemoryShareGrant>;
}

/** The values are never changed in place, so copying the maps is enough. */
function copyTables(tables: StoreTables): StoreTables {
  return {
    records: new Map(tables.records),
    generationPointers: new Map(tables.generationPointers),
    accessGrants: new Map(tables.accessGrants),
    invalidations: new Map(tables.invalidations),
    shareGrants: new Map(tables.shareGrants),
  };
}

/** Applies what a transaction changed, so a write made to `live` while it ran is kept. */
function commitChanges<V>(live: Map<string, V>, before: ReadonlyMap<string, V>, staged: ReadonlyMap<string, V>): void {
  for (const key of before.keys()) if (!staged.has(key)) live.delete(key);
  for (const [key, value] of staged) if (!before.has(key) || before.get(key) !== value) live.set(key, value);
}

function requireScanScope(query: VectorScanMetadataQuery): { readonly tenantId: string; readonly resourceId: string } {
  if (!Number.isInteger(query.limit) || query.limit < 1) throw new MemoryValidationError("scan limit must be a positive integer");
  return {
    tenantId: requireNonEmptyString(query.scope?.tenantId, "tenantId"),
    resourceId: requireNonEmptyString(query.scope?.resourceId, "resourceId"),
  };
}

function counterKey(key: ScopeCounterKey): string {
  if (key.name !== "sessions" && key.name !== "changes") throw new MemoryValidationError("unknown scope counter name");
  return `${requireNonEmptyString(key.tenantId, "tenantId")}\u0000${requireNonEmptyString(key.resourceId, "resourceId")}\u0000${key.name}`;
}

// Records are frozen and replaced on every write, so a record's analyzed fields are computed once.
const FIELD_CACHE = new WeakMap<MemoryVectorRecord, LexicalFields>();
function fieldsOf(record: MemoryVectorRecord): LexicalFields {
  let fields = FIELD_CACHE.get(record);
  if (fields === undefined) {
    fields = lexicalFields(record);
    FIELD_CACHE.set(record, fields);
  }
  return fields;
}

function sorted(records: readonly MemoryVectorRecord[]): readonly MemoryVectorRecord[] {
  return Object.freeze([...records].sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id)));
}

export function selectAdjacentRecords(
  threadRecords: readonly MemoryVectorRecord[],
  hits: readonly MemoryVectorHit[],
  messageRange: number,
): MemoryVectorRecord[] {
  if (messageRange <= 0 || hits.length === 0) return [];
  const byId = new Map(threadRecords.map((record) => [record.id, record]));
  const selected = new Map<string, MemoryVectorRecord>();
  for (const hit of hits) {
    for (const record of threadRecords) {
      if (Math.abs(record.sequence - hit.sequence) <= messageRange) {
        if (!byId.has(record.id)) throw new MemoryScopeError("adjacent record missing from thread");
        selected.set(record.id, record);
      }
    }
  }
  for (const hit of hits) selected.delete(hit.id);
  return [...selected.values()].sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
}

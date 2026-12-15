import type { KeyObject } from "node:crypto";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import { PolicyError } from "./errors.js";

/**
 * Default batch bounds and the chain digest. The host sets `maxRecords` / `maxBytes` per `exportNext`, the
 * SIEM retry queue on `createAuditExporter`, and the verifier's bounds on `verifyAuditBatch`; its value is the cap.
 */
export const AUDIT_EXPORT_LIMITS = {
  maxRecordsPerBatch: 1_000,
  maxBytesPerBatch: 10 * 1024 * 1024,
  maxPendingSiemBatches: 8,
  digestAlgorithm: "sha256",
  digestLength: 64,
} as const;

const GENESIS_DIGEST = "0".repeat(AUDIT_EXPORT_LIMITS.digestLength);

export class AuditExportError extends PolicyError {
  constructor(message: string, code = "ERR_PRISM_POLICY_AUDIT") {
    super(message, code);
    this.name = "AuditExportError";
  }
}

/** Host-owned signer — Prism never accepts raw private keys. */
export interface AuditSigner {
  /** Node crypto verify algorithm used to check signatures (default "sha256"). */
  readonly algorithm?: string;
  /** Key identifier recorded in the artifact so rotation is observable. */
  readonly keyId?: string;
  sign(bytes: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

export type AuditPublicKey = string | KeyObject;

export interface AuditRedaction {
  readonly path: string;
  readonly reason: string;
}

/**
 * Host-owned classification/redaction policy. Applied to each record before
 * hashing so the verifier sees exactly the exported bytes; the original value
 * is never carried past this point and only {path, reason} provenance survives.
 */
export interface AuditRedactionPolicy {
  apply(record: Readonly<Record<string, unknown>>): {
    record: Readonly<Record<string, unknown>>;
    redactions?: readonly AuditRedaction[];
  };
}

export interface AuditExportItem {
  readonly record: Readonly<Record<string, unknown>>;
  /** Set when the host source is under an active legal hold for this record. */
  readonly legalHold?: boolean;
}

export interface AuditPage {
  readonly items: readonly AuditExportItem[];
  readonly nextCursor?: string;
}

/**
 * Tenant-scoped, stable-order page source. Host adapters own the record ledger.
 *
 * Cursor tokens are one-shot: reading a cursor that already served its final
 * page (the one carrying `nextCursor: undefined`) yields an empty page. Within
 * one process the exporter NEVER re-reads a token: it retains the uncommitted
 * page in memory (bounded to one page of ≤1,000 records/10 MiB) and replays it
 * on the next `exportNext`, so retries reuse the same batch id. When a batch
 * budget cuts a page, the unexported tail stays held and the saved cursor keeps
 * the page's own token with `pageOffset` (the items already exported).
 *
 * One exception: a token whose page was partly exported (`pageOffset > 0`) may
 * be read once more after a restart, and must serve the same page again; the
 * exporter skips `pageOffset` items. A source that cannot re-serve it makes the
 * exporter fail closed (`ERR_PRISM_POLICY_AUDIT_STATE`) instead of dropping
 * the tail.
 */
export interface AuditPageSource {
  read(input: { tenantId: string; cursor?: string; limit: number; signal?: AbortSignal }): Promise<AuditPage>;
}

export interface AuditSiemPending {
  readonly batchId: string;
  readonly digest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
}

export interface AuditCursor {
  readonly tenantId: string;
  /** Opaque source cursor; advanced only after durable WORM acknowledgement. */
  readonly cursor: string;
  readonly lastSequence: number;
  /** Chain tail digest: the digest of the last exported envelope (genesis zeros when empty). */
  readonly lastDigest: string;
  readonly version: number;
  /** Batches that reached WORM but not yet the SIEM sink; replayable by the host. */
  readonly siemPending: readonly AuditSiemPending[];
  /**
   * Items of the page at `cursor` already exported; 0 (or absent) when the page
   * is untouched. Host cursor stores must keep it: dropping it re-exports the
   * page's head on a restart.
   */
  readonly pageOffset?: number;
}

export interface AuditCursorSaveInput {
  readonly tenantId: string;
  readonly cursor: string;
  readonly lastSequence: number;
  readonly lastDigest: string;
  readonly version: number;
  readonly siemPending: readonly AuditSiemPending[];
  /** Items of the page at `cursor` already exported; the exporter always sets it (0 when the page is untouched). */
  readonly pageOffset?: number;
}

/** CAS-versioned cursor store — the exporter advances a cursor only on a matched version. */
export interface AuditCursorStore {
  load(tenantId: string): Promise<AuditCursor | undefined>;
  save(input: AuditCursorSaveInput): Promise<AuditCursor>;
}

export interface AuditWormAck {
  /** Must equal the written batch id; the durable receipt names the stored batch. */
  readonly batchId: string;
  /** Must equal sha256 of the artifact bytes; integrity receipt provided by the sink. */
  readonly digest: string;
}

export interface AuditWormWrite {
  readonly tenantId: string;
  readonly batchId: string;
  readonly digest: string;
  readonly artifactBytes: Uint8Array;
}

/** Host-owned immutable sink (S3 object-lock, WORM bucket, CAS store, …). */
export interface AuditWormSink {
  write(input: AuditWormWrite): Promise<AuditWormAck>;
}

export interface AuditSiemWrite {
  readonly tenantId: string;
  readonly batchId: string;
  readonly digest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly artifactBytes: Uint8Array;
}

/** Host-owned replayable mirror (SIEM, log stream, event bus). */
export interface AuditSiemSink {
  write(input: AuditSiemWrite): Promise<void>;
}

export interface AuditExporterOptions {
  readonly source: AuditPageSource;
  readonly cursorStore: AuditCursorStore;
  readonly signer: AuditSigner;
  readonly wormSink: AuditWormSink;
  readonly siemSink?: AuditSiemSink;
  /** Applied before hashing; when absent records are exported unredacted. */
  readonly redact?: AuditRedactionPolicy;
  /** Batches kept for a SIEM retry when the SIEM sink fails. Default 8. */
  readonly maxPendingSiemBatches?: number;
}

export interface AuditExportBatchInput {
  readonly tenantId: string;
  readonly maxRecords?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export type AuditSiemStatus = "disabled" | "sent" | "pending";

export interface AuditExportBatchResult {
  readonly batchId?: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly recordCount: number;
  readonly wormAcked: boolean;
  readonly siemStatus: AuditSiemStatus;
  readonly nextDigest: string;
  readonly artifactBytes?: Uint8Array;
}

export interface AuditExporter {
  exportNext(input: AuditExportBatchInput): Promise<AuditExportBatchResult>;
  /** Replays a WORM-acknowledged batch to SIEM when the host supplies its artifact bytes (e.g. fetched from WORM). */
  retryPendingSiem(input: { tenantId: string; batchId: string; artifactBytes: Uint8Array; signal?: AbortSignal }): Promise<void>;
}

export interface AuditRecordEnvelope {
  readonly sequence: number;
  readonly priorDigest: string;
  readonly digest: string;
  readonly legalHold?: boolean;
  readonly redactions?: readonly AuditRedaction[];
  readonly record: Readonly<Record<string, unknown>>;
}

function sha256(text: string): string {
  return createHash(AUDIT_EXPORT_LIMITS.digestAlgorithm).update(text, "utf8").digest("hex");
}

function digestOfBytes(bytes: Uint8Array): string {
  return createHash(AUDIT_EXPORT_LIMITS.digestAlgorithm).update(bytes).digest("hex");
}

function assertDigest(value: string, label: string): void {
  const length = AUDIT_EXPORT_LIMITS.digestLength;
  if (!/^[0-9a-f]+$/.test(value) || value.length !== length) {
    throw new AuditExportError(`${label} must be a ${length}-character lowercase hex digest`, "ERR_PRISM_POLICY_AUDIT_STATE");
  }
}

/** Canonical bytes of one hash-chained record envelope. */
function envelopeBytes(tenantId: string, envelope: AuditRecordEnvelope): Buffer {
  return Buffer.from(
    canonicalJson({
      schemaVersion: 1,
      tenantId,
      sequence: envelope.sequence,
      priorDigest: envelope.priorDigest,
      ...(envelope.legalHold ? { legalHold: true } : {}),
      ...(envelope.redactions?.length ? { redactions: envelope.redactions } : {}),
      record: envelope.record,
    }),
    "utf8",
  );
}

/** Canonical text of the signed batch document (records + manifest metadata, no signature). */
function documentBytes(
  tenantId: string,
  batchId: string,
  firstSequence: number,
  lastSequence: number,
  previousDigest: string,
  nextDigest: string,
  records: readonly AuditRecordEnvelope[],
): Buffer {
  return Buffer.from(
    canonicalJson({
      schemaVersion: 1,
      tenantId,
      batchId,
      algorithm: AUDIT_EXPORT_LIMITS.digestAlgorithm,
      firstSequence,
      lastSequence,
      previousDigest,
      nextDigest,
      records: records.map((envelope) => ({
        sequence: envelope.sequence,
        priorDigest: envelope.priorDigest,
        digest: envelope.digest,
        ...(envelope.legalHold ? { legalHold: true } : {}),
        ...(envelope.redactions?.length ? { redactions: envelope.redactions } : {}),
        record: envelope.record,
      })),
    }),
    "utf8",
  );
}

function signedArtifactBytes(document: Buffer, signature: { algorithm: string; keyId?: string; value: string }): Buffer {
  return Buffer.from(
    canonicalJson({
      schemaVersion: 1,
      document: document.toString("utf8"),
      signature: {
        algorithm: signature.algorithm,
        ...(signature.keyId ? { keyId: signature.keyId } : {}),
        value: signature.value,
      },
    }),
    "utf8",
  );
}

export function createMemoryAuditCursorStore(): AuditCursorStore {
  const cursors = new Map<string, AuditCursor>();
  return {
    async load(tenantId) {
      const current = cursors.get(tenantId);
      return current ? { ...current, siemPending: [...current.siemPending] } : undefined;
    },
    async save(input) {
      const current = cursors.get(input.tenantId);
      if (current && current.version !== input.version) {
        throw new AuditExportError(
          `cursor for tenant ${input.tenantId} changed (version ${current.version} !== ${input.version})`,
          "ERR_PRISM_POLICY_AUDIT_CURSOR",
        );
      }
      const next: AuditCursor = {
        tenantId: input.tenantId,
        cursor: input.cursor,
        lastSequence: input.lastSequence,
        lastDigest: input.lastDigest,
        version: (current?.version ?? 0) + 1,
        siemPending: [...input.siemPending],
        pageOffset: input.pageOffset ?? 0,
      };
      cursors.set(input.tenantId, next);
      return { ...next, siemPending: [...next.siemPending] };
    },
  };
}

/** A page the exporter holds between calls: `token` is the cursor it was read at. */
export interface AuditHeldPage {
  readonly token: string;
  readonly page: AuditPage;
  /** Set while a batch built from the page is in flight, so a retry rebuilds the same batch. */
  readonly budgets?: AuditBatchBudgets;
}

/** One held page per tenant. Bounded: one page ≤ 1,000 records / 10 MiB per tenant. */
export type AuditHeldPages = Map<string, AuditHeldPage>;

export interface AuditBatchBudgets {
  readonly maxRecords: number;
  readonly maxBytes: number;
}

export interface AuditPageRead {
  readonly cursor: AuditCursor;
  readonly page: AuditPage;
  /** Items of `page` already exported (from the cursor). */
  readonly pageOffset: number;
  /** The page's items still to export: `page.items` after `pageOffset`. */
  readonly items: readonly AuditExportItem[];
  /** The budgets to build with: the held batch's own, else this call's. */
  readonly budgets: AuditBatchBudgets;
}

export interface AuditBuiltBatch {
  readonly batchId: string;
  readonly records: readonly AuditRecordEnvelope[];
  readonly document: Buffer;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly nextDigest: string;
}

/**
 * Step 1: load the cursor and the page to export. A held page (a failed batch,
 * or the tail a budget cut) is reused instead of re-reading its one-shot token;
 * a held page whose token is no longer the cursor's is stale and dropped.
 */
export async function readPage(
  source: AuditPageSource,
  cursorStore: AuditCursorStore,
  held: AuditHeldPages,
  input: { tenantId: string; maxRecords: number; maxBytes: number; signal?: AbortSignal },
): Promise<AuditPageRead> {
  const loaded = await cursorStore.load(input.tenantId);
  const cursor: AuditCursor = loaded ?? {
    tenantId: input.tenantId,
    cursor: "",
    lastSequence: 0,
    lastDigest: GENESIS_DIGEST,
    version: 0,
    siemPending: [],
  };
  const pageOffset = cursor.pageOffset ?? 0;
  if (!Number.isSafeInteger(pageOffset) || pageOffset < 0) {
    throw new AuditExportError(`cursor pageOffset must be a non-negative integer`, "ERR_PRISM_POLICY_AUDIT_STATE");
  }
  let kept = held.get(input.tenantId);
  // The cursor moved under the held page (another exporter): it is stale.
  if (kept && kept.token !== cursor.cursor) {
    held.delete(input.tenantId);
    kept = undefined;
  }
  const page = kept
    ? kept.page
    : await source.read({ tenantId: input.tenantId, cursor: cursor.cursor, limit: input.maxRecords, signal: input.signal });
  if (!kept && pageOffset > 0 && page.items.length <= pageOffset) {
    // A restart mid-page: the source must re-serve the partly exported
    // page. Skipping silently would drop its tail from the chain.
    throw new AuditExportError(
      `the source no longer serves a partly exported page (tenant ${input.tenantId}, ${pageOffset} of its items exported, ${page.items.length} served)`,
      "ERR_PRISM_POLICY_AUDIT_STATE",
    );
  }
  return {
    cursor,
    page,
    pageOffset,
    items: page.items.slice(pageOffset),
    budgets: kept?.budgets ?? { maxRecords: input.maxRecords, maxBytes: input.maxBytes },
  };
}

/**
 * Step 2: chain the items after the cursor into envelopes and one canonical
 * document. Stops at `maxRecords` or at the item that would pass `maxBytes`;
 * the caller keeps the tail. `undefined` when no item fits (or none is given).
 */
export function buildBatch(
  tenantId: string,
  cursor: AuditCursor,
  items: readonly AuditExportItem[],
  budgets: AuditBatchBudgets,
  redact?: AuditRedactionPolicy,
): AuditBuiltBatch | undefined {
  const { maxRecords, maxBytes } = budgets;
  assertDigest(cursor.lastDigest, "cursor lastDigest");
  const envelopes: AuditRecordEnvelope[] = [];
  let previousDigest = cursor.lastDigest;
  let bytes = 0;
  const overhead = 320; // bounded manifest/record metadata text, well under 10 MiB
  for (const [index, item] of items.entries()) {
    // Both cuts (records and bytes) stop here; the caller keeps the tail.
    if (envelopes.length >= maxRecords) break;
    if (item.record === null || typeof item.record !== "object" || Array.isArray(item.record)) {
      throw new AuditExportError("each audit export record must be a plain JSON object", "ERR_PRISM_POLICY_AUDIT_RECORD");
    }
    let record: Readonly<Record<string, unknown>> = item.record;
    let redactions: readonly AuditRedaction[] | undefined;
    if (redact) {
      const applied = redact.apply(record);
      if (applied.record === null || typeof applied.record !== "object" || Array.isArray(applied.record)) {
        throw new AuditExportError("redaction policy must return a plain JSON object record", "ERR_PRISM_POLICY_AUDIT_RECORD");
      }
      record = applied.record;
      redactions = applied.redactions;
    }
    const base: AuditRecordEnvelope = {
      sequence: cursor.lastSequence + index + 1,
      priorDigest: previousDigest,
      digest: "",
      ...(item.legalHold ? { legalHold: true } : {}),
      ...(redactions?.length ? { redactions } : {}),
      record,
    };
    // Envelope bytes include tenant and sequence, so a cross-tenant record
    // can never be smuggled into another tenant's chain.
    const envelope: AuditRecordEnvelope = { ...base, digest: sha256(envelopeBytes(tenantId, base).toString("utf8")) };
    const envelopeSize = envelope.digest.length + envelopeBytes(tenantId, envelope).length + overhead;
    if (envelopes.length > 0 && bytes + envelopeSize > maxBytes) break;
    if (bytes + envelopeSize > maxBytes) {
      throw new AuditExportError(`a single audit record exceeds the ${maxBytes}-byte batch budget`, "ERR_PRISM_POLICY_AUDIT_CAP");
    }
    envelopes.push(envelope);
    bytes += envelopeSize;
    previousDigest = envelope.digest;
  }
  if (envelopes.length === 0) return undefined;
  const firstSequence = envelopes[0]!.sequence;
  const lastSequence = envelopes[envelopes.length - 1]!.sequence;
  const nextDigest = envelopes[envelopes.length - 1]!.digest;
  const batchId = sha256(canonicalJson({ tenantId, firstSequence, lastSequence, previousDigest: cursor.lastDigest }));
  const document = documentBytes(tenantId, batchId, firstSequence, lastSequence, cursor.lastDigest, nextDigest, envelopes);
  if (document.byteLength > maxBytes) {
    throw new AuditExportError(
      `batch document is ${document.byteLength} bytes, over the ${maxBytes}-byte budget`,
      "ERR_PRISM_POLICY_AUDIT_CAP",
    );
  }
  return { batchId, records: envelopes, document, firstSequence, lastSequence, nextDigest };
}

/**
 * Step 3: sign the document and write the artifact to WORM. Returns only once
 * the sink acknowledged the exact batch id and artifact digest.
 */
export async function signAndWrite(
  signer: AuditSigner,
  wormSink: AuditWormSink,
  tenantId: string,
  built: AuditBuiltBatch,
): Promise<{ artifactBytes: Buffer; digest: string }> {
  const signature = await signer.sign(built.document);
  if (!(signature instanceof Uint8Array) || signature.byteLength === 0) {
    throw new AuditExportError("signer must return non-empty signature bytes", "ERR_PRISM_POLICY_AUDIT_SIGNER");
  }
  const artifactBytes = signedArtifactBytes(built.document, {
    algorithm: signer.algorithm ?? "sha256",
    ...(signer.keyId ? { keyId: signer.keyId } : {}),
    value: Buffer.from(signature).toString("base64"),
  });
  const digest = digestOfBytes(artifactBytes);
  // Required acknowledgement before any cursor movement: the WORM sink must
  // name the batch and confirm the exact artifact digest.
  let ack: AuditWormAck;
  try {
    ack = await wormSink.write({ tenantId, batchId: built.batchId, digest, artifactBytes });
  } catch (error) {
    throw new AuditExportError(`worm sink rejected batch ${built.batchId}: ${errorMessage(error)}`, "ERR_PRISM_POLICY_AUDIT_WORM");
  }
  if (ack.batchId !== built.batchId || ack.digest !== digest) {
    throw new AuditExportError(
      `worm acknowledgement mismatch for batch ${built.batchId}: expected ${digest}, got ${ack.digest}`,
      "ERR_PRISM_POLICY_AUDIT_WORM",
    );
  }
  return { artifactBytes, digest };
}

/**
 * Step 4: mirror a WORM-acknowledged batch to SIEM. A SIEM failure never fails
 * the export: the batch joins the bounded replay list (newest first).
 */
export async function deliver(
  siemSink: AuditSiemSink | undefined,
  maxPendingSiemBatches: number,
  pending: readonly AuditSiemPending[],
  write: AuditSiemWrite,
): Promise<{ siemStatus: AuditSiemStatus; siemPending: AuditSiemPending[] }> {
  if (!siemSink) return { siemStatus: "disabled", siemPending: [...pending] };
  try {
    await siemSink.write(write);
    return { siemStatus: "sent", siemPending: [...pending] };
  } catch {
    // Durable WORM acknowledgement already obtained; record a replayable
    // pending status without duplicating chain entries on a later retry.
    const entry: AuditSiemPending = {
      batchId: write.batchId,
      digest: write.digest,
      firstSequence: write.firstSequence,
      lastSequence: write.lastSequence,
    };
    return { siemStatus: "pending", siemPending: [entry, ...pending].slice(0, maxPendingSiemBatches) };
  }
}

/**
 * Step 5: advance the CAS cursor past a durable batch. The page's nextCursor is
 * saved only once its last item is exported; until then the cursor stays on
 * the page's token with the offset, and the unexported tail stays held.
 */
export async function commitCursor(
  cursorStore: AuditCursorStore,
  held: AuditHeldPages,
  read: AuditPageRead,
  built: AuditBuiltBatch,
  siemPending: readonly AuditSiemPending[],
): Promise<void> {
  const { cursor, page } = read;
  const exported = read.pageOffset + built.records.length;
  const pageDone = exported >= page.items.length;
  try {
    await cursorStore.save({
      tenantId: cursor.tenantId,
      cursor: pageDone ? (page.nextCursor ?? cursor.cursor) : cursor.cursor,
      pageOffset: pageDone ? 0 : exported,
      lastSequence: built.lastSequence,
      lastDigest: built.nextDigest,
      version: cursor.version,
      siemPending,
    });
  } catch (error) {
    // The batch is already durable on WORM; a re-export would duplicate the
    // chain. Drop the held page so a caller retry cannot re-sign it.
    held.delete(cursor.tenantId);
    throw new AuditExportError(
      `cursor advance raced for tenant ${cursor.tenantId}: ${errorMessage(error)}`,
      "ERR_PRISM_POLICY_AUDIT_CURSOR",
    );
  }
  // A cut page keeps its tail held as the next page (next call's budgets).
  if (pageDone) held.delete(cursor.tenantId);
  else held.set(cursor.tenantId, { token: cursor.cursor, page });
}

export function createAuditExporter(options: AuditExporterOptions): AuditExporter {
  const { source, cursorStore, signer, wormSink, siemSink, redact } = options;
  const maxPendingSiemBatches = options.maxPendingSiemBatches ?? AUDIT_EXPORT_LIMITS.maxPendingSiemBatches;
  // One held page per tenant keeps one-shot source tokens honest: a failed
  // batch replays the same page with the budgets it was built with (so the
  // batch id is stable), and a page cut by a budget keeps its unexported tail.
  const held: AuditHeldPages = new Map();

  return {
    async exportNext(input) {
      input.signal?.throwIfAborted();
      const { tenantId } = input;
      const read = await readPage(source, cursorStore, held, {
        tenantId,
        maxRecords: input.maxRecords ?? AUDIT_EXPORT_LIMITS.maxRecordsPerBatch,
        maxBytes: input.maxBytes ?? AUDIT_EXPORT_LIMITS.maxBytesPerBatch,
        signal: input.signal,
      });
      const { cursor, page } = read;
      const built = buildBatch(tenantId, cursor, read.items, read.budgets, redact);
      if (!built) {
        // An empty page is done; a non-empty one (a `maxRecords` below 1) stays held.
        if (read.items.length === 0) held.delete(tenantId);
        else held.set(tenantId, { token: cursor.cursor, page });
        return {
          firstSequence: cursor.lastSequence,
          lastSequence: cursor.lastSequence,
          recordCount: 0,
          wormAcked: false,
          siemStatus: "disabled",
          nextDigest: cursor.lastDigest,
        };
      }
      // Retain the page until the batch durably lands; a failed batch replays it.
      held.set(tenantId, { token: cursor.cursor, page, budgets: read.budgets });
      const { artifactBytes, digest } = await signAndWrite(signer, wormSink, tenantId, built);
      const { firstSequence, lastSequence } = built;
      const { siemStatus, siemPending } = await deliver(siemSink, maxPendingSiemBatches, cursor.siemPending, {
        tenantId,
        batchId: built.batchId,
        digest,
        firstSequence,
        lastSequence,
        artifactBytes,
      });
      await commitCursor(cursorStore, held, read, built, siemPending);
      return {
        batchId: built.batchId,
        firstSequence,
        lastSequence,
        recordCount: built.records.length,
        wormAcked: true,
        siemStatus,
        nextDigest: built.nextDigest,
        artifactBytes,
      };
    },

    async retryPendingSiem(input) {
      input.signal?.throwIfAborted();
      if (!siemSink) throw new AuditExportError("no siem sink configured", "ERR_PRISM_POLICY_AUDIT_STATE");
      const loaded = await cursorStore.load(input.tenantId);
      if (!loaded) throw new AuditExportError("no cursor for tenant", "ERR_PRISM_POLICY_AUDIT_STATE");
      const pending = loaded.siemPending.find((entry) => entry.batchId === input.batchId);
      if (!pending) throw new AuditExportError(`batch ${input.batchId} is not pending siem replay`, "ERR_PRISM_POLICY_AUDIT_STATE");
      const digest = digestOfBytes(input.artifactBytes);
      if (digest !== pending.digest) {
        throw new AuditExportError(
          `artifact bytes for batch ${input.batchId} do not match the pending digest`,
          "ERR_PRISM_POLICY_AUDIT_STATE",
        );
      }
      await siemSink.write({
        tenantId: input.tenantId,
        batchId: pending.batchId,
        digest,
        firstSequence: pending.firstSequence,
        lastSequence: pending.lastSequence,
        artifactBytes: input.artifactBytes,
      });
      const siemPending = loaded.siemPending.filter((entry) => entry.batchId !== input.batchId);
      await cursorStore.save({
        tenantId: input.tenantId,
        cursor: loaded.cursor,
        pageOffset: loaded.pageOffset ?? 0,
        lastSequence: loaded.lastSequence,
        lastDigest: loaded.lastDigest,
        version: loaded.version,
        siemPending,
      });
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface VerifyAuditBatchInput {
  readonly artifactBytes: Uint8Array;
  readonly publicKey: AuditPublicKey;
  readonly expectedTenantId: string;
  /** Chain tail the batch must continue from; genesis zeros on first export. */
  readonly previousDigest?: string;
  readonly expectedFirstSequence?: number;
  readonly expectedLastSequence?: number;
  /** Largest batch accepted, in records. Default 1,000; set it to the exporter's `maxRecords` when that is larger. */
  readonly maxRecords?: number;
  /** Largest batch document accepted, in bytes. Default 10 MiB. */
  readonly maxBytes?: number;
  /**
   * Hash the signature must use. Default `"sha256"` (the exporter's default). The
   * artifact's own `signature.algorithm` must equal it; the verifier never takes
   * the hash from the artifact, so a rewritten artifact cannot downgrade it.
   */
  readonly signatureAlgorithm?: string;
}

export interface VerifyAuditBatchResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly batch?: {
    readonly tenantId: string;
    readonly batchId: string;
    readonly firstSequence: number;
    readonly lastSequence: number;
    readonly nextDigest: string;
    readonly recordCount: number;
  };
}

interface ParsedArtifact {
  readonly document: string;
  readonly signature: { algorithm: string; keyId?: string; value: string };
}

interface ParsedDocument {
  readonly schemaVersion: number;
  readonly tenantId: string;
  readonly batchId: string;
  readonly algorithm: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly previousDigest: string;
  readonly nextDigest: string;
  readonly records: readonly {
    readonly sequence: number;
    readonly priorDigest: string;
    readonly digest: string;
    readonly legalHold?: boolean;
    readonly redactions?: readonly AuditRedaction[];
    readonly record: Readonly<Record<string, unknown>>;
  }[];
}

/**
 * Independent verification of a signed hash-chained audit batch.
 *
 * Checks, in order: artifact/document canonical bytes, manifest signature,
 * tenant match, sequence continuity, per-record digest replay over the exact
 * exported canonical envelope bytes, and chain continuity against
 * `previousDigest`. Never trusts a parsed document; everything is re-derived
 * from the supplied canonical bytes.
 */
export function verifyAuditBatch(input: VerifyAuditBatchInput): VerifyAuditBatchResult {
  const errors: string[] = [];
  const fail = (message: string): VerifyAuditBatchResult => ({ ok: false, errors: [...errors, message] });

  // 1. Artifact must be canonical JSON containing an embedded canonical document.
  let artifact: ParsedArtifact;
  try {
    artifact = JSON.parse(Buffer.from(input.artifactBytes).toString("utf8")) as ParsedArtifact;
  } catch {
    return fail("artifact is not valid JSON");
  }
  if (typeof artifact.document !== "string" || typeof artifact.signature?.value !== "string") {
    return fail("artifact must carry a canonical document and base64 signature");
  }
  const documentText = artifact.document;
  let canonicalDocument: string;
  try {
    canonicalDocument = canonicalJson(JSON.parse(documentText));
  } catch (error) {
    return fail(`document is not canonical JSON: ${errorMessage(error)}`);
  }
  if (canonicalDocument !== documentText) return fail("document is not in canonical form");

  // 2. Signature over the exact canonical document bytes, under the hash the
  // caller pinned (never the one the artifact names).
  const signatureAlgorithm = input.signatureAlgorithm ?? "sha256";
  if (artifact.signature.algorithm !== signatureAlgorithm) {
    return fail(
      `signature algorithm mismatch: the artifact names ${JSON.stringify(artifact.signature.algorithm ?? null)}, the verifier expects ${JSON.stringify(signatureAlgorithm)}`,
    );
  }
  const key = typeof input.publicKey === "string" ? createPublicKey(input.publicKey) : input.publicKey;
  const signatureValid = (() => {
    try {
      return verifySignature(signatureAlgorithm, Buffer.from(documentText, "utf8"), key, Buffer.from(artifact.signature.value, "base64"));
    } catch {
      return false;
    }
  })();
  if (!signatureValid) return fail("manifest signature does not verify under the supplied public key");

  // 3. Document shape and bounds.
  let document: ParsedDocument;
  try {
    document = JSON.parse(documentText) as ParsedDocument;
  } catch {
    return fail("document is not valid JSON");
  }
  const bounds = {
    digestAlgorithm: AUDIT_EXPORT_LIMITS.digestAlgorithm,
    maxRecordsPerBatch: input.maxRecords ?? AUDIT_EXPORT_LIMITS.maxRecordsPerBatch,
    maxBytesPerBatch: input.maxBytes ?? AUDIT_EXPORT_LIMITS.maxBytesPerBatch,
  };
  if (document.schemaVersion !== 1) return fail(`unsupported schema version ${document.schemaVersion}`);
  if (document.algorithm !== bounds.digestAlgorithm) return fail(`unexpected digest algorithm ${document.algorithm}`);
  if (!Array.isArray(document.records) || document.records.length === 0) return fail("document has no records");
  if (document.records.length > bounds.maxRecordsPerBatch) return fail(`document exceeds ${bounds.maxRecordsPerBatch} records`);
  if (Buffer.byteLength(documentText, "utf8") > bounds.maxBytesPerBatch) return fail(`document exceeds ${bounds.maxBytesPerBatch} bytes`);

  // 4. Tenant, sequence continuity, and chain replay.
  if (document.tenantId !== input.expectedTenantId) return fail(`tenant mismatch: ${document.tenantId}`);
  const first = document.records[0]!;
  if (first.sequence !== document.firstSequence) return fail("first record sequence does not match the manifest");
  const last = document.records[document.records.length - 1]!;
  if (last.sequence !== document.lastSequence) return fail("last record sequence does not match the manifest");
  if (input.expectedFirstSequence !== undefined && document.firstSequence !== input.expectedFirstSequence) {
    return fail(`unexpected first sequence ${document.firstSequence}`);
  }
  if (input.expectedLastSequence !== undefined && document.lastSequence !== input.expectedLastSequence) {
    return fail(`unexpected last sequence ${document.lastSequence}`);
  }
  try {
    assertDigest(document.previousDigest, "manifest previousDigest");
    assertDigest(document.nextDigest, "manifest nextDigest");
  } catch (error) {
    return fail(errorMessage(error));
  }
  if (input.previousDigest !== undefined) {
    if (document.previousDigest !== input.previousDigest) {
      return fail(`chain discontinuity: expected previous digest ${input.previousDigest}, got ${document.previousDigest}`);
    }
  }
  for (let index = 0; index < document.records.length; index += 1) {
    const record = document.records[index]!;
    const expectedSequence = document.firstSequence + index;
    if (record.sequence !== expectedSequence)
      return fail(`sequence gap at index ${index}: expected ${expectedSequence}, got ${record.sequence}`);
    const expectedPrior = index === 0 ? document.previousDigest : document.records[index - 1]!.digest;
    if (record.priorDigest !== expectedPrior) return fail(`prior digest mismatch at sequence ${record.sequence}`);
    let envelopeText: string;
    try {
      envelopeText = envelopeBytes(document.tenantId, record).toString("utf8");
    } catch (error) {
      return fail(`envelope ${record.sequence} is not canonical: ${errorMessage(error)}`);
    }
    if (sha256(envelopeText) !== record.digest) return fail(`record digest mismatch at sequence ${record.sequence}`);
  }
  if (document.nextDigest !== last.digest) return fail("manifest next digest does not equal the final record digest");

  return {
    ok: true,
    errors,
    batch: {
      tenantId: document.tenantId,
      batchId: document.batchId,
      firstSequence: document.firstSequence,
      lastSequence: document.lastSequence,
      nextDigest: document.nextDigest,
      recordCount: document.records.length,
    },
  };
}

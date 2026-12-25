/** What a config-built connector is made of, before `managed.ts` turns it into a `KnowledgeConnector` for `syncKnowledge`. */
import { createHash } from "node:crypto";
import { clipUtf8 } from "@arnilo/prism/util";
import { RagSyncCursorError } from "../errors.js";
import type { KnowledgeChangePage } from "../sync.js";
import { isSourceId } from "../util.js";

/** Chunk metadata key naming the connector that owns a document, so a later sync can prove what it may delete. */
export const RAG_CONNECTOR_KEY = "ragConnector";

export interface ConnectorPage extends KnowledgeChangePage {
  /**
   * Set on the pages of a listing that names every document the connector holds. When the last one (`"complete"`) has
   * been read, a stored document the listing did not name is deleted.
   */
  readonly listing?: "partial" | "complete";
}

/** Longest title or path a connector writes to a chunk's metadata; its author decides how long it is. */
const MAX_LABEL_BYTES = 1024;

/** `value` as a metadata string every store can hold: no NUL, no half of a character pair, and not too long. */
export function metadataLabel(value: string): string {
  return clipUtf8(Buffer.from(value.replaceAll("\0", ""), "utf8").toString("utf8"), MAX_LABEL_BYTES);
}

export interface ConnectorSource {
  /** One sync starts: values remembered for retries of the previous one are dropped. */
  begin?(): void;
  listChanges(input: { readonly cursor?: string; readonly limit: number; readonly signal?: AbortSignal }): Promise<ConnectorPage>;
}

/** The content hash a document is stored under, or `undefined` when it is not stored or was embedded by another model. */
export type StoredHash = (sourceId: string, signal?: AbortSignal) => Promise<string | undefined>;

/** A connector that cannot run in this agent (a missing package or service). It is skipped, not failed. */
export class ConnectorUnavailableError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConnectorUnavailableError";
  }
}

/** `prefix` and `name` as a source id. A name a source id cannot hold (a space, a non-ASCII letter, too long) is replaced by its hash. */
export function connectorSourceId(prefix: string, name: string): string {
  const id = `${prefix}${name}`;
  return isSourceId(id) ? id : `${prefix}sha256-${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
}

/** A saved cursor as an object of version 1, or `RagSyncCursorError`. */
export function parseCursorJson(raw: string): Readonly<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Any unreadable cursor means the same thing: start over.
    throw new RagSyncCursorError();
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || (value as { readonly v?: unknown }).v !== 1) {
    throw new RagSyncCursorError();
  }
  return value as Readonly<Record<string, unknown>>;
}

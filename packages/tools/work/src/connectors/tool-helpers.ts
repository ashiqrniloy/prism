import {
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
  type ToolEffectDeclaration,
  type ToolExecutionContext,
  type ToolResult,
  UNTRUSTED_EXTERNAL_TRUST,
} from "@arnilo/prism";
import { type ArtifactBodyRef } from "@arnilo/prism/artifacts";
import { resolveSandboxPath } from "../tools/filesystem.js";
import { readAttendees } from "./addresses.js";
import { asRecord, optString, reqString } from "./args.js";
import { readEventTime } from "./calendar-body.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { WorkToolError } from "./errors.js";
import { artifactRef, readContained, sha256 } from "./file-bytes.js";
import { identityKey } from "./idempotency.js";
import { attachmentLimit, resolveWorkLimits } from "./limits.js";
import type { WorkPageInfo } from "./normalize.js";
import { MAX_SEARCH_QUERY_CHARS } from "./search.js";
import type {
  GoogleWorkspaceAdapter,
  Microsoft365Adapter,
  WorkDraft,
  WorkFileArtifactStore,
  WorkInboundFile,
  WorkProvider,
  WorkToolsOptions,
} from "./types.js";

export type WorkAdapter = Microsoft365Adapter | GoogleWorkspaceAdapter;

export function objectSchema(properties: JsonObject, required: readonly string[]): JsonObject {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

/**
 * The schema of a connector write tool: its own properties plus `draftId` and `revision`, so every
 * write tool can resume a draft, and `dryRun`. No property is required by the schema, since a
 * resume passes only `draftId`; the tool checks its required fields with `requireUnlessDraft`.
 */
export function writeToolSchema(properties: JsonObject): JsonObject {
  return objectSchema(
    {
      ...properties,
      draftId: { type: "string" },
      revision: { type: "integer", minimum: 1 },
      dryRun: { type: "boolean", description: "true returns the payload, recipients and digest; nothing is asked, stored or sent." },
    },
    [],
  );
}

/** A write call that names no draft must carry each required field as a non-empty string. */
export function requireUnlessDraft(args: JsonObject, required: readonly string[]): void {
  if (optString(args, "draftId")) return;
  for (const field of required) reqString(args, field);
}

/** The schema of a connector list tool: its own properties plus `cursor`. */
export function listToolSchema(properties: JsonObject, required: readonly string[] = []): JsonObject {
  return objectSchema({ ...properties, cursor: { type: "string" } }, required);
}

/** The schema of a search tool: `query`, a page size and `cursor`. */
export function searchToolSchema(): JsonObject {
  return listToolSchema(
    { query: { type: "string", minLength: 1, maxLength: MAX_SEARCH_QUERY_CHARS }, maxResults: { type: "integer", minimum: 1 } },
    ["query"],
  );
}

/**
 * The adapter arguments of a list call: `cursor` decoded to the provider's `pageToken` (only a cursor
 * this tool returned is accepted); a `pageToken` the model supplied directly is dropped.
 */
export function listArgs(tool: string, args: JsonObject): JsonObject {
  const { cursor, pageToken: _p, ...rest } = args;
  return cursor === undefined ? rest : { ...rest, pageToken: decodeCursor(tool, cursor) };
}

/** The paging fields of a list result: the adapter's `nextPageToken` as a cursor bound to `tool`, and its `truncated`. */
export function listPageInfo(tool: string, raw: unknown): WorkPageInfo {
  const rec = asRecord(raw);
  const token = typeof rec?.nextPageToken === "string" && rec.nextPageToken ? rec.nextPageToken : undefined;
  return { ...(token ? { nextCursor: encodeCursor(tool, token) } : {}), ...(rec?.truncated === true ? { truncated: true } : {}) };
}

export const ARTIFACT: JsonObject = {
  type: "object",
  properties: {
    tenantId: { type: "string" },
    accountId: { type: "string" },
    userId: { type: "string" },
    artifactId: { type: "string" },
    threadId: { type: "string" },
    version: { type: "integer", minimum: 1 },
    mime: { type: "string" },
    size: { type: "integer", minimum: 0 },
    hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
  },
  required: ["tenantId", "artifactId", "threadId", "version", "mime", "size", "hash"],
  additionalProperties: false,
};

function artifactJson(ref: ArtifactBodyRef): JsonObject {
  const tenantId = ref.tenantId;
  const accountId = ref.accountId;
  const userId = ref.userId;
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(userId === undefined ? {} : { userId }),
    artifactId: ref.artifactId,
    threadId: ref.threadId,
    version: ref.version,
    mime: ref.mime,
    size: ref.size,
    hash: ref.hash,
  };
}

/**
 * Count the upload sources the model named. The model names a file only as a contained
 * `sandboxPath` or an `artifact`; a raw host `filePath` is refused.
 */
export function sourceCount(args: JsonObject): number {
  if (args.filePath !== undefined) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "filePath is not accepted; name the file as sandboxPath or artifact");
  }
  return Number(args.artifact !== undefined) + Number(args.sandboxPath !== undefined);
}

function fileLimit(options: WorkToolsOptions): number {
  return resolveWorkLimits(options.limits).maxFileBytes;
}

/**
 * The draft payload of an upload: its source checked, read and hashed. With `persist: false` (the
 * approval render and a dry run) the bytes are not stored as an artifact body.
 */
export async function fileDraftPayload(
  options: WorkToolsOptions,
  provider: WorkProvider,
  args: JsonObject,
  context: ToolExecutionContext,
  persist: boolean,
): Promise<JsonObject> {
  if (sourceCount(args) !== 1) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "provide exactly one of artifact or sandboxPath");
  const { sandboxPath, ...payload } = args;
  if (args.artifact !== undefined) {
    const artifact = artifactRef(args.artifact);
    if (artifact.size > fileLimit(options)) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
    if (provider === "microsoft365") reqString(args, "name");
    return { ...payload, artifact: artifactJson(artifact), contentHash: artifact.hash, byteLength: artifact.size };
  }
  return sandboxDraftPayload(options, provider, sandboxPath, payload, context, persist);
}

/** The payload of an upload from a contained file: its bytes hashed, and stored when an artifact store is configured. */
async function sandboxDraftPayload(
  options: WorkToolsOptions,
  provider: WorkProvider,
  sandboxPath: JsonValue | undefined,
  payload: JsonObject,
  context: ToolExecutionContext,
  persist: boolean,
): Promise<JsonObject> {
  if (typeof sandboxPath !== "string" || !sandboxPath)
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "sandboxPath must be a non-empty string");
  if (!options.filesystem) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "sandboxPath requires a configured filesystem");
  const filePath = await resolveSandboxPath(options.filesystem, sandboxPath);
  const bytes = await readContained(options.filesystem, filePath, fileLimit(options), "sandboxPath", context.signal);
  const contentHash = sha256(bytes);
  if (!options.artifacts) return { ...payload, filePath, contentHash, byteLength: bytes.byteLength };
  const artifact = options.artifacts.createRef({
    context,
    provider,
    mime: "application/octet-stream",
    byteLength: bytes.byteLength,
    contentHash,
  });
  if (persist) await options.artifacts.bodies.put(artifact, bytes, { signal: context.signal });
  if (provider === "microsoft365") reqString(payload, "name");
  return { ...payload, artifact: artifactJson(artifact), contentHash, byteLength: bytes.byteLength };
}

/** A download tool's operation and bounds. */
export interface DownloadSpec {
  readonly op: string;
  readonly args: JsonObject;
  /** The provider's id of the file, for the artifact store. */
  readonly itemId: string;
  readonly maxBytes: number;
}

const DOWNLOAD_ONLY = { kind: "none", idempotency: "none" } as const satisfies ToolEffectDeclaration;
const FILE_WRITTEN = { kind: "external_mutation", idempotency: "unsupported" } as const satisfies ToolEffectDeclaration;

/** The effects of a download tool: with a filesystem, `destPath` creates or replaces a file under the root. */
export function downloadEffects(options: WorkToolsOptions): Pick<ToolDefinition, "effect" | "effects"> {
  if (!options.filesystem) return {};
  return { effects: ["network", "write"], effect: (args) => (args.destPath ? FILE_WRITTEN : DOWNLOAD_ONLY) };
}

/** Download a drive file by `id`, from the drive `driveId` names when the tool offers it. */
export async function fileGet(options: WorkToolsOptions, adapter: WorkAdapter, args: JsonObject, context: ToolExecutionContext) {
  const id = reqString(args, "id");
  const driveId = optString(args, "driveId");
  const spec = { op: "file.get", args: { id, ...(driveId ? { driveId } : {}) }, itemId: id, maxBytes: fileLimit(options) };
  return download(options, adapter, spec, optString(args, "destPath"), context);
}

/** Download one attachment of a mail. */
export async function attachmentGet(options: WorkToolsOptions, adapter: WorkAdapter, args: JsonObject, context: ToolExecutionContext) {
  const messageId = reqString(args, "messageId");
  const attachmentId = reqString(args, "attachmentId");
  const spec = {
    op: "mail.attachment.get",
    args: { messageId, attachmentId },
    itemId: attachmentId,
    maxBytes: attachmentLimit(resolveWorkLimits(options.limits)),
  };
  return download(options, adapter, spec, optString(args, "destPath"), context);
}

/** Download bytes, pass them through the host's scan, then store them as an artifact, a contained file, or both. */
async function download(
  options: WorkToolsOptions,
  adapter: WorkAdapter,
  spec: DownloadSpec,
  destPath: string | undefined,
  context: ToolExecutionContext,
): Promise<JsonObject> {
  if (!destPath && !options.artifacts)
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "a download requires destPath or a configured artifact store");
  if (!options.scanInbound) throw new WorkToolError("ERR_PRISM_WORK_POLICY", "a download requires an inbound scan");
  const file = inboundFile(await adapter.runOp(spec.op as never, spec.args, context.signal, context));
  const { bytes, name, mimeType } = file;
  if (bytes.byteLength > spec.maxBytes) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
  await options.scanInbound({ ...file, name: name ?? spec.itemId }, context.signal);
  const contentHash = sha256(bytes);
  const artifact = options.artifacts
    ? await storeArtifact(options.artifacts, adapter.provider, spec.itemId, bytes, contentHash, context)
    : undefined;
  const path = destPath === undefined ? undefined : await writeDownload(options, destPath, bytes, spec.maxBytes, context);
  return {
    ...(artifact === undefined ? {} : { artifact: artifactJson(artifact) }),
    ...(path === undefined ? {} : { path }),
    ...(name === undefined ? {} : { name }),
    ...(mimeType === undefined ? {} : { mimeType }),
    byteLength: bytes.byteLength,
    contentHash,
    untrusted: true,
  };
}

/** What an adapter downloaded: plain bytes, or bytes with the name and type the sender gave them. */
function inboundFile(raw: unknown): WorkInboundFile {
  if (raw instanceof Uint8Array) return { bytes: raw };
  const file = asRecord(raw);
  if (!(file?.bytes instanceof Uint8Array)) throw new WorkToolError("ERR_PRISM_WORK_HTTP", "Connector file download was not bytes");
  return {
    bytes: file.bytes,
    ...(typeof file.name === "string" ? { name: file.name } : {}),
    ...(typeof file.mimeType === "string" ? { mimeType: file.mimeType } : {}),
  };
}

/** Store a download. Its type is the generic one: a sender's own claim must not decide how a host serves it. */
async function storeArtifact(
  artifacts: WorkFileArtifactStore,
  provider: WorkProvider,
  itemId: string,
  bytes: Uint8Array,
  contentHash: string,
  context: ToolExecutionContext,
): Promise<ArtifactBodyRef> {
  const mime = "application/octet-stream";
  const artifact = artifacts.createRef({ context, provider, itemId, mime, byteLength: bytes.byteLength, contentHash });
  await artifacts.bodies.put(artifact, bytes, { signal: context.signal });
  return artifact;
}

async function writeDownload(
  { filesystem }: WorkToolsOptions,
  destPath: string,
  bytes: Uint8Array,
  maxBytes: number,
  context: ToolExecutionContext,
): Promise<string> {
  if (!filesystem) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "destPath requires a configured filesystem");
  const target = await resolveSandboxPath(filesystem, destPath);
  await filesystem.writeFile(target, bytes, { maxBytes, signal: context.signal });
  return target;
}

/** Run a list operation with the tool's cursor and return its normalized page with the paging fields. */
export async function listResult<T>(
  adapter: WorkAdapter,
  op: string,
  tool: string,
  args: JsonObject,
  context: ToolExecutionContext,
  normalize: (provider: WorkProvider, raw: unknown, info: WorkPageInfo) => T,
): Promise<ToolResult> {
  const raw = await adapter.runOp(op as never, listArgs(tool, args), context.signal, context);
  return result(context, tool, adapter.provider, normalize(adapter.provider, raw, listPageInfo(tool, raw)));
}

export function result(context: ToolExecutionContext, name: string, provider: WorkProvider, value: unknown): ToolResult {
  // No banner here: the kernel wraps untrusted results (UNTRUSTED_EXTERNAL_TRUST) in its envelope.
  return { toolCallId: context.toolCallId, name, value, metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, provider } };
}

function splitAddresses(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** The addresses and the share domain of a draft payload as the provider receives them. */
function sentAddresses({ to, cc, bcc, emailAddress, domain }: JsonObject): string[] {
  return [to, cc, bcc, emailAddress, domain].flatMap(splitAddresses);
}

/**
 * Merge a draft tool's arguments over the draft named by `draftId`, if any: each field takes the
 * argument when present, else the draft's value. A required field missing from both is
 * `ERR_PRISM_WORK_INPUT`. Returns the payload with `draftId` and `revision` carried through.
 */
export async function mergeDraftArgs(
  args: JsonObject,
  adapter: Pick<WorkAdapter, "getDraft" | "identity">,
  spec: { readonly fields: readonly string[]; readonly required: readonly string[] },
): Promise<JsonObject> {
  const draftId = optString(args, "draftId");
  const existing = draftId ? await adapter.getDraft(draftId) : undefined;
  // Before its fields are read: a check on the merged payload may name them in its error.
  if (existing) assertDraftOwner(adapter, existing);
  const payload: Record<string, JsonValue> = {};
  for (const field of spec.fields) {
    const value = readField(args, field) ?? priorField(existing?.payload[field]);
    if (value !== undefined) payload[field] = value;
    else if (spec.required.includes(field)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${field} must be a non-empty string`);
  }
  if (draftId) payload.draftId = draftId;
  if (typeof args.revision === "number") payload.revision = args.revision;
  return payload;
}

/** One draft field of a call: `attendees` as a checked guest list, an event's `start` and `end` as a time with its offset, else a string. */
export function readField(args: JsonObject, field: string): JsonValue | undefined {
  if (field === "attendees") return readAttendees(args);
  return field === "start" || field === "end" ? readEventTime(args, field) : optString(args, field);
}

function priorField(value: JsonValue | undefined): JsonValue | undefined {
  return Array.isArray(value) || (typeof value === "string" && value) ? value : undefined;
}

/** Refuse another identity's draft: a host draft store may return one without checking its owner. */
export function assertDraftOwner(adapter: Pick<WorkAdapter, "identity">, draft: WorkDraft): void {
  if (draft.identityKey !== identityKey(adapter.identity)) throw new WorkToolError("ERR_PRISM_WORK_IDENTITY", "Draft identity mismatch");
}

/**
 * Text no plain address has, which mail software may read as another address than the policy sees: a second
 * `@`, or an RFC 2047 encoded word such as `=?utf-8?q?eve=40evil.example=2C?=@corp.example`.
 */
const AMBIGUOUS_ADDRESS = /=\?|@.*@/s;

/**
 * Refuse, with `ERR_PRISM_WORK_POLICY`, a payload that names anyone the recipient policy does not allow; no
 * policy allows none. It is asked about each address as the provider receives it, and about each part of one
 * (`recipients`), so an address hidden beside angle brackets does not pass as part of another.
 */
export function assertRecipientsAllowed(options: WorkToolsOptions, payload: JsonObject, recipients: readonly string[]): void {
  const policy = options.externalRecipients;
  for (const address of [...sentAddresses(payload), ...recipients]) {
    if (AMBIGUOUS_ADDRESS.test(address) || !policy?.allow(address)) {
      throw new WorkToolError("ERR_PRISM_WORK_POLICY", `External recipient denied: ${address}`);
    }
  }
}

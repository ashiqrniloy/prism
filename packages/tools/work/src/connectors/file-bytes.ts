import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { JsonObject } from "@arnilo/prism";
import type { ArtifactBodyRef, ArtifactBodyStore } from "@arnilo/prism/artifacts";
import { ignore } from "@arnilo/prism/util";
import { containSandboxPath, type WorkSandboxFilesystem } from "../tools/filesystem.js";
import { optString, reqString } from "./args.js";
import { WorkToolError } from "./errors.js";
import { beforeSend } from "./failures.js";

export interface UploadBytes {
  readonly bytes: Buffer;
  readonly contentHash: string;
  readonly name: string;
}

export function artifactRef(value: unknown): ArtifactBodyRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "artifact must be an artifact body reference");
  }
  const row = value as Record<string, unknown>;
  const string = (key: string, max = 2_048): string => {
    const field = row[key];
    if (typeof field !== "string" || !field || Buffer.byteLength(field, "utf8") > max) {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", `artifact.${key} must be a bounded non-empty string`);
    }
    return field;
  };
  const size = row.size;
  const version = row.version;
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "artifact size and version must be non-negative integers");
  }
  const hash = string("hash", 64).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "artifact.hash must be a SHA-256 hex digest");
  const accountId = row.accountId;
  const userId = row.userId;
  if (accountId !== undefined && (typeof accountId !== "string" || !accountId))
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "artifact.accountId must be a string");
  if (userId !== undefined && (typeof userId !== "string" || !userId))
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "artifact.userId must be a string");
  return {
    tenantId: string("tenantId", 512),
    artifactId: string("artifactId", 512),
    threadId: string("threadId", 512),
    version,
    mime: string("mime", 256),
    size,
    hash,
    ...(accountId === undefined ? {} : { accountId }),
    ...(userId === undefined ? {} : { userId }),
  };
}

/**
 * Read an upload's source bytes: an artifact body, or a `filePath` re-resolved through the
 * filesystem's contained-path rule and read with the byte cap. With no filesystem, `filePath`
 * is refused, so a draft can never name a host file outside the configured root.
 */
export async function readUploadBytes(
  args: JsonObject,
  bodies: ArtifactBodyStore | undefined,
  maxBytes: number,
  signal?: AbortSignal,
  filesystem?: WorkSandboxFilesystem,
): Promise<UploadBytes> {
  const artifact = args.artifact;
  const filePath = args.filePath;
  if ((artifact === undefined) === (filePath === undefined)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "provide exactly one of artifact or filePath");
  }
  if (artifact !== undefined) {
    if (!bodies) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "artifact requires a configured artifact body store");
    const ref = artifactRef(artifact);
    if (ref.size > maxBytes) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
    const bytes = await readStream(await bodies.get(ref, { signal }), maxBytes, signal);
    return { bytes, contentHash: sha256(bytes), name: reqString(args, "name") };
  }
  if (typeof filePath !== "string" || !filePath) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "filePath must be a non-empty string");
  if (isRemoteUrl(filePath)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "filePath must be a host-local path");
  if (!filesystem) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "filePath requires a configured filesystem");
  const contained = await containSandboxPath(filesystem, filePath);
  const bytes = await readContained(filesystem, contained, maxBytes, "filePath", signal);
  return { bytes, contentHash: sha256(bytes), name: basename(contained) };
}

/** Read the source of an upload about to be sent and check it against the draft's `contentHash`. */
export function readApprovedUpload(
  args: JsonObject,
  source: { readonly bodies?: ArtifactBodyStore; readonly filesystem?: WorkSandboxFilesystem },
  maxBytes: number,
  signal?: AbortSignal,
): Promise<UploadBytes> {
  return beforeSend(async () => {
    const upload = await readUploadBytes(args, source.bodies, maxBytes, signal, source.filesystem);
    assertContentHash(args, upload.contentHash);
    return upload;
  });
}

/**
 * Read and check an upload's source (see {@link readApprovedUpload}), and hand `run` a private `0600` copy of the verified bytes in a fresh `0700`
 * temp directory. The copy is removed when `run` settles, so a vendor binary that reads the file
 * itself can never see bytes other than the ones that were checked.
 */
export async function withVerifiedUploadCopy<T>(
  args: JsonObject,
  source: { readonly bodies?: ArtifactBodyStore; readonly filesystem?: WorkSandboxFilesystem },
  maxBytes: number,
  signal: AbortSignal | undefined,
  run: (copyPath: string) => Promise<T>,
  /** The name of the copy; default the source's own. */
  copyName?: string,
): Promise<T> {
  const { bytes, name, dir } = await beforeSend(async () => {
    const upload = await readApprovedUpload(args, source, maxBytes, signal);
    const name = copyName ?? basename(upload.name);
    if (!name || name === "." || name === "..") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "upload name must be a file name");
    return { bytes: upload.bytes, name, dir: await mkdtemp(join(tmpdir(), "prism-work-upload-")) };
  });
  try {
    const copyPath = join(dir, name);
    await beforeSend(() => writeFile(copyPath, bytes, { mode: 0o600, flag: "wx" }));
    return await run(copyPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Longest file name most file systems and drives take, in UTF-8 bytes. */
const MAX_FILE_NAME_BYTES = 255;

/**
 * The `name` an upload asks for, checked as one plain file name, or undefined when it asks for none. The
 * approver and the outbound check were shown it, so the file is stored under exactly this name.
 */
export function requestedFileName(args: JsonObject): string | undefined {
  const name = optString(args, "name");
  if (name === undefined) return undefined;
  if (name === "." || name === ".." || /[/\\\u0000-\u001f]/.test(name) || Buffer.byteLength(name, "utf8") > MAX_FILE_NAME_BYTES) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "name must be a plain file name, without a path");
  }
  return name;
}

export function assertContentHash(args: JsonObject, actual: string): void {
  const expected = args.contentHash;
  if (expected !== undefined && (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected) || expected !== actual)) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_DIGEST", "File content changed after draft approval");
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Read a contained path under the byte cap. A failure names `field`, never the host path. */
export async function readContained(
  filesystem: WorkSandboxFilesystem,
  path: string,
  maxBytes: number,
  field: "filePath" | "sandboxPath",
  signal?: AbortSignal,
): Promise<Buffer> {
  let bytes: Uint8Array;
  try {
    bytes = await filesystem.readFile(path, { maxBytes, signal });
  } catch (error) {
    if (error instanceof WorkToolError) throw error;
    if (error instanceof Error && /byte cap/.test(error.message)) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
    }
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${field} could not be read from the host`);
  }
  if (bytes.byteLength > maxBytes) throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
  return Buffer.from(bytes);
}

async function readStream(stream: ReadableStream<Uint8Array>, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(ignore("cancelling an over-limit file stream is best effort; the limit error is thrown"));
        throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "File exceeds byte limit");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

function isRemoteUrl(value: string): boolean {
  try {
    new URL(value);
    return !isAbsolute(value);
  } catch {
    return false;
  }
}

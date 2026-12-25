/**
 * Indexes the committed files of one local repository.
 *
 * Only git objects are read, never the working tree, so an uncommitted file, a symlink target or a path outside the
 * repository cannot be indexed. Git runs through the coding package's runner, which refuses a repository whose own
 * config names a program to run, and never contacts a remote.
 */
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import type { SourceAccessGrant } from "@arnilo/prism-memory-system/core";
import type { BoundGitRunner } from "@arnilo/prism-tools/coding";
import { DEFAULT_RAG_GLOB } from "../config.js";
import { RagLimitError, RagSyncCursorError, RagValidationError } from "../errors.js";
import { globToRegExp, parserFor } from "../index-sources.js";
import { DEFAULT_MAX_DOCUMENT_BYTES } from "../limits.js";
import type { KnowledgeChange } from "../sync.js";
import type { RagConnectorGrants } from "./config.js";
import {
  type ConnectorPage,
  type ConnectorSource,
  connectorSourceId,
  metadataLabel,
  parseCursorJson,
  type StoredHash,
} from "./contract.js";

export interface GitConnectorOptions {
  /** Prefix of every source id, for example `git:handbook/`. */
  readonly prefix: string;
  readonly path: string;
  readonly ref?: string;
  readonly glob?: string;
  readonly grants: RagConnectorGrants;
  readonly storedHash: StoredHash;
  readonly runner: () => Promise<BoundGitRunner>;
}

/** Bytes of a file listing git may print. The repository's author decides how long it is. */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;
/** The longest path the git connector indexes. Git itself sets no limit, and a longer one cannot be checked out anyway. */
const MAX_PATH_BYTES = 4096;
/** Room for git's own lines around the file contents of one read. */
const BATCH_LINE_BYTES = 256;
/** Regular files; a symlink (120000) or submodule (160000) is not indexed. */
const FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
/** Changes when the text extracted from the same blob would change, so stored files are read again. */
const HASH_VERSION = "git-1";
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** `target` is set while its pages are being applied; `base` is the last commit that was fully applied. */
interface GitCursor {
  readonly base?: string;
  readonly target?: string;
  readonly offset: number;
}

interface GitEntry {
  readonly path: string;
  /** Unset: the path is not a file any more. */
  readonly oid?: string;
}

interface Repository {
  readonly git: (args: readonly string[], options?: GitCallOptions) => Promise<Buffer>;
}

interface GitCallOptions {
  readonly signal?: AbortSignal;
  readonly stdin?: string;
  readonly maxOutputBytes?: number;
}

/** Git exited with an error. The message carries no output of git's: it can quote file names or config. */
class GitCommandError extends RagValidationError {}

export function createGitConnector(options: GitConnectorOptions): ConnectorSource {
  const matcher = globToRegExp(options.glob ?? DEFAULT_RAG_GLOB);
  const grants = (sourceId: string): SourceAccessGrant => ({
    sourceId,
    principalIds: options.grants.principalIds ?? [],
    groupIds: options.grants.groupIds ?? [],
    accessVersion: 1,
  });
  let repository: Promise<Repository> | undefined;
  /** The entries of the walk in progress, so every page of it reads one listing. */
  let walk: { readonly key: string; readonly entries: readonly GitEntry[] } | undefined;

  const entriesOf = async (
    repo: Repository,
    base: string | undefined,
    target: string,
    signal?: AbortSignal,
  ): Promise<readonly GitEntry[]> => {
    const key = `${base ?? ""}..${target}`;
    if (walk?.key !== key) {
      const all = base === undefined ? await listTree(repo, target, signal) : await listDiff(repo, base, target, signal);
      walk = { key, entries: all.filter(({ path }) => Buffer.byteLength(path) <= MAX_PATH_BYTES && matcher.test(path)) };
    }
    return walk.entries;
  };

  return {
    begin() {
      repository = undefined;
      walk = undefined;
    },
    async listChanges({ cursor: raw, limit, signal }): Promise<ConnectorPage> {
      const cursor = parseCursor(raw);
      repository ??= openRepository(options, signal);
      const repo = await repository;
      const target = cursor.target ?? (await resolveCommit(repo, options.ref ?? "HEAD", signal));
      if (target === cursor.base) return { changes: [], resumeCursor: encodeCursor({ base: target, offset: 0 }), done: true };
      await checkSavedCommits(repo, cursor, signal);
      const entries = await entriesOf(repo, cursor.base, target, signal);
      const end = cursor.offset + limit;
      const changes = await toChanges(repo, entries.slice(cursor.offset, end), { ...options, grants }, signal);
      const done = end >= entries.length;
      const resumeCursor = encodeCursor(done ? { base: target, offset: 0 } : { ...cursor, target, offset: end });
      const page = { changes, resumeCursor, done };
      return cursor.base === undefined ? { ...page, listing: done ? "complete" : "partial" } : page;
    },
  };
}

/** Checks that `path` itself is the repository: inside a plain subdirectory git would answer for the parent repository. */
async function openRepository(options: GitConnectorOptions, signal?: AbortSignal): Promise<Repository> {
  const runner = await options.runner();
  const root = await realpath(options.path).catch(() => {
    throw new RagValidationError("the repository path does not exist");
  });
  const env = {
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(root),
  };
  const git: Repository["git"] = async (args, call = {}) => {
    const result = await runner.exec({
      args,
      cwd: root,
      env,
      ...(call.signal ? { signal: call.signal } : {}),
      ...(call.stdin === undefined ? {} : { stdin: call.stdin }),
      ...(call.maxOutputBytes === undefined ? {} : { maxOutputBytes: call.maxOutputBytes }),
    });
    call.signal?.throwIfAborted();
    if (result.timedOut) throw new GitCommandError(`git ${args[0]} timed out`);
    if (result.exitCode !== 0) throw new GitCommandError(`git ${args[0]} failed with exit code ${result.exitCode}`);
    return result.stdout;
  };
  const call = signal ? { signal } : {};
  const [bare, directory] = lines(
    await git(["rev-parse", "--is-bare-repository", "--absolute-git-dir"], call).catch((error: unknown) => {
      if (!(error instanceof GitCommandError)) throw error;
      throw new RagValidationError("the path is not a git repository owned by the user the agent runs as");
    }),
  );
  const top = bare === "true" ? directory : lines(await git(["rev-parse", "--show-toplevel"], call))[0];
  if (top === undefined || (await realpath(top)) !== root)
    throw new RagValidationError("the path is not the top level of a git repository");
  return { git };
}

function lines(output: Buffer): string[] {
  return output.toString("utf8").split("\n").filter(Boolean);
}

async function resolveCommit(repo: Repository, ref: string, signal?: AbortSignal): Promise<string> {
  const output = await repo
    .git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], signal ? { signal } : {})
    .catch((error: unknown) => {
      if (!(error instanceof GitCommandError)) throw error;
      throw new RagValidationError(`the repository has no commit at ${JSON.stringify(ref)}`);
    });
  const commit = lines(output)[0] ?? "";
  if (!OBJECT_ID.test(commit)) throw new RagValidationError("git returned no commit id");
  return commit;
}

/** After history was rewritten and collected, or the clone was made again, the saved commits mean nothing any more. */
async function checkSavedCommits(repo: Repository, { base, target }: GitCursor, signal?: AbortSignal): Promise<void> {
  for (const commit of [base, target]) {
    if (commit !== undefined && !(await hasCommit(repo, commit, signal))) throw new RagSyncCursorError("the last synced commit is gone");
  }
}

async function hasCommit(repo: Repository, commit: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await repo.git(["cat-file", "-e", `${commit}^{commit}`], signal ? { signal } : {});
    return true;
  } catch (error) {
    if (error instanceof GitCommandError) return false;
    throw error;
  }
}

/** Every file of a commit: `<mode> <type> <oid>\t<path>` records. */
async function listTree(repo: Repository, commit: string, signal?: AbortSignal): Promise<GitEntry[]> {
  const output = await repo.git(["ls-tree", "-r", "-z", "--full-tree", commit], {
    maxOutputBytes: MAX_LISTING_BYTES,
    ...(signal ? { signal } : {}),
  });
  const entries: GitEntry[] = [];
  for (const record of output.toString("utf8").split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode = "", , oid = ""] = record.slice(0, tab).split(" ");
    if (FILE_MODES.has(mode)) entries.push({ path: record.slice(tab + 1), oid });
  }
  return entries;
}

/** The files that differ: `:<old mode> <new mode> <old oid> <new oid> <status>` and the path, each ending in NUL. */
async function listDiff(repo: Repository, base: string, target: string, signal?: AbortSignal): Promise<GitEntry[]> {
  const output = await repo.git(
    ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", base, target],
    { maxOutputBytes: MAX_LISTING_BYTES, ...(signal ? { signal } : {}) },
  );
  const fields = output.toString("utf8").split("\0");
  const entries: GitEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode = "", , oid = ""] = (fields[i] ?? "").split(" ");
    const path = fields[i + 1] ?? "";
    entries.push(FILE_MODES.has(mode) ? { path, oid } : { path });
  }
  return entries;
}

interface ChangeContext {
  readonly prefix: string;
  readonly grants: (sourceId: string) => SourceAccessGrant;
  readonly storedHash: StoredHash;
}

async function toChanges(
  repo: Repository,
  entries: readonly GitEntry[],
  context: ChangeContext,
  signal?: AbortSignal,
): Promise<KnowledgeChange[]> {
  const unchanged = new Set<GitEntry>();
  const unread = new Set<string>();
  for (const entry of entries) {
    if (entry.oid === undefined) continue;
    const stored = await context.storedHash(connectorSourceId(context.prefix, entry.path), signal);
    if (stored === contentHash(entry.oid)) unchanged.add(entry);
    else unread.add(entry.oid);
  }
  const blobs = await readBlobs(repo, unread, signal);
  const changes: KnowledgeChange[] = [];
  for (const entry of entries) {
    const sourceId = connectorSourceId(context.prefix, entry.path);
    if (entry.oid === undefined) changes.push({ kind: "delete", sourceId });
    // The stored text is this blob's already; writing the grants again applies a changed config.
    else if (unchanged.has(entry)) changes.push({ kind: "acl", sourceId, grants: context.grants(sourceId) });
    else changes.push(await fileChange(entry.path, entry.oid, sourceId, blobs.get(entry.oid), context, signal));
  }
  return changes;
}

async function fileChange(
  path: string,
  oid: string,
  sourceId: string,
  data: Buffer | undefined,
  context: ChangeContext,
  signal?: AbortSignal,
): Promise<KnowledgeChange> {
  const text = data === undefined ? undefined : await parseFile(path, data, signal);
  // Too large, not text, or missing from a partial clone: the old text must not stay readable.
  if (text === undefined) return { kind: "withhold", sourceId, freshness: "unavailable" };
  return {
    kind: "upsert",
    sourceId,
    text,
    contentHash: contentHash(oid),
    grants: context.grants(sourceId),
    metadata: { path: metadataLabel(path) },
  };
}

async function parseFile(path: string, data: Buffer, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return (await parserFor(path).parse({ uri: path, data }, signal ? { signal } : {})).text;
  } catch (error) {
    if (error instanceof RagValidationError || error instanceof RagLimitError) return undefined;
    throw error;
  }
}

/** The contents of the blobs under the document size limit, read by object id with one git process. */
async function readBlobs(repo: Repository, oids: ReadonlySet<string>, signal?: AbortSignal): Promise<ReadonlyMap<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  if (oids.size === 0) return blobs;
  const call = signal ? { signal } : {};
  const sizes = lines(await repo.git(["cat-file", "--batch-check"], { ...call, stdin: `${[...oids].join("\n")}\n` })).flatMap((line) => {
    const [oid = "", type, size] = line.split(" ");
    return type === "blob" && Number(size) <= DEFAULT_MAX_DOCUMENT_BYTES ? [{ oid, size: Number(size) }] : [];
  });
  if (sizes.length === 0) return blobs;
  const output = await repo.git(["cat-file", "--batch"], {
    ...call,
    stdin: `${sizes.map(({ oid }) => oid).join("\n")}\n`,
    maxOutputBytes: sizes.reduce((total, { size }) => total + size + BATCH_LINE_BYTES, 0),
  });
  // `<oid> blob <size>\n<contents>\n` per object, in the order asked for.
  let at = 0;
  for (const { oid, size } of sizes) {
    const start = output.indexOf(10, at) + 1;
    if (start === 0 || output.toString("latin1", at, start - 1) !== `${oid} blob ${size}`)
      throw new RagValidationError("git returned an unexpected object");
    blobs.set(oid, output.subarray(start, start + size));
    at = start + size + 1;
  }
  return blobs;
}

function contentHash(oid: string): string {
  return createHash("sha256").update(`${HASH_VERSION}\0${oid}`).digest("hex");
}

function encodeCursor(cursor: GitCursor): string {
  return JSON.stringify({ v: 1, ...cursor });
}

function parseCursor(raw: string | undefined): GitCursor {
  if (raw === undefined) return { offset: 0 };
  const { base, target, offset } = parseCursorJson(raw);
  if (!isCommit(base) || !isCommit(target) || !Number.isSafeInteger(offset) || (offset as number) < 0) throw new RagSyncCursorError();
  return { ...(base ? { base } : {}), ...(target ? { target } : {}), offset: offset as number };
}

function isCommit(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && OBJECT_ID.test(value));
}

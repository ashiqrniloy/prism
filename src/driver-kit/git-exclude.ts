import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ignore } from "../util/ignore.js";
import { DriverError } from "./errors.js";

/** The slice of `node:fs/promises` the exclude helper uses, injectable for tests. */
export type GitExcludeFs = Pick<typeof nodeFs, "readFile" | "mkdir" | "lstat" | "open" | "rename" | "rm">;

/** One owner's marked block in a worktree's `info/exclude`. */
export interface ExcludeBlock {
  /** The exclude file the block lives in. For a linked worktree this is the git common directory. */
  readonly path: string;
  /** The lines this owner wrote. */
  readonly lines: readonly string[];
  /** Removes this owner's block and nothing else. Idempotent. */
  dispose(): Promise<void>;
}

const OWNER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const notGit = (): never => {
  throw new DriverError("worktree_not_git", "the worktree has no git directory");
};

const begin = (id: string): string => `# prism-overlay ${id} begin`;
const end = (id: string): string => `# prism-overlay ${id} end`;

/**
 * The `info/exclude` path git reads for `worktree`. A main worktree uses its own
 * `<worktree>/.git/info/exclude`; a linked worktree's `.git` is a file naming a per-worktree git
 * directory whose `commondir` names the git common directory — the file git actually reads is
 * `<commondir>/info/exclude`, outside the worktree. That is expected, not an escape.
 */
export async function resolveGitExclude(worktree: string, options: { fs?: GitExcludeFs } = {}): Promise<string> {
  const fs = options.fs ?? nodeFs;
  const dotGit = join(resolve(worktree), ".git");
  let handle: Awaited<ReturnType<GitExcludeFs["open"]>>;
  try {
    handle = await fs.open(dotGit, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") notGit();
    throw error;
  }
  let text: string;
  try {
    const stat = await handle.stat();
    if (stat.isDirectory()) return join(dotGit, "info", "exclude");
    if (!stat.isFile()) notGit();
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const gitdir = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text)?.[1] ?? notGit();
  const gitDir = resolve(dirname(dotGit), gitdir);
  await assertGitDir(fs, gitDir);
  try {
    const common = resolve(gitDir, ((await fs.readFile(join(gitDir, "commondir"), "utf8")) as string).trim());
    await assertGitDir(fs, common);
    return join(common, "info", "exclude");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return join(gitDir, "info", "exclude");
}

/** A git directory carries `HEAD`; a `.git` file pointing at `/etc` or the like fails closed. */
async function assertGitDir(fs: GitExcludeFs, dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => notGit());
  if (!stat.isDirectory()) notGit();
  await fs.lstat(join(dir, "HEAD")).catch(() => notGit());
}

/** Splits into lines and drops trailing blanks, so a rewrite is stable. */
async function readLines(fs: GitExcludeFs, path: string): Promise<string[]> {
  let text: string;
  try {
    text = (await fs.readFile(path, "utf8")) as string;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Writes through a temp file plus `rename`, so a reader never sees a half-written file. Mode `0644`. */
async function writeLines(fs: GitExcludeFs, path: string, lines: readonly string[]): Promise<void> {
  const temp = `${path}.prism-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await fs.open(temp, "wx", 0o644);
    try {
      await handle.writeFile(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
      await handle.chmod(0o644);
    } finally {
      await handle.close();
    }
    await fs.rename(temp, path);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 30_000;

/**
 * Runs `body` holding `<exclude>.prism-lock` (`O_CREAT|O_EXCL`), so concurrent writers in other
 * processes or worktrees never lose a block. Not git's `.lock` name, which would block git itself.
 * A lock older than 30 s is stale and taken over; one not acquired in 2 s fails closed.
 */
async function withExcludeLock<T>(fs: GitExcludeFs, path: string, body: () => Promise<T>): Promise<T> {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.prism-lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await fs.open(lock, "wx", 0o600)).close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await fs.lstat(lock).catch(ignore("the lock may vanish between create and lstat; retry the loop"));
    if (stat !== undefined && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
      await fs.rm(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new DriverError("profile_invalid", "exclude file busy: another writer holds its lock");
    await new Promise((done) => setTimeout(done, 5 + Math.random() * 15));
  }
  try {
    return await body();
  } finally {
    await fs.rm(lock, { force: true });
  }
}

function union(a: readonly string[], b: readonly string[]): string[] {
  const out = [...a];
  const have = new Set(a);
  for (const line of b) {
    if (!have.has(line)) {
      have.add(line);
      out.push(line);
    }
  }
  return out;
}

function blockBounds(lines: readonly string[], id: string): { from: number; to: number; innerTo: number } | undefined {
  const from = lines.indexOf(begin(id));
  if (from === -1) return undefined;
  const at = lines.indexOf(end(id), from + 1);
  // A truncated block (no end marker, for example after a crash) owns the rest of the file.
  return at === -1 ? { from, to: lines.length, innerTo: lines.length } : { from, to: at + 1, innerTo: at };
}

/**
 * Writes `paths` as one marked block owned by `id`, unioning with an existing block for the same
 * owner so repeated calls do not duplicate lines. The returned `dispose` removes only that block;
 * lines inside another owner's block and unmarked user lines are never touched.
 */
export async function writeExcludeBlock(
  worktree: string,
  id: string,
  paths: readonly string[],
  options: { fs?: GitExcludeFs } = {},
): Promise<ExcludeBlock> {
  const fs = options.fs ?? nodeFs;
  if (!OWNER_ID.test(id)) throw new DriverError("profile_invalid", "overlay ids are 1-128 characters of letters, digits, '.', '_' or '-'");
  for (const line of paths) {
    if (line.includes("\n") || line.includes("\r")) throw new DriverError("profile_invalid", "exclude lines must be single lines");
  }
  const path = await resolveGitExclude(worktree, options);
  // Re-read under the lock: another writer may have changed the file since any earlier read.
  const merged = await withExcludeLock(fs, path, async () => {
    const lines = await readLines(fs, path);
    const bounds = blockBounds(lines, id);
    const existing = bounds === undefined ? [] : lines.slice(bounds.from + 1, bounds.innerTo);
    const out = union(existing, paths);
    if (bounds === undefined) lines.push(begin(id), ...out, end(id));
    else lines.splice(bounds.from, bounds.to - bounds.from, begin(id), ...out, end(id));
    await writeLines(fs, path, lines);
    return out;
  });
  return { path, lines: merged, dispose: () => removeExcludeBlock(path, id, options) };
}

/** Removes the block `id` owns from the exclude file at `path`, and nothing else. */
export async function removeExcludeBlock(path: string, id: string, options: { fs?: GitExcludeFs } = {}): Promise<void> {
  const fs = options.fs ?? nodeFs;
  await withExcludeLock(fs, path, async () => {
    const lines = await readLines(fs, path);
    const bounds = blockBounds(lines, id);
    if (bounds === undefined) return;
    lines.splice(bounds.from, bounds.to - bounds.from);
    await writeLines(fs, path, lines);
  });
}

/** The lines inside the blocks at `lines` of owners other than `id`. */
function otherBlockLines(lines: readonly string[], id: string): Set<string> {
  const others = new Set<string>();
  let owner: string | undefined;
  for (const line of lines) {
    const marker = /^# prism-overlay (\S+) (begin|end)$/.exec(line);
    if (marker !== null) owner = marker[2] === "begin" ? marker[1] : undefined;
    else if (owner !== undefined && owner !== id) others.add(line);
  }
  return others;
}

/**
 * The lines inside the block `id` owns at `path`, and those inside other owners' blocks; undefined when `id` has no
 * block. `path` is not trusted: anything but a regular `info/exclude` file of a real git directory reads as no block,
 * and nothing is created.
 */
export async function readExcludeBlock(
  path: string,
  id: string,
): Promise<{ readonly own: readonly string[]; readonly others: ReadonlySet<string> } | undefined> {
  const info = dirname(path);
  if (basename(path) !== "exclude" || basename(info) !== "info") return undefined;
  try {
    await assertGitDir(nodeFs, dirname(info));
    if (!(await nodeFs.lstat(info)).isDirectory() || !(await nodeFs.lstat(path)).isFile()) return undefined;
  } catch {
    // The repository, or its exclude file, is gone: no block is left to remove.
    return undefined;
  }
  const lines = await readLines(nodeFs, path);
  const bounds = blockBounds(lines, id);
  if (bounds === undefined) return undefined;
  return { own: lines.slice(bounds.from + 1, bounds.innerTo), others: otherBlockLines(lines, id) };
}

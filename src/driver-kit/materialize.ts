import * as nodeFs from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Skill, SkillRegistry } from "../contracts-core/agent.js";
import { type ContainedPathOk, type ContainedPathResolver, createContainedPathResolver } from "../node/contained-path.js";
import type { DriverDescriptor } from "./descriptor.js";
import { DriverError } from "./errors.js";
import { type ExcludeBlock, resolveGitExclude, writeExcludeBlock } from "./git-exclude.js";

/** The slice of `node:fs/promises` the materializer uses, injectable for tests. */
export type MaterializeFs = Pick<
  typeof nodeFs,
  "mkdir" | "readFile" | "writeFile" | "rm" | "readdir" | "lstat" | "chmod" | "realpath" | "open" | "rename"
>;

export interface MaterializedFile {
  readonly path: string;
  readonly content: string;
}

export interface RunDirectory {
  readonly path: string;
  /**
   * Writes a private file under the run directory; paths that escape it throw. Bytes are written
   * as given. `mode` is `0o600` (the default) or `0o700` for an executable; any other mode throws.
   */
  writeFile(rel: string, content: string | Uint8Array, options?: { readonly mode?: 0o600 | 0o700 }): Promise<string>;
  /** Writes files into a worktree and lists each in `.git/info/exclude`. Removed on dispose. */
  overlay(worktree: string, files: readonly MaterializedFile[]): Promise<readonly string[]>;
  /** Removes overlay files, the exclude lines this run added, and the directory. Idempotent. */
  dispose(): Promise<void>;
}

export interface RunDirectoryOptions {
  readonly fs?: MaterializeFs;
}

const bad = (message: string): never => {
  throw new DriverError("profile_invalid", message);
};

const resolverFor = (fs: MaterializeFs, root: string): ContainedPathResolver =>
  createContainedPathResolver({ roots: [root], links: "refuse", fs: { lstat: (p) => fs.lstat(p), realpath: (p) => fs.realpath(p) } });

/**
 * Resolves a relative name under the resolver's root with links refused: `..`, absolute names, a path
 * outside the root, and a symbolic link anywhere between the root and the file all fail closed.
 */
async function contain(resolver: ContainedPathResolver, rel: string, kind: "materialized" | "overlay"): Promise<ContainedPathOk> {
  if (rel === "" || isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) bad("materialized paths must stay inside their root");
  const result = await resolver.resolve(rel);
  if (result.ok) return result;
  if (result.reason === "link_refused" || result.reason === "dangling_link") bad(`${kind} path passes through a symbolic link: ${rel}`);
  if (result.reason === "outside_roots") bad("materialized paths must stay inside their root");
  return bad(`${kind} path cannot be resolved: ${rel}`);
}

const conflict = (rel: string): never => {
  throw new DriverError("overlay_conflict", `overlay would replace an existing worktree file: ${rel}`);
};

const errorCode = (error: unknown): unknown =>
  error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;

/**
 * A private (`0700`) per-run directory at `<profileHome>/runs/<runId>`. Every path is built
 * from that directory or a worktree plus a validated relative name; nothing is symlinked, and
 * no write passes through a symlink. An overlay never replaces a file it did not create.
 */
export async function createRunDirectory(profileRoot: string, runId: string, options: RunDirectoryOptions = {}): Promise<RunDirectory> {
  const fs = options.fs ?? nodeFs;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) bad("run ids are 1-128 characters of letters, digits, '.', '_' or '-'");
  const root = resolve(profileRoot, "runs", runId);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.chmod(root, 0o700);
  const own = resolverFor(fs, root);
  const overlays: { worktree: string; files: string[]; exclude?: ExcludeBlock }[] = [];
  /** Worktree files this directory created; only these may be rewritten or removed. */
  const created = new Set<string>();
  let disposed = false;

  const writeAt = async (path: string, content: string | Uint8Array, flag: "w" | "wx" = "w", mode = 0o600): Promise<void> => {
    await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await fs.writeFile(path, content, { mode, flag });
  };

  return {
    path: root,
    async writeFile(rel, content, options = {}) {
      const mode = options.mode ?? 0o600;
      if (mode !== 0o600 && mode !== 0o700) bad("run directory files are mode 0600 or 0700");
      const { path } = await contain(own, rel, "materialized");
      await writeAt(path, content, "w", mode);
      // `mode` applies only on create; a rewrite of an existing file sets it explicitly.
      await fs.chmod(path, mode);
      return path;
    },
    async overlay(worktree, files) {
      const wt = resolve(worktree);
      // Validate the exclude location before writing anything, so a `.git` pointing elsewhere fails closed.
      await resolveGitExclude(wt, { fs });
      const resolver = resolverFor(fs, wt);
      // Plan every file before writing any: a link or an existing file fails the whole overlay.
      const plan = new Map<string, { rel: string; line: string; content: string; fresh: boolean }>();
      for (const file of files) {
        const target = await contain(resolver, file.path, "overlay");
        const mine = created.has(target.path);
        if (target.exists && !mine && !plan.has(target.path)) conflict(file.path);
        const line = `/${target.relative.split("\\").join("/")}`;
        plan.set(target.path, { rel: file.path, line, content: file.content, fresh: !mine });
      }
      const written: string[] = [];
      let exclude: ExcludeBlock | undefined;
      try {
        for (const [path, entry] of plan) {
          try {
            // `wx` refuses a file (or link) that appeared after the plan was made.
            await writeAt(path, entry.content, entry.fresh ? "wx" : "w");
          } catch (error) {
            if (errorCode(error) === "EEXIST") conflict(entry.rel);
            throw error;
          }
          if (entry.fresh) written.push(path);
        }
        const lines = [...plan.values()].map((entry) => entry.line);
        if (lines.length > 0) exclude = await writeExcludeBlock(wt, runId, lines, { fs });
      } catch (error) {
        for (const path of written.reverse()) await fs.rm(path, { force: true });
        throw error;
      }
      for (const path of written) created.add(path);
      overlays.push({ worktree: wt, files: written, ...(exclude ? { exclude } : {}) });
      return [...plan.keys()];
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const record of overlays.reverse()) {
        // Only files this directory created are listed; a pre-existing worktree file is never removed.
        for (const file of record.files) await fs.rm(file, { force: true });
        await record.exclude?.dispose();
      }
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

/** Fails closed when strict isolation needs a worktree the run does not have. */
export function assertIsolation(
  descriptor: Pick<DriverDescriptor, "controls">,
  run: { readonly isolation?: "strict" | "inherit"; readonly worktree?: string },
): { readonly isolation: "strict" | "inherit"; readonly mechanism: DriverDescriptor["controls"]["isolation"] } {
  const isolation = run.isolation ?? "strict";
  const mechanism = descriptor.controls.isolation;
  if (isolation === "strict" && mechanism === "workspace-files" && run.worktree === undefined) {
    throw new DriverError("worktree_required", "strict isolation with a workspace-files driver needs a worktree", "isolation");
  }
  return { isolation, mechanism };
}

export interface MaterializedSkills {
  /** Directory holding one `<name>/SKILL.md` per selected skill. */
  readonly root: string;
  readonly pathToSkill: Map<string, string>;
  /** Extra files the layout callback returned, as written. */
  readonly extra: readonly string[];
}

export type SkillLayout = (out: {
  root: string;
  pathToSkill: ReadonlyMap<string, string>;
}) => readonly MaterializedFile[] | Promise<readonly MaterializedFile[]>;

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SKILL_BYTES = 64 * 1024 * 1024;

interface CopyBudget {
  readonly skill: string;
  n: number;
  bytes: number;
}

const overBytes = (budget: CopyBudget, size: number, what: string): void => {
  if (size > MAX_FILE_BYTES) bad(`skill "${budget.skill}" has a resource file over the 16 MiB cap: ${what}`);
  if (budget.bytes + size > MAX_SKILL_BYTES) bad(`skill "${budget.skill}" is over the 64 MiB resource cap`);
};

/** Copies bytes, not text; a file with the owner exec bit is written `0700`, others `0600`. */
async function copyTree(fs: MaterializeFs, from: string, to: RunDirectory, rel: string, budget: CopyBudget): Promise<void> {
  for (const entry of (await fs.readdir(from, { withFileTypes: true })) as import("node:fs").Dirent[]) {
    // Content is copied, never linked; links and special files are skipped.
    if (entry.isSymbolicLink()) continue;
    const src = join(from, entry.name);
    const dest = `${rel}/${entry.name}`;
    if (entry.isDirectory()) await copyTree(fs, src, to, dest, budget);
    else if (entry.isFile()) {
      if (++budget.n > MAX_FILES) bad(`skill "${budget.skill}" has too many resource files`);
      const stat = await fs.lstat(src);
      if (!stat.isFile()) continue;
      // The size is checked before the read, and again after it in case the file grew.
      overBytes(budget, stat.size, dest);
      const bytes = (await fs.readFile(src)) as Uint8Array;
      overBytes(budget, bytes.byteLength, dest);
      budget.bytes += bytes.byteLength;
      await to.writeFile(dest, bytes, { mode: stat.mode & 0o100 ? 0o700 : 0o600 });
    }
  }
}

/**
 * Writes the selected skills in the neutral `skill-dirs` layout under the run directory.
 * `selection` is `"all"` or skill names; an unknown name fails with `unknown_skill`.
 */
export async function materializeSkills(
  dir: RunDirectory,
  registry: Pick<SkillRegistry, "get" | "list">,
  selection: "all" | readonly string[],
  layout?: SkillLayout,
  options: RunDirectoryOptions = {},
): Promise<MaterializedSkills> {
  const fs = options.fs ?? nodeFs;
  const skills: Skill[] = [];
  if (selection === "all") skills.push(...registry.list());
  else {
    for (const name of selection) {
      const skill = registry.get(name);
      if (skill === undefined) throw new DriverError("unknown_skill", `skill "${name}" is not registered`);
      skills.push(skill);
    }
  }
  const pathToSkill = new Map<string, string>();
  for (const skill of skills) {
    if (!SKILL_NAME.test(skill.name)) bad("skill names are 1-64 characters of letters, digits, '.', '_' or '-'");
    const base = `skills/${skill.name}`;
    if (skill.path !== undefined) {
      const budget: CopyBudget = { skill: skill.name, n: 0, bytes: 0 };
      await copyTree(fs, dirname(skill.path), dir, base, budget);
    } else {
      const header = `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description ?? "")}\n---\n\n`;
      await dir.writeFile(`${base}/SKILL.md`, `${header}${skill.instructions ?? ""}\n`);
    }
    pathToSkill.set(skill.name, join(dir.path, base, "SKILL.md"));
  }
  const root = join(dir.path, "skills");
  const extra: string[] = [];
  if (layout !== undefined) {
    for (const file of await layout({ root, pathToSkill })) extra.push(await dir.writeFile(file.path, file.content));
  }
  return { root, pathToSkill, extra };
}

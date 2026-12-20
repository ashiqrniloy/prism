import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isJsonObject } from "../config.js";
import type { ContributionFileKind, DiscoveredContribution, DiscoveredDeclaration, JsonObject, Skill } from "../contracts.js";
import { parseSkillFile } from "../contribution-parsing.js";
import { estimateTextBytes } from "../models/estimate.js";
import { PackageLoadError } from "../packages/errors.js";
import type { PermissionPolicy, TrustPolicy } from "../security.js";
import { assertPermission } from "../security.js";
import { HARD_MAX_SKILL_INSTRUCTION_BYTES } from "../skill-disclosure.js";
import { type ContainedPathFs, createContainedPathResolver } from "./contained-path.js";

const NODE_CONTAINED_FS: ContainedPathFs = { lstat, realpath: (path) => realpath(path) };

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as { code?: unknown }).code === code;
}

/** One scan root: realpath'd once, then one `realpath` per entry directory and one per file. */
interface ScanRoot {
  /** The real entry directory, or `undefined` when it is missing or escapes the scan root (links resolved). */
  entry(dir: string): Promise<{ readonly real: string; readonly root: string } | undefined>;
  /** The real `<realDir>/<file>`, or `undefined` when missing (a non-directory entry gives `ENOTDIR`) or outside `within`. */
  file(realDir: string, file: string, within: string): Promise<string | undefined>;
}

function scanRoot(root: string, fs: ContainedPathFs = NODE_CONTAINED_FS): ScanRoot {
  const resolver = createContainedPathResolver({ roots: [root], fs, mustExist: true });
  return {
    async entry(dir) {
      const contained = await resolver.resolve(dir);
      return contained.ok ? { real: contained.path, root: contained.root } : undefined;
    },
    async file(realDir, file, within) {
      let real: string;
      try {
        real = await fs.realpath(join(realDir, file));
      } catch {
        return undefined; // missing, not a directory, or unreadable: skipped, as the resolver refuses
      }
      const rel = relative(within, real);
      return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? real : undefined;
    },
  };
}

type BoundedRead = { readonly text: string } | "absent" | "too_large";

const READ_CHUNK = 64 * 1024;

/**
 * Plan 256 Task 7: open without blocking (a FIFO opens and is refused), check the type and size on the
 * open handle, then read at most `maxBytes + 1` bytes, so a file that grows after the check is still capped.
 * `"absent"` for a missing path or anything but a regular file (FIFO, socket, device, directory).
 */
async function readBoundedRegularFile(path: string, maxBytes: number): Promise<BoundedRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT") || isNodeErrorCode(error, "ENOTDIR")) return "absent";
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "absent";
    if (info.size > maxBytes) return "too_large";
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const want = Math.min(READ_CHUNK, maxBytes + 1 - total);
      const buffer = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(buffer, 0, want, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) return "too_large";
    return { text: Buffer.concat(chunks, total).toString("utf8") };
  } finally {
    await handle.close();
  }
}

export interface DiscoveryRoot {
  readonly dir: string;
  readonly origin: "global" | "workspace";
  readonly layout?: "kind-dir" | "flat";
}

export interface DiscoveryOptions {
  readonly kinds: readonly ContributionFileKind[];
  /** Workspace root. Scans `<root>/.agents/<kind>s/<name>/`. Gated by `trust`. Appended after any `roots`. */
  readonly workspaceRoot?: string;
  /** Explicit roots with origin and layout. Evaluated in order; later entries override earlier by `kind/name`. */
  readonly roots?: readonly DiscoveryRoot[];
  readonly permission?: PermissionPolicy;
  readonly trust?: TrustPolicy;
  /** Per-skill byte cap (the agent's `ceilings.skillInstructionBytes`); defaults to `HARD_MAX_SKILL_INSTRUCTION_BYTES`. Oversize skills are skipped. */
  readonly maxSkillBytes?: number;
  /** The filesystem slice the containment checks read through (`lstat`, `realpath`); `node:fs/promises` by default. */
  readonly fs?: ContainedPathFs;
}

/**
 * Discover contributions on disk. Scans configured roots and/or the workspace `.agents/` tree.
 * One `readdir` per kind-root; no `import()`. Inert output —
 * executable behavior is host-owned.
 */
export async function discoverContributions(options: DiscoveryOptions): Promise<readonly DiscoveredContribution[]> {
  const kinds = options.kinds;
  const merged = new Map<string, DiscoveredContribution>();

  if (options.roots) {
    for (const root of options.roots) {
      for (const kind of kinds) {
        const scanDir = root.layout === "flat" ? root.dir : join(root.dir, kindDirName(kind));
        const entries = await scanDirectoryEntries(scanDir, kind, root.origin, options);
        for (const c of entries) merged.set(`${c.kind}/${c.name}`, c);
      }
    }
  }

  if (options.workspaceRoot) {
    for (const kind of kinds) {
      const scanDir = join(options.workspaceRoot, ".agents", kindDirName(kind));
      const entries = await scanDirectoryEntries(scanDir, kind, "workspace", options);
      for (const c of entries) merged.set(`${c.kind}/${c.name}`, c);
    }
  }

  return [...merged.values()];
}

// ponytail: single-level named-subdir scan; nested layouts would need a recursive walk if added later.
async function scanDirectoryEntries(
  scanDir: string,
  kind: ContributionFileKind,
  origin: "global" | "workspace",
  options: DiscoveryOptions,
): Promise<readonly DiscoveredContribution[]> {
  if (options.trust) {
    const decision = await options.trust.check({ kind: "project", target: scanDir });
    if (!decision.trusted) return []; // untrusted root: skip, no throw
  }

  let names: readonly string[];
  try {
    names = await readdir(scanDir);
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return []; // missing kind root is normal
    throw error;
  }

  // One resolver per scan: the root is realpath'd once; each entry costs one realpath for its
  // directory and one for its file. A non-directory entry fails the file realpath (`ENOTDIR`) and is skipped.
  const root = scanRoot(scanDir, options.fs);
  const fileName = kind === "skill" ? "SKILL.md" : "manifest.json";
  const out: DiscoveredContribution[] = [];
  for (const name of names) {
    const dir = resolve(scanDir, name);
    // Symlinks escaping the kind root are excluded via realpath containment.
    const entry = await root.entry(dir);
    if (entry === undefined) continue;
    const real = await root.file(entry.real, fileName, entry.real);
    if (real === undefined) continue;

    await assertPermission(options.permission, { kind: "resource", action: "load", target: dir });
    const path = resolve(dir, fileName);
    const found =
      kind === "skill"
        ? await readSkillEntry(real, path, origin, options.maxSkillBytes ?? HARD_MAX_SKILL_INSTRUCTION_BYTES)
        : await readManifestEntry(real, path, name, kind, origin);
    if (found) out.push(found);
  }
  return out;
}

async function readSkillEntry(
  real: string,
  path: string,
  origin: "global" | "workspace",
  maxSkillBytes: number,
): Promise<DiscoveredContribution | undefined> {
  const read = await readBoundedRegularFile(real, maxSkillBytes);
  if (typeof read === "string") return undefined; // absent, not a regular file, or oversize: skip, never fail the scan
  const skill = parseSkillFile(read.text, path);
  if (typeof skill.instructions === "string" && estimateTextBytes(skill.instructions) > maxSkillBytes) return undefined;
  return { kind: "skill", name: skill.name, origin, path, skill };
}

async function readManifestEntry(
  real: string,
  path: string,
  fallbackName: string,
  kind: ContributionFileKind,
  origin: "global" | "workspace",
): Promise<DiscoveredContribution | undefined> {
  const text = await readOptionalFile(real);
  if (text === undefined) return undefined;
  const declaration = parseManifestDeclaration(text, path, kind, fallbackName);
  return { kind, name: declaration.name, origin, path, declaration };
}

// ponytail: Phase 31 — exported so the system/project prompt file loader reuses this ENOENT-tolerant read.
export async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export interface LoadSkillDirectoryOptions {
  /** Per-file byte cap (the agent's `ceilings.skillInstructionBytes`); defaults to `HARD_MAX_SKILL_INSTRUCTION_BYTES` (262 144). */
  readonly maxSkillBytes?: number;
}

/**
 * Load a host-supplied `<directory>/<name>/SKILL.md` tree (an upstream persona
 * or provider checkout) into inert {@link Skill} values. Bounded per file,
 * symlink-contained, and deterministic (sorted by directory name); nothing is
 * auto-activated — the host registers the result through `api.registerSkill` or
 * its own loader.
 *
 * Throws when `directory` is unreadable or a SKILL.md exceeds the cap (checked
 * before reading). A subdirectory without SKILL.md, one whose SKILL.md is not a
 * regular file (FIFO, socket, device, directory), or a symlink escaping
 * `directory` is skipped.
 */
export async function loadSkillDirectory(directory: string, options: LoadSkillDirectoryOptions = {}): Promise<readonly Skill[]> {
  const maxBytes = options.maxSkillBytes ?? HARD_MAX_SKILL_INSTRUCTION_BYTES;
  const resolvedDir = resolve(directory);
  let names: readonly string[];
  try {
    names = await readdir(resolvedDir);
  } catch (error) {
    throw new Error(`No readable skill directory at ${directory}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const root = scanRoot(resolvedDir);
  const skills: Skill[] = [];
  for (const name of [...names].sort()) {
    const dir = resolve(resolvedDir, name);
    const entry = await root.entry(dir);
    if (entry === undefined) continue;
    const real = await root.file(entry.real, "SKILL.md", entry.root);
    if (real === undefined) continue;
    const path = resolve(dir, "SKILL.md");
    const read = await readBoundedRegularFile(real, maxBytes);
    if (read === "absent") continue;
    if (read === "too_large") throw new PackageLoadError("skill_too_large", `Skill ${name}: file exceeds ${maxBytes} byte cap`);
    const skill = parseSkillFile(read.text, path);
    if (typeof skill.instructions === "string" && estimateTextBytes(skill.instructions) > maxBytes) {
      throw new PackageLoadError("skill_too_large", `Skill ${skill.name} instructions exceed the ${maxBytes} byte cap.`);
    }
    skills.push(skill);
  }
  return skills;
}

// --- Internal helpers. ---
// ponytail: parseSkillFile/parseAgentFile live in ../contribution-parsing.ts (core, fs-free); this
// Node module owns directory walking + manifest.json parsing only.

function parseManifestDeclaration(text: string, path: string, _dirKind: ContributionFileKind, fallbackName: string): DiscoveredDeclaration {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON manifest ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Manifest ${path} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  const name = typeof obj.name === "string" && obj.name.length > 0 ? obj.name : fallbackName;
  const declaration: DiscoveredDeclaration = {
    name,
    ...(typeof obj.module === "string" ? { module: obj.module } : {}),
    ...(typeof obj.exportName === "string" ? { exportName: obj.exportName } : {}),
    ...(typeof obj.resource === "string" ? { resource: obj.resource } : {}),
    ...(typeof obj.metadata === "object" && obj.metadata !== null && !Array.isArray(obj.metadata) && isJsonObject(obj.metadata)
      ? { metadata: obj.metadata as JsonObject }
      : {}),
  };
  return declaration;
}

// ponytail: Phase 29 fix — `${kind}s` produced `instructionss`; the documented layout is
// `.agents/{skills,tools,instructions}/` (`instructions` is already the right form).
function kindDirName(kind: ContributionFileKind): string {
  switch (kind) {
    case "skill":
      return "skills";
    case "tool":
      return "tools";
    case "instructions":
      return "instructions";
  }
}

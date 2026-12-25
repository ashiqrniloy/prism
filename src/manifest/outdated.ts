import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { splitSpecifier } from "../packages/define.js";
import { compareVersions, parseRange, parseVersion, satisfies } from "../packages/semver.js";
import { pinnedFetch } from "../pinned-fetch.js";
import { redactSecrets } from "../redaction.js";
import { ManifestError } from "./errors.js";
import { isInstalledEntry, type ManifestScope } from "./format.js";
import { readManaged } from "./install.js";
import { installedPackageDir, settleBounded } from "./integrity.js";
import { mergeManifestScopes } from "./merge.js";
import { readManifest, type ScopeDirs, scopeDirs } from "./store.js";

const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
const OUTDATED_CONCURRENCY = 8;
const REGISTRY_TIMEOUT_MS = 15_000;
const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;
const REGISTRY_ACCEPT = "application/vnd.npm.install-v1+json, application/json;q=0.9";

export interface OutdatedOptions {
  /** Check only one scope. Omit to check the merged user + project view. */
  readonly scope?: ManifestScope;
  /** Project root. Default: the current directory. */
  readonly root?: string;
  /** Prism home for the user scope. Default: `$PRISM_HOME`, else `~/.prism`. */
  readonly home?: string;
  /** Report installed versions only without contacting any registry. */
  readonly offline?: boolean;
  /** Registry base URL override. Default: managed `bunfig.toml`/`.npmrc`/env, else npmjs. */
  readonly registry?: string;
  /** Allow plaintext loopback HTTP registries (for local mirrors or tests). Default `false`. */
  readonly allowLoopback?: boolean;
  /** Environment for registry lookup (`BUN_CONFIG_REGISTRY`, `npm_config_registry`). Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Signal cancelling in-flight registry requests. */
  readonly signal?: AbortSignal;
}

export interface OutdatedEntry {
  /** The installed npm root name (e.g. `@arnilo/prism-tools`). */
  readonly name: string;
  /** The scope holding this install. */
  readonly scope: ManifestScope;
  /** Manifest package entries backed by this npm root. */
  readonly packages: readonly string[];
  /** The semver range recorded in the manifest. */
  readonly range: string;
  /** The version currently installed in the managed directory, if present on disk. */
  readonly installed?: string;
  /** Highest published version inside `range` (omitted when `offline` is true). */
  readonly wanted?: string;
  /** The registry's `latest` dist-tag (omitted when `offline` is true). */
  readonly latest?: string;
}

export interface RegistryMetadata {
  readonly latest?: string;
  readonly versions: readonly string[];
}

/** Reads the `version` field of an installed npm root inside `packagesDir`, or `undefined` if absent. */
export async function readInstalledVersion(packagesDir: string, root: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(installedPackageDir(packagesDir, root), "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof raw.version === "string" && raw.version.length > 0 ? raw.version : undefined;
  } catch {
    // Missing or unreadable package.json means the root is not installed on disk.
    return undefined;
  }
}

/** Returns the highest semver string in `versions` satisfying `range`, or `undefined`. */
export function highestSatisfying(versions: readonly string[], range: string): string | undefined {
  const parsedRange = parseRange(range);
  let bestText: string | undefined;
  let bestParsed: ReturnType<typeof parseVersion>;
  for (const text of versions) {
    const parsed = parseVersion(text);
    if (parsed === undefined || !satisfies(parsed, parsedRange)) continue;
    if (bestParsed === undefined || compareVersions(parsed, bestParsed) > 0) {
      bestParsed = parsed;
      bestText = text;
    }
  }
  return bestText;
}

function unquoteTomlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      // Malformed quoted string in bunfig.toml; treat as absent.
      return undefined;
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

interface ParsedRegistryConfig {
  readonly defaultRegistry?: string;
  readonly scoped: Readonly<Record<string, string>>;
}

/** The registry addresses a `bunfig.toml` names: the default and one per npm scope. */
export function parseBunfigRegistries(text: string): ParsedRegistryConfig {
  let section = "";
  let defaultRegistry: string | undefined;
  const scoped: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (section === "install" && key === "registry") {
      const url = unquoteTomlString(val);
      if (url) defaultRegistry = url;
    } else if (section === "install.scopes") {
      const scopeName = unquoteTomlString(key) ?? key;
      const direct = unquoteTomlString(val);
      if (direct) {
        scoped[scopeName] = direct;
      } else {
        const inlineUrl = /\burl\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/.exec(val);
        const extracted = inlineUrl ? unquoteTomlString(inlineUrl[1]!) : undefined;
        if (extracted) scoped[scopeName] = extracted;
      }
    }
  }
  return { ...(defaultRegistry !== undefined ? { defaultRegistry } : {}), scoped };
}

function parseNpmrcRegistries(text: string): ParsedRegistryConfig {
  let defaultRegistry: string | undefined;
  const scoped: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!val) continue;
    if (key === "registry") defaultRegistry = val;
    else if (key.startsWith("@") && key.endsWith(":registry")) {
      scoped[key.slice(0, -":registry".length)] = val;
    }
  }
  return { ...(defaultRegistry !== undefined ? { defaultRegistry } : {}), scoped };
}

function scopePrefixOf(root: string): string | undefined {
  if (!root.startsWith("@")) return undefined;
  const slash = root.indexOf("/");
  return slash > 1 ? root.slice(0, slash) : undefined;
}

/** Resolves the registry base URL for `root` inside `packagesDir`. */
export async function resolveRegistryUrl(
  packagesDir: string,
  root: string,
  options: { readonly registry?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  if (options.registry !== undefined && options.registry.length > 0) return options.registry;
  const pkgScope = scopePrefixOf(root);
  const readText = async (file: string): Promise<string | undefined> => {
    try {
      return await readFile(join(packagesDir, file), "utf8");
    } catch {
      // Optional registry configuration file is absent.
      return undefined;
    }
  };
  const bunfigText = await readText("bunfig.toml");
  if (bunfigText !== undefined) {
    const parsed = parseBunfigRegistries(bunfigText);
    if (pkgScope !== undefined && parsed.scoped[pkgScope]) return parsed.scoped[pkgScope]!;
    if (parsed.defaultRegistry) return parsed.defaultRegistry;
  }
  const npmrcText = await readText(".npmrc");
  if (npmrcText !== undefined) {
    const parsed = parseNpmrcRegistries(npmrcText);
    if (pkgScope !== undefined && parsed.scoped[pkgScope]) return parsed.scoped[pkgScope]!;
    if (parsed.defaultRegistry) return parsed.defaultRegistry;
  }
  const env = options.env ?? process.env;
  const fromEnv = env.BUN_CONFIG_REGISTRY || env.npm_config_registry;
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_REGISTRY;
}

function encodePackageName(root: string): string {
  return root.startsWith("@") ? `@${encodeURIComponent(root.slice(1))}` : encodeURIComponent(root);
}

/** Fetches npm registry metadata for `root` over `pinnedFetch` (DNS-pinned, no redirects, byte-bounded). */
export async function fetchRegistryMetadata(
  root: string,
  registryBase: string,
  options: { readonly scope: ManifestScope; readonly allowLoopback?: boolean; readonly signal?: AbortSignal },
): Promise<RegistryMetadata> {
  let url: URL;
  try {
    const base = registryBase.endsWith("/") ? registryBase : `${registryBase}/`;
    url = new URL(encodePackageName(root), base);
  } catch {
    throw new ManifestError("install_failed", `Invalid registry URL for ${root}.`, { scope: options.scope, package: root });
  }
  const timeout = AbortSignal.timeout(REGISTRY_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await pinnedFetch(
      url,
      { method: "GET", headers: { accept: REGISTRY_ACCEPT }, signal },
      {
        errorPrefix: "Registry",
        allowLoopback: options.allowLoopback === true,
        maxResponseBytes: MAX_REGISTRY_BYTES,
      },
    );
  } catch (error) {
    const detail = redactSecrets(error instanceof Error ? error.message : String(error), []);
    throw new ManifestError("install_failed", `Registry metadata request for ${root} failed: ${detail}`, {
      scope: options.scope,
      package: root,
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ManifestError("install_failed", `Registry metadata request for ${root} returned HTTP ${response.status}.`, {
      scope: options.scope,
      package: root,
    });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ManifestError("install_failed", `Registry metadata for ${root} is not valid JSON.`, {
      scope: options.scope,
      package: root,
    });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ManifestError("install_failed", `Registry metadata for ${root} is malformed.`, {
      scope: options.scope,
      package: root,
    });
  }
  const record = body as Record<string, unknown>;
  const distTags = record["dist-tags"];
  const rawLatest =
    typeof distTags === "object" && distTags !== null && !Array.isArray(distTags)
      ? (distTags as Record<string, unknown>).latest
      : undefined;
  const latest = typeof rawLatest === "string" && parseVersion(rawLatest) !== undefined ? rawLatest : undefined;
  const rawVersions = record.versions;
  const versions =
    typeof rawVersions === "object" && rawVersions !== null && !Array.isArray(rawVersions)
      ? Object.keys(rawVersions).filter((ver) => parseVersion(ver) !== undefined)
      : [];
  return { ...(latest !== undefined ? { latest } : {}), versions };
}

interface RootRecord {
  readonly root: string;
  readonly scope: ManifestScope;
  readonly dirs: ScopeDirs;
  readonly range: string;
  readonly packages: string[];
}

async function collectInstalledRoots(options: OutdatedOptions): Promise<RootRecord[]> {
  const dirsFor = (scope: ManifestScope): ScopeDirs =>
    scopeDirs({
      ...(options.root !== undefined ? { root: options.root } : {}),
      ...(options.home !== undefined ? { home: options.home } : {}),
      scope,
    });

  const entries: Array<{ readonly name: string; readonly version: string; readonly scope: ManifestScope; readonly dirs: ScopeDirs }> = [];
  if (options.scope !== undefined) {
    const dirs = dirsFor(options.scope);
    const manifest = await readManifest(dirs);
    for (const entry of manifest?.packages.filter(isInstalledEntry) ?? []) {
      entries.push({ name: entry.name, version: entry.version, scope: options.scope, dirs });
    }
  } else {
    const userDirs = dirsFor("user");
    const projectDirs = dirsFor("project");
    const [user, project] = await Promise.all([readManifest(userDirs), readManifest(projectDirs)]);
    const merged = mergeManifestScopes({
      user,
      project,
      userPath: userDirs.manifestPath,
      projectPath: projectDirs.manifestPath,
    });
    for (const entry of merged.packages) {
      entries.push({
        name: entry.name,
        version: entry.version,
        scope: entry.scope,
        dirs: entry.scope === "user" ? userDirs : projectDirs,
      });
    }
  }

  const byKey = new Map<string, RootRecord>();
  for (const entry of entries) {
    const { root } = splitSpecifier(entry.name);
    const key = `${entry.scope}:${root}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.packages.push(entry.name);
    } else {
      byKey.set(key, { root, scope: entry.scope, dirs: entry.dirs, range: entry.version, packages: [entry.name] });
    }
  }
  return [...byKey.values()];
}

/**
 * Checks each installed npm root against its recorded semver range and the registry's `latest` tag.
 * Makes at most one metadata request per `(registry, root)` in parallel (bounded to 8) over `pinnedFetch`.
 * With `offline: true`, makes no network requests and reports `installed` only.
 */
export async function outdated(options: OutdatedOptions = {}): Promise<OutdatedEntry[]> {
  const roots = await collectInstalledRoots(options);
  if (roots.length === 0) return [];

  const installedVersions = await Promise.all(roots.map((item) => readInstalledVersion(item.dirs.packagesDir, item.root)));

  if (options.offline) {
    return roots.map((item, index) => {
      const installed = installedVersions[index];
      return {
        name: item.root,
        scope: item.scope,
        packages: item.packages,
        range: item.range,
        ...(installed !== undefined ? { installed } : {}),
      };
    });
  }

  // Resolve registry URLs and skip local `file:` installs unless an explicit registry was passed.
  const targets = await Promise.all(
    roots.map(async (item) => {
      if (options.registry === undefined) {
        const managed = await readManaged(item.dirs);
        const spec = managed.dependencies?.[item.root];
        if (typeof spec === "string" && spec.startsWith("file:")) return { item, registry: undefined as string | undefined };
      }
      const registry = await resolveRegistryUrl(item.dirs.packagesDir, item.root, {
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
      return { item, registry };
    }),
  );

  // Deduplicate metadata fetches by `(registry, root)` and bound concurrency to 8.
  const uniqueRequests = new Map<string, { readonly root: string; readonly registry: string; readonly scope: ManifestScope }>();
  for (const { item, registry } of targets) {
    if (registry === undefined) continue;
    const key = `${registry}\0${item.root}`;
    if (!uniqueRequests.has(key)) uniqueRequests.set(key, { root: item.root, registry, scope: item.scope });
  }
  const requestList = [...uniqueRequests.entries()];
  const settled = await settleBounded(requestList, OUTDATED_CONCURRENCY, async ([key, req]) => {
    const metadata = await fetchRegistryMetadata(req.root, req.registry, {
      scope: req.scope,
      ...(options.allowLoopback !== undefined ? { allowLoopback: options.allowLoopback } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return [key, metadata] as const;
  });

  const metadataByKey = new Map<string, RegistryMetadata>();
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
    metadataByKey.set(outcome.value[0], outcome.value[1]);
  }

  return targets.map(({ item, registry }, index) => {
    const installed = installedVersions[index];
    const metadata = registry !== undefined ? metadataByKey.get(`${registry}\0${item.root}`) : undefined;
    const wanted = metadata !== undefined ? highestSatisfying(metadata.versions, item.range) : undefined;
    const latest = metadata?.latest;
    return {
      name: item.root,
      scope: item.scope,
      packages: item.packages,
      range: item.range,
      ...(installed !== undefined ? { installed } : {}),
      ...(wanted !== undefined ? { wanted } : {}),
      ...(latest !== undefined ? { latest } : {}),
    };
  });
}

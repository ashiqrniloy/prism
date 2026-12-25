import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../util/index.js";

/** The parts of a managed directory's `bun.lock` Prism reads; both empty when there is no readable text lockfile. */
export interface BunLock {
  readonly packages: Readonly<Record<string, unknown>>;
  /** `<name>@<version>` of every package whose files Bun changes after it extracts the tarball. */
  readonly patched: readonly string[];
}

export async function readBunLock(packagesDir: string): Promise<BunLock> {
  try {
    const text = await readFile(join(packagesDir, "bun.lock"), "utf8");
    // Bun writes JSON with trailing commas. A string is matched whole, so a comma inside one stays.
    const json: unknown = JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (part) => (part === "," ? "" : part)));
    if (isRecord(json) && isRecord(json.packages)) {
      return { packages: json.packages, patched: isRecord(json.patchedDependencies) ? Object.keys(json.patchedDependencies) : [] };
    }
  } catch {
    // No lockfile, or the old binary one.
  }
  return { packages: {}, patched: [] };
}

/**
 * The `sha512-<base64>` of the registry tarball Bun recorded for `key` (`<name>`, or `<parent>/<name>` for a
 * nested copy). `undefined` when the entry is another package or version, or did not come from a registry.
 */
export function lockedTarball({ packages }: BunLock, key: string, name: string, version: string): string | undefined {
  const entry = Object.hasOwn(packages, key) ? packages[key] : undefined;
  if (!Array.isArray(entry) || entry[0] !== `${name}@${version}`) return undefined;
  const digest: unknown = entry[3]; // `[id, registry URL, metadata, digest]`; Bun ignores anything after it
  return typeof digest === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(digest) ? digest : undefined;
}

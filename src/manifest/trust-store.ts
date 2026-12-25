import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "../util/index.js";
import type { ManifestTrustRequest } from "./load.js";
import { resolveUserHome } from "./store.js";

/** One remembered trust answer: a project root's real path and the manifest digest that was approved. */
export interface TrustEntry {
  readonly root: string;
  readonly digest: string;
  readonly decidedAt: string;
}

export interface TrustStoreOptions {
  /** Store file. Default `<PRISM_HOME>/trust.json`. */
  readonly path?: string;
  /** Called at most once when the store file is unreadable or invalid and treated as empty. */
  readonly onWarning?: (message: string) => void;
}

export interface TrustStore {
  /**
   * Wraps the host's trust callback. An entry matching the project's real path and the request's manifest
   * digest answers `true` without calling `ask`; otherwise `ask(request)` runs and a `true` answer is stored.
   */
  trustProject(ask: (request: ManifestTrustRequest) => boolean | Promise<boolean>): (request?: ManifestTrustRequest) => Promise<boolean>;
  /** Removes every remembered answer for `root` (its real path). */
  forget(root: string): Promise<void>;
  /** Every remembered trust answer. */
  list(): Promise<TrustEntry[]>;
}

const STORE_VERSION = 1;
const MAX_ENTRIES = 1_000;

function isEntry(value: unknown): value is TrustEntry {
  return isRecord(value) && typeof value.root === "string" && typeof value.digest === "string" && typeof value.decidedAt === "string";
}

async function realPathOr(target: string): Promise<string> {
  const lexical = resolve(target);
  try {
    return await realpath(lexical);
  } catch {
    return lexical;
  }
}

/** The project root is the directory holding `.prism/packages.json`. */
function projectRootOf(manifestPath: string): string {
  return dirname(dirname(manifestPath));
}

function parseStore(raw: string): readonly TrustEntry[] | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(json) || json.version !== STORE_VERSION || !Array.isArray(json.entries)) return undefined;
  if (!json.entries.every(isEntry)) return undefined;
  return json.entries;
}

async function writeStore(path: string, entries: readonly TrustEntry[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.trust.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify({ version: STORE_VERSION, entries }, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function createTrustStore(options: TrustStoreOptions = {}): TrustStore {
  const path = options.path ?? join(resolveUserHome(), "trust.json");
  let warned = false;
  const warn = (): void => {
    if (warned) return;
    warned = true;
    options.onWarning?.(`Trust store ${path} is unreadable or invalid; treating it as empty.`);
  };
  const read = async (): Promise<readonly TrustEntry[]> => {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      warn();
      return [];
    }
    const entries = parseStore(raw);
    if (entries === undefined) {
      warn();
      return [];
    }
    return entries;
  };

  return {
    trustProject(ask) {
      return async (request?: ManifestTrustRequest): Promise<boolean> => {
        if (request === undefined) return false;
        const root = await realPathOr(projectRootOf(request.path));
        const entries = await read();
        if (entries.some((entry) => entry.root === root && entry.digest === request.digest)) return true;
        if ((await ask(request)) !== true) return false;
        const entry: TrustEntry = { root, digest: request.digest, decidedAt: new Date().toISOString() };
        const next = [...entries.filter((existing) => existing.root !== root), entry].slice(-MAX_ENTRIES);
        await writeStore(path, next);
        return true;
      };
    },
    async forget(root: string): Promise<void> {
      const real = await realPathOr(root);
      const entries = await read();
      const next = entries.filter((entry) => entry.root !== real);
      if (next.length !== entries.length) await writeStore(path, next);
    },
    async list(): Promise<TrustEntry[]> {
      return [...(await read())];
    },
  };
}

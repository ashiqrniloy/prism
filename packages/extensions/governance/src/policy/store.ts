import { appendFile, mkdir, readFile, stat, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { PolicyError } from "./errors.js";
import { createLedgerIndex } from "./ledger-index.js";
import { resolvePolicyLimits } from "./limits.js";
import { type PreparePolicyDecisionOptions, preparePolicyDecision } from "./prepare.js";
import type { AppendPolicyDecisionInput, PolicyDecisionRecord, PolicyDecisionStore, PolicyLedgerWarning, PolicyLimits } from "./types.js";

export interface MemoryPolicyDecisionStoreOptions extends PreparePolicyDecisionOptions {
  readonly initial?: readonly PolicyDecisionRecord[];
  readonly limits?: PolicyLimits;
}

/** Append-only in-memory ledger (reference adapter). */
export function createMemoryPolicyDecisionStore(options: MemoryPolicyDecisionStoreOptions = {}): PolicyDecisionStore {
  const index = createLedgerIndex();
  for (const record of options.initial ?? []) index.add(Object.freeze({ ...record }));
  const limits = resolvePolicyLimits(options.limits);
  const prepareOptions: PreparePolicyDecisionOptions = {
    limits: options.limits,
    requirePolicyVersion: options.requirePolicyVersion,
    now: options.now,
  };
  return {
    async append(input: AppendPolicyDecisionInput) {
      if (index.has(input.id)) throw new PolicyError("Duplicate policy decision id", "ERR_PRISM_POLICY_DUPLICATE");
      const record = preparePolicyDecision(input, prepareOptions);
      index.add(record);
      return record;
    },
    async query(query) {
      return index.query(query, limits.maxExportPageSize);
    },
  };
}

export interface FilePolicyDecisionStoreOptions extends PreparePolicyDecisionOptions {
  readonly path: string;
  readonly limits?: PolicyLimits;
  /** Non-fatal conditions (a repaired torn tail, a group/other-readable file). Default: ignored. */
  readonly onWarning?: (warning: PolicyLedgerWarning) => void;
}

/**
 * Split ledger text at its last newline. A non-empty remainder is a torn tail when it does not parse
 * (an interrupted append); one that parses is a complete record that only lacks its newline.
 */
export function tornTail(text: string): { complete: string; tail?: string; torn: boolean } {
  const end = text.lastIndexOf("\n") + 1;
  const tail = text.slice(end);
  if (!tail.trim()) return { complete: text, torn: false };
  try {
    JSON.parse(tail);
    return { complete: text, tail, torn: false };
  } catch {
    return { complete: text.slice(0, end), tail, torn: true };
  }
}

/**
 * Append-only JSONL file ledger (reference WORM-shaped adapter; host may replace with real WORM/KMS).
 * Single-process: appends in this process run one at a time; a second process writing the same file
 * is not supported. The file is created `0600` in a `0700` directory.
 */
export function createFilePolicyDecisionStore(options: FilePolicyDecisionStoreOptions): PolicyDecisionStore {
  if (!options.path?.trim()) throw new PolicyError("path required", "ERR_PRISM_POLICY_VALIDATION");
  const limits = resolvePolicyLimits(options.limits);
  const prepareOptions: PreparePolicyDecisionOptions = {
    limits: options.limits,
    requirePolicyVersion: options.requirePolicyVersion,
    now: options.now,
  };
  const warn = (warning: PolicyLedgerWarning) => {
    try {
      options.onWarning?.(warning);
    } catch {
      // A throwing warning sink never fails an append.
    }
  };
  let index = createLedgerIndex();
  let loaded = false;
  /** The file's last record lacks its newline: the next append writes one first. */
  let needsNewline = false;
  let directoryReady = false;
  let queue: Promise<unknown> = Promise.resolve();

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  }

  let loading: Promise<void> | undefined;
  /** Load once; concurrent callers share the read, and a failed load is retried by the next call. */
  function load(): Promise<void> {
    if (loaded) return Promise.resolve();
    loading ??= readLedger().finally(() => {
      loading = undefined;
    });
    return loading;
  }

  async function readLedger(): Promise<void> {
    let text: string;
    try {
      text = await readFile(options.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      loaded = true;
      return;
    }
    if (process.platform !== "win32" && ((await stat(options.path)).mode & 0o077) !== 0) {
      warn({ code: "ledger_mode", message: "policy ledger file is readable or writable by group or other; expected 0600" });
    }
    const split = tornTail(text);
    const next = createLedgerIndex();
    const lines = split.complete.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (!line.trim()) continue;
      let record: PolicyDecisionRecord;
      try {
        record = JSON.parse(line) as PolicyDecisionRecord;
      } catch {
        throw new PolicyError(`policy ledger line ${i + 1} is not valid JSON`, "ERR_PRISM_POLICY_LEDGER_CORRUPT");
      }
      next.add(Object.freeze(record));
    }
    if (split.torn && split.tail !== undefined) {
      // Keep the fragment for an operator (it may be the only copy of a decision), then cut it off.
      await appendFile(`${options.path}.torn`, `${split.tail}\n`, { encoding: "utf8", mode: 0o600 });
      await truncate(options.path, Buffer.byteLength(split.complete, "utf8"));
      warn({
        code: "ledger_torn_tail",
        message: `policy ledger torn tail moved to ${options.path}.torn`,
        bytes: Buffer.byteLength(split.tail, "utf8"),
      });
    }
    needsNewline = !split.torn && split.tail !== undefined;
    index = next;
    loaded = true;
  }

  return {
    append(input) {
      return serial(async () => {
        await load();
        if (index.has(input.id)) throw new PolicyError("Duplicate policy decision id", "ERR_PRISM_POLICY_DUPLICATE");
        const record = preparePolicyDecision(input, prepareOptions);
        if (!directoryReady) {
          await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
          directoryReady = true;
        }
        await appendFile(options.path, `${needsNewline ? "\n" : ""}${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
        needsNewline = false;
        index.add(record);
        return record;
      });
    },
    async query(query) {
      // Reads wait for the load only, never behind queued appends.
      await load();
      return index.query(query, limits.maxExportPageSize);
    },
  };
}

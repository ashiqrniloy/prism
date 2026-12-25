import { readlinkSync, realpathSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, truncate } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ignore } from "@arnilo/prism/util";
import { chainRecord, ledgerTampered, verifyPolicyLedger } from "./chain.js";
import { PolicyError } from "./errors.js";
import { createLedgerIndex, type LedgerIndex } from "./ledger-index.js";
import { resolvePolicyLimits } from "./limits.js";
import { type PreparePolicyDecisionOptions, preparePolicyDecision } from "./prepare.js";
import type { ChainedPolicyDecisionStore, PolicyDecisionRecord, PolicyLedgerTail, PolicyLedgerWarning, PolicyLimits } from "./types.js";

interface LedgerState {
  readonly index: LedgerIndex;
  /** The end of each tenant's chain, which its next record follows. */
  readonly tails: Map<string, PolicyLedgerTail>;
  /** Records before the first chained one of their tenant. */
  readonly unchained: number;
}

/** Index records in append order and check every tenant's chain. `where` names a record's place in an error. */
function loadRecords(records: readonly PolicyDecisionRecord[], where?: (record: PolicyDecisionRecord) => string): LedgerState {
  const index = createLedgerIndex();
  for (const record of records) index.add(record);
  const tails = new Map<string, PolicyLedgerTail>();
  let unchained = 0;
  for (const [tenantId, chain] of index.tenants()) {
    const result = verifyPolicyLedger({ records: chain, tenantId });
    // `checked` counts the records before the break, so it is also the broken one's place.
    if (result.firstBreak) throw ledgerTampered(result.firstBreak, where?.(chain[result.checked] as PolicyDecisionRecord));
    tails.set(tenantId, result.tail);
    unchained += result.unchained;
  }
  return { index, tails, unchained };
}

export interface MemoryPolicyDecisionStoreOptions extends PreparePolicyDecisionOptions {
  readonly initial?: readonly PolicyDecisionRecord[];
  readonly limits?: PolicyLimits;
}

/** Append-only in-memory ledger (reference adapter), chained per tenant. `initial` is in append order and is checked. */
export function createMemoryPolicyDecisionStore(options: MemoryPolicyDecisionStoreOptions = {}): ChainedPolicyDecisionStore {
  // Through JSON, so a caller's `undefined` members are absent, as the canonical form needs.
  const { index, tails } = loadRecords(
    (options.initial ?? []).map((record) => Object.freeze(JSON.parse(JSON.stringify(record)) as PolicyDecisionRecord)),
  );
  const limits = resolvePolicyLimits(options.limits);
  const prepareOptions: PreparePolicyDecisionOptions = {
    limits: options.limits,
    requirePolicyVersion: options.requirePolicyVersion,
    now: options.now,
  };
  return {
    async append(input) {
      if (index.has(input.id)) throw new PolicyError("Duplicate policy decision id", "ERR_PRISM_POLICY_DUPLICATE");
      const prepared = preparePolicyDecision(input, prepareOptions);
      const tenantId = prepared.tenantId as string;
      const record = chainRecord(tails.get(tenantId), prepared);
      index.add(record);
      tails.set(tenantId, record);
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
  /** Non-fatal conditions (a repaired torn tail, a group/other-readable file, an unchained start). Default: ignored. */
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
 * One ledger file in this process. Every store opened on the path shares it, so their appends run one at a
 * time and continue one chain.
 */
interface FileLedger {
  state: LedgerState;
  loaded: boolean;
  /** Size of the file after the last load or append; another size means someone else wrote to it. */
  size: number;
  /** The file's last record lacks its newline: the next append writes one first. */
  needsNewline: boolean;
  directoryReady: boolean;
  queue: Promise<unknown>;
}

/**
 * The real path of `path`, so a symlink and its file are one ledger. The file, its directory, or the target of a
 * link may not exist yet.
 */
function realLedgerPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    // Any other failure (no access, a loop of links) is reported by the append itself.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) return path;
  }
  const directory = realLedgerPath(dirname(path));
  const place = join(directory, basename(path));
  let target: string;
  try {
    target = readlinkSync(place);
  } catch {
    return place; // Not a link: the file is made here.
  }
  return realLedgerPath(resolve(directory, target));
}

/**
 * The file may only grow while this process has it open. `before` holds the proof of what it had: each tenant's
 * tail must still be at its place in `after`.
 */
function assertStillHolds(before: LedgerState, after: LedgerState): void {
  for (const [tenantId, tail] of before.tails) {
    const length = before.index.tenants().get(tenantId)?.length ?? 0;
    const chain = (after.index.tenants().get(tenantId) ?? []).slice(0, length);
    // Records without a chain have no digest of their own; their tail is a digest over all of them.
    const digest = tail.sequence > 0 ? chain[length - 1]?.digest : verifyPolicyLedger({ records: chain, tenantId }).tail.digest;
    if (digest === tail.digest) continue;
    throw new PolicyError(
      `policy ledger lost or changed records up to sequence ${tail.sequence} while it was open`,
      "ERR_PRISM_POLICY_LEDGER_TAMPERED",
    );
  }
}

const openLedgers = new Map<string, WeakRef<FileLedger>>();
const forgetLedger = new FinalizationRegistry<string>((path) => {
  if (openLedgers.get(path)?.deref() === undefined) openLedgers.delete(path);
});

function sharedLedger(path: string): FileLedger {
  const open = openLedgers.get(path)?.deref();
  if (open) return open;
  const ledger: FileLedger = {
    state: loadRecords([]),
    loaded: false,
    size: 0,
    needsNewline: false,
    directoryReady: false,
    queue: Promise.resolve(),
  };
  openLedgers.set(path, new WeakRef(ledger));
  forgetLedger.register(ledger, path);
  return ledger;
}

/** `undefined` for a file that does not exist yet. */
async function whenPresent<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/**
 * Append-only JSONL file ledger (reference WORM-shaped adapter; host may replace with real WORM/KMS).
 * Records are chained per tenant, and the whole file is checked when a store first uses it. Single-process:
 * stores on one path in this process share one append queue, but a second process appending to the same file
 * can fork the chain. The file is created `0600` in a `0700` directory.
 */
export function createFilePolicyDecisionStore(options: FilePolicyDecisionStoreOptions): ChainedPolicyDecisionStore {
  if (!options.path?.trim()) throw new PolicyError("path required", "ERR_PRISM_POLICY_VALIDATION");
  const path = resolve(options.path);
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
  const ledger = sharedLedger(realLedgerPath(path));
  /** This store has checked the file itself, whatever other stores on the path had loaded before. */
  let opened = false;

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const run = ledger.queue.then(work, work);
    ledger.queue = run.catch(ignore("the caller awaits run itself; this tail only keeps the queue alive"));
    return run;
  }

  /** Read and check the file. On any failure the ledger stays unloaded, so the next call tries again. */
  async function load(): Promise<void> {
    ledger.loaded = false;
    const bytes = await whenPresent(readFile(path));
    const split = tornTail(bytes?.toString("utf8") ?? "");
    const lines = split.complete.split("\n");
    const records: PolicyDecisionRecord[] = [];
    const lineOf = new Map<PolicyDecisionRecord, number>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (!line.trim()) continue;
      let record: PolicyDecisionRecord | null;
      try {
        record = JSON.parse(line) as PolicyDecisionRecord | null;
      } catch {
        throw new PolicyError(`policy ledger line ${i + 1} is not valid JSON`, "ERR_PRISM_POLICY_LEDGER_CORRUPT");
      }
      if (typeof record?.id !== "string" || typeof record.createdAt !== "string") {
        throw new PolicyError(`policy ledger line ${i + 1} is not a policy decision record`, "ERR_PRISM_POLICY_LEDGER_CORRUPT");
      }
      records.push(Object.freeze(record));
      lineOf.set(record, i + 1);
    }
    const state = loadRecords(records, (record) => `policy ledger line ${lineOf.get(record)}`);
    // Before the repair below: the end of a file that was cut back is evidence, not a torn append.
    assertStillHolds(ledger.state, state);
    if (!opened && bytes && process.platform !== "win32" && ((await stat(path)).mode & 0o077) !== 0) {
      warn({ code: "ledger_mode", message: "policy ledger file is readable or writable by group or other; expected 0600" });
    }
    if (split.torn && split.tail !== undefined) {
      // Keep the fragment for an operator (it may be the only copy of a decision), then cut it off.
      await appendFile(`${path}.torn`, `${split.tail}\n`, { encoding: "utf8", mode: 0o600 });
      await truncate(path, Buffer.byteLength(split.complete, "utf8"));
      warn({
        code: "ledger_torn_tail",
        message: `policy ledger torn tail moved to ${path}.torn`,
        bytes: Buffer.byteLength(split.tail, "utf8"),
      });
    }
    if (!opened && state.unchained > 0) {
      warn({
        code: "ledger_unchained",
        message: `policy ledger starts with ${state.unchained} unchained records; edits to them made before now cannot be found`,
        records: state.unchained,
      });
    }
    ledger.state = state;
    ledger.size = split.torn ? Buffer.byteLength(split.complete, "utf8") : (bytes?.byteLength ?? 0);
    ledger.needsNewline = !split.torn && split.tail !== undefined;
    ledger.loaded = true;
    opened = true;
  }

  return {
    append(input) {
      return serial(async () => {
        const size = (await whenPresent(stat(path)))?.size ?? 0;
        if (!opened || !ledger.loaded || size !== ledger.size) await load();
        const { index, tails } = ledger.state;
        if (index.has(input.id)) throw new PolicyError("Duplicate policy decision id", "ERR_PRISM_POLICY_DUPLICATE");
        const prepared = preparePolicyDecision(input, prepareOptions);
        const tenantId = prepared.tenantId as string;
        const record = chainRecord(tails.get(tenantId), prepared);
        if (!ledger.directoryReady) {
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          ledger.directoryReady = true;
        }
        const text = `${ledger.needsNewline ? "\n" : ""}${JSON.stringify(record)}\n`;
        // A failed write leaves the tail as it was; the file's new size makes the next append read it again.
        await appendFile(path, text, { encoding: "utf8", mode: 0o600 });
        ledger.size += Buffer.byteLength(text, "utf8");
        ledger.needsNewline = false;
        index.add(record);
        tails.set(tenantId, record);
        return record;
      });
    },
    async query(query) {
      // Reads wait for this store's first load only, never behind queued appends.
      if (!opened || !ledger.loaded) await serial(async () => (opened && ledger.loaded ? undefined : load()));
      return ledger.state.index.query(query, limits.maxExportPageSize);
    },
  };
}

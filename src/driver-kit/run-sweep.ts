import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createContainedPathResolver } from "../node/contained-path.js";
import { ignore } from "../util/ignore.js";
import { delay } from "../util/time.js";
import { readExcludeBlock, removeExcludeBlock, resolveGitExclude } from "./git-exclude.js";
import { ownIdentity, type ProcessIdentity, processIdentity, processScope } from "./process/start-time.js";
import { type OverlayClaim, type OverlayFile, RUN_ID, type RunRecord, readRunRecord } from "./run-record.js";

export interface DriverRunSweepOptions {
  /** The profile home whose `runs/` directory is swept: `lease.home`, not the profiles root. */
  readonly profileHome: string;
  /** Age past which a directory with no `run.pid`, or a malformed one, is removed. Default 24 hours. */
  readonly olderThanMs?: number;
}

export interface DriverRunSweepReport {
  /** Vendor process groups stopped. */
  readonly stopped: number;
  /** Run directories removed. */
  readonly removed: number;
  /** Run directories left in place: live, of another pid space, too young, or not cleanable now. */
  readonly skipped: number;
}

const UNRECORDED_AGE_MS = 24 * 60 * 60 * 1000;
const TERM_WAIT_MS = 2_000;
const KILL_WAIT_MS = 1_000;

type ExcludeLines = NonNullable<Awaited<ReturnType<typeof readExcludeBlock>>>;

interface RunEntry {
  readonly path: string;
  readonly runId: string;
  readonly record?: RunRecord;
}

/** Waits until the group is empty, up to `ms`. */
async function groupGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // macOS answers EPERM for a group that holds only zombies.
      if (code === "ESRCH" || (code === "EPERM" && process.platform === "darwin")) return true;
    }
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
}

/** SIGTERM, then SIGKILL. The caller has verified the leader; the id cannot be reused while the group has members. */
async function stopGroup(pgid: number): Promise<boolean> {
  try {
    process.kill(-pgid, "SIGTERM");
    if (await groupGone(pgid, TERM_WAIT_MS)) return true;
    process.kill(-pgid, "SIGKILL");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  // On Linux a group of unreaped zombies still answers signal 0.
  return (await groupGone(pgid, KILL_WAIT_MS)) || (await processIdentity(pgid)) === "gone";
}

/** Whether a vendor that started at `vendor` can have been started by a host that started at `host`. */
function startedAfter(vendor: string, host: string | undefined): boolean {
  if (process.platform !== "linux") return true;
  const [vendorBoot, vendorTicks] = vendor.split(":");
  const [hostBoot, hostTicks] = (host ?? "").split(":");
  return vendorBoot === hostBoot && Number(vendorTicks) >= Number(hostTicks);
}

/** `"skip"` leaves the directory alone; `"clean"` removes it; a number is a verified group to stop first. */
async function decide(entry: RunEntry, claimedBy: number | undefined, olderThanMs: number): Promise<"skip" | "clean" | number> {
  const { record } = entry;
  if (claimedBy !== undefined && (await processIdentity(claimedBy)) !== "gone") return "skip";
  if (record === undefined || record.runId !== entry.runId)
    return Date.now() - (await lstat(entry.path)).mtimeMs > olderThanMs ? "clean" : "skip";
  const scope = await processScope();
  if (scope === undefined || record.scope !== scope) return "skip";
  const host = await processIdentity(record.hostPid);
  if (host === "unknown") return "skip";
  if (host !== "gone" && (record.hostStartedAt === undefined || host.startedAt === record.hostStartedAt)) return "skip";
  return decideVendor(record);
}

async function decideVendor(record: RunRecord): Promise<"skip" | "clean" | number> {
  const { vendorPgid, vendorStartedAt } = record;
  if (vendorPgid === undefined || vendorStartedAt === undefined) return "clean";
  const own = await ownIdentity();
  // A host started by a vendor's shell tool runs in that vendor's group, and must not stop itself.
  if (typeof own === "string" || own.pgid === vendorPgid) return "skip";
  const vendor = await processIdentity(vendorPgid);
  if (vendor === "unknown") return "skip";
  return vendor !== "gone" && isRecordedVendor(vendor, record) ? vendorPgid : "clean";
}

const isRecordedVendor = (vendor: ProcessIdentity, record: RunRecord): boolean =>
  vendor.startedAt === record.vendorStartedAt && vendor.pgid === record.vendorPgid && startedAfter(vendor.startedAt, record.hostStartedAt);

/** Whether the file at `path` is still the one the run wrote. `shared`: another run's block lists it too. */
async function isRunFile(path: string, file: OverlayFile, shared: boolean): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return false;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return false;
    // The other block may be for this path in a linked worktree, or for a newer run's copy that replaced this one.
    if (shared && stat.mtimeMs !== file.mtimeMs) return false;
    // The host died between creating the file and filling it.
    if (file.mtimeMs === undefined && stat.size === 0) return true;
    const bytes = await handle.readFile();
    return createHash("sha256").update(bytes).digest("hex") === file.sha256;
  } finally {
    await handle.close();
  }
}

/**
 * Removes the overlay files of a claim that are still what the run wrote. The record alone proves nothing (the
 * vendor can edit it): the path must also be listed in this run's block of that worktree's own exclude file.
 */
async function removeOverlay(claim: OverlayClaim, block: ExcludeLines): Promise<void> {
  const exclude = await resolveGitExclude(claim.worktree).catch(ignore("a removed worktree has no files left to remove"));
  if (exclude !== claim.exclude) return;
  const resolver = createContainedPathResolver({ roots: [claim.worktree], links: "refuse", mustExist: true });
  for (const file of claim.files) {
    const target = await resolver.resolve(file.path);
    if (!target.ok) continue;
    const line = `/${target.relative.split("\\").join("/")}`;
    if (block.own.includes(line) && (await isRunFile(target.path, file, block.others.has(line)))) await rm(target.path, { force: true });
  }
}

/**
 * Claims the directory by renaming it, so of two sweepers only one cleans up, then removes what the run left.
 * False when another sweeper was first.
 */
async function clean(entry: RunEntry): Promise<boolean> {
  const { record, runId } = entry;
  const claimed = join(entry.path, "..", `${runId}~${process.pid}`);
  try {
    await rename(entry.path, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (record?.runId === runId) {
    const blocks = new Map<string, ExcludeLines>();
    for (const claim of record.overlays) {
      const block = blocks.get(claim.exclude) ?? (await readExcludeBlock(claim.exclude, runId));
      if (block === undefined) continue;
      blocks.set(claim.exclude, block);
      await removeOverlay(claim, block);
    }
    for (const exclude of blocks.keys()) await removeExcludeBlock(exclude, runId);
  }
  await rm(claimed, { recursive: true, force: true });
  return true;
}

/** The run directories under `runs`: real directories only, named by a run id or by a run id and a sweeper's claim. */
async function listRuns(runs: string): Promise<string[]> {
  try {
    if (!(await lstat(runs)).isDirectory()) return [];
    return (await readdir(runs, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Cleans up after driver runs whose host process died: stops the vendor's process group, removes the overlay files
 * and exclude blocks the run left in worktrees, and deletes its run directory. A run of a live host, or of a host in
 * another pid space (a container, another machine), is left alone. Safe to run in several processes at once.
 */
export async function sweepDriverRuns(options: DriverRunSweepOptions): Promise<DriverRunSweepReport> {
  const runs = join(resolve(options.profileHome), "runs");
  const olderThanMs = options.olderThanMs ?? UNRECORDED_AGE_MS;
  let stopped = 0;
  let removed = 0;
  let skipped = 0;
  const ready = await Promise.all(
    (await listRuns(runs)).map(async (name): Promise<RunEntry | undefined> => {
      const [runId = "", claim] = name.split("~");
      if (!RUN_ID.test(runId) || (claim !== undefined && name !== `${runId}~${Number(claim)}`)) return undefined;
      try {
        const path = join(runs, name);
        const record = await readRunRecord({ lstat, readFile }, path);
        const entry: RunEntry = { path, runId, ...(record ? { record } : {}) };
        const verdict = await decide(entry, claim === undefined ? undefined : Number(claim), olderThanMs);
        if (verdict === "clean") return entry;
        if (verdict !== "skip" && (await stopGroup(verdict))) {
          stopped++;
          return entry;
        }
      } catch (error) {
        ignore("one unreadable run directory must not stop the sweep; it counts as skipped")(error);
      }
      skipped++;
      return undefined;
    }),
  );
  // One at a time: runs of one repository share an exclude file and its lock.
  for (const entry of ready) {
    if (entry === undefined) continue;
    try {
      if (await clean(entry)) removed++;
    } catch {
      // For example a busy exclude lock: the directory keeps this process's claim, and a later process retries.
      skipped++;
    }
  }
  return { stopped, removed, skipped };
}

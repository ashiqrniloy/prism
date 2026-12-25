import { readFileSync } from "node:fs";
import type { Agent, OwnershipScope } from "@arnilo/prism";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { createScheduler, HeadlessError, type Scheduler, type SchedulerClock, type SchedulerTarget } from "@arnilo/prism-hosts/headless";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import type { HostConfig } from "./config.js";

/** Scheduler and target agents share one scope; the scheduler refuses a target in another. */
export const SCHEDULE_OWNERSHIP: OwnershipScope = { tenantId: "prism-agent", userId: "prism-agent" };

export const BRIEF_SCHEDULE = "brief";
export const BUILD_SCHEDULE = "build";

export interface HostSchedulerDeps {
  readonly research: Agent;
  /** Present only when the build schedule is configured; its `build` command needs the four workers. */
  readonly orchestrator?: Agent;
  readonly clock?: SchedulerClock;
  /** Shared host lifecycle: stops new claims and drains running firings. */
  readonly lifecycle?: HostLifecycle;
  /** Called when a stored schedule is replaced because the config's cron or zone changed. */
  readonly onUpdate?: (note: string) => void;
}

/** The scheduler plus its SQLite handle; `close()` after `stop()`. */
export interface HostScheduler extends Scheduler {
  close(): void;
}

/**
 * Declarations only: fixed targets, cron strings from config, the store's checkpoint and lease services.
 * A schedule already in the store (another process, an earlier run) is kept when its cron and zone match the config;
 * an edited cron or zone replaces it, with a note on `onUpdate` (stderr from the CLI).
 */
export async function createHostScheduler(config: HostConfig, deps: HostSchedulerDeps): Promise<HostScheduler> {
  const spec = config.schedule;
  const persistence = createSqlitePersistence({ filename: config.storePath });
  const targets: Record<string, SchedulerTarget> = {};
  if (spec?.brief !== undefined) targets[BRIEF_SCHEDULE] = { kind: "agent", agent: deps.research, input: spec.brief.prompt };
  if (spec?.build !== undefined && deps.orchestrator !== undefined) {
    targets[BUILD_SCHEDULE] = { kind: "workflow", agent: deps.orchestrator, command: "build", input: {} };
  }
  const scheduler = createScheduler({
    checkpoints: persistence.checkpoints,
    leases: persistence.leases,
    ownership: SCHEDULE_OWNERSHIP,
    targets,
    ...(spec?.missed === undefined ? {} : { missed: spec.missed }),
    ...(deps.clock === undefined ? {} : { clock: deps.clock }),
    ...(deps.lifecycle === undefined ? {} : { lifecycle: deps.lifecycle }),
  });
  const tz = spec?.tz ?? "UTC";
  const declared: [string, string | undefined][] = [
    [BRIEF_SCHEDULE, spec?.brief?.cron],
    [BUILD_SCHEDULE, deps.orchestrator === undefined ? undefined : spec?.build?.cron],
  ];
  for (const [id, cron] of declared) {
    if (cron === undefined) continue;
    try {
      await scheduler.schedule({ id, target: id, cron, tz });
    } catch (error) {
      if (!(error instanceof HeadlessError && error.code === "duplicate_schedule")) throw error;
      await replaceIfEdited(scheduler, { id, cron, tz }, deps.onUpdate);
    }
  }
  return Object.assign(scheduler, { close: () => persistence.close() });
}

/** A stored schedule whose cron or zone differs from the config is deleted and declared again; an equal one stays. */
async function replaceIfEdited(
  scheduler: Scheduler,
  wanted: { readonly id: string; readonly cron: string; readonly tz: string },
  onUpdate: ((note: string) => void) | undefined,
): Promise<void> {
  const stored = (await scheduler.list()).find((item) => item.id === wanted.id);
  if (stored === undefined || (stored.cron === wanted.cron && stored.tz === wanted.tz)) return;
  await scheduler.delete(wanted.id);
  await scheduler.schedule({ id: wanted.id, target: wanted.id, cron: wanted.cron, tz: wanted.tz });
  onUpdate?.(`prism-agent schedule ${wanted.id} updated: ${stored.cron ?? stored.at} ${stored.tz} → ${wanted.cron} ${wanted.tz}`);
}

/**
 * A clock that reads epoch milliseconds from a file, so two processes share one fake time.
 * `PRISM_AGENT_CLOCK=file:<path>`. Unset on a real run: the system clock is used.
 */
export function fileClock(path: string, pollMs = 5): SchedulerClock {
  const now = () => Number(readFileSync(path, "utf8").trim());
  return {
    now,
    sleep(ms, signal) {
      return new Promise((resolve) => {
        const until = now() + ms;
        const timer = setInterval(() => {
          if (signal.aborted || now() >= until) done();
        }, pollMs);
        const done = () => {
          clearInterval(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        signal.addEventListener("abort", done, { once: true });
        if (signal.aborted) done();
      });
    },
  };
}

export function clockFromEnv(value: string | undefined): SchedulerClock | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (!value.startsWith("file:")) throw new Error("PRISM_AGENT_CLOCK must be file:<path>");
  return fileClock(value.slice("file:".length));
}

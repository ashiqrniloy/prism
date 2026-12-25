import type { LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { SchedulerFiring, SchedulerHistoryEntry, ScheduleState } from "./state.js";

const entryOf = (firing: SchedulerFiring, startedAt: string): SchedulerHistoryEntry => ({
  firingId: firing.firingId,
  ...(firing.dueAt === undefined ? {} : { dueAt: firing.dueAt }),
  startedAt,
  ...(firing.finishedAt === undefined ? {} : { finishedAt: firing.finishedAt }),
  status: firing.status,
  ...(firing.reason === undefined ? {} : { reason: firing.reason }),
});

/** Makes `firing` the schedule's latest one and puts it at the head of its bounded history. */
export function addFiring(state: ScheduleState, firing: SchedulerFiring & { readonly startedAt: string }, limit: number): ScheduleState {
  return { ...state, lastFiring: firing, history: [entryOf(firing, firing.startedAt), ...(state.history ?? [])].slice(0, limit) };
}

/**
 * Replaces the record of a firing already on the schedule, wherever it still is: a later occurrence may have
 * taken `lastFiring`, and the history may have dropped it. `undefined` when the schedule no longer holds it.
 */
export function settleFiring(state: ScheduleState, firing: SchedulerFiring): ScheduleState | undefined {
  const latest = state.lastFiring?.firingId === firing.firingId;
  if (!latest && !state.history?.some((entry) => entry.firingId === firing.firingId)) return undefined;
  return {
    ...state,
    ...(latest ? { lastFiring: firing } : {}),
    ...(state.history === undefined
      ? {}
      : { history: state.history.map((entry) => (entry.firingId === firing.firingId ? entryOf(firing, entry.startedAt) : entry)) }),
  };
}

/**
 * Firings recorded `running` that started before `startedBefore`: the latest one and every older one in the history.
 * A row written before firings carried `startedAt` falls back to `updatedAt`, which is never earlier than the start.
 */
export function staleFirings(state: ScheduleState, updatedAt: string, startedBefore: number): readonly SchedulerFiring[] {
  const older = (state.history ?? []).filter((entry) => entry.firingId !== state.lastFiring?.firingId);
  return [...(state.lastFiring === undefined ? [] : [state.lastFiring]), ...older].filter(
    (firing) => firing.status === "running" && Date.parse(firing.startedAt ?? updatedAt) < startedBefore,
  );
}

/** The lease key of one occurrence: the claim takes it and the sweep looks it up. */
export const firingLeaseKey = (scheduleId: string, dueAt: string) => ({
  namespace: "headless.firing",
  key: `${scheduleId}:${dueAt}`,
});

export async function firingLeaseHeld(
  leases: LeaseStore | false,
  scope: { readonly tenantId?: string; readonly accountId?: string; readonly userId?: string },
  scheduleId: string,
  firing: SchedulerFiring,
): Promise<boolean> {
  if (leases === false || firing.dueAt === undefined) return false;
  return (await leases.getLease({ ...scope, ...firingLeaseKey(scheduleId, firing.dueAt) })) !== null;
}

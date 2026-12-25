// Plan 079 Task 2: channel limits. Defaults come from the Task 1 review section 6; hard caps
// cannot be raised, only lowered (the store/platform ceilings in that table stay above them).
import type { ChannelLimits, ResolvedChannelLimits } from "./types.js";

export const DEFAULT_CHANNEL_LIMITS: ResolvedChannelLimits = {
  maxInputBytes: 32 * 1024,
  maxResponseBytes: 64 * 1024,
  maxPendingPerBinding: 8,
  maxPendingPerProcess: 100,
  maxActiveSessions: 4,
  maxRoutes: 1_000,
  maxSeenEventsPerConnection: 1_000,
  stopDeadlineMs: 30_000,
  retentionDays: 7,
  maxJournalPage: 100,
  maxJournalRecordBytes: 128 * 1024,
  leaseTtlMs: 30_000,
  approvalTtlMs: 5 * 60_000,
  maxAttachmentBytes: 1024 * 1024,
  maxRetryAfterMs: 60_000,
  previewIntervalMs: 250,
  maxOutboundFileBytes: 10 * 1024 * 1024,
  maxOutboundFiles: 4,
};

export function resolveChannelLimits(input: ChannelLimits = {}): ResolvedChannelLimits {
  const out = {} as Record<string, number>;
  // `retentionSweepMs` has no default, so the loop never visits it.
  for (const key of Object.keys(DEFAULT_CHANNEL_LIMITS) as (keyof ResolvedChannelLimits)[]) {
    const value = (input[key] ?? DEFAULT_CHANNEL_LIMITS[key]) as number;
    // Host-set: the host's value is the cap (plan 239 Task 5). `previewIntervalMs: 0` previews every delta.
    const floor = key === "previewIntervalMs" ? 0 : 1;
    if (!Number.isFinite(value) || value < floor) {
      throw new TypeError(`Channel limit ${key} must be a positive number`);
    }
    out[key] = value;
  }
  // Off unless the host sets it (plan 263 Task 6): a host may keep journal records for audit.
  const sweepMs = input.retentionSweepMs;
  if (sweepMs === undefined) return out as unknown as ResolvedChannelLimits;
  if (!Number.isFinite(sweepMs) || sweepMs < 1) throw new TypeError("Channel limit retentionSweepMs must be a positive number");
  return { ...(out as unknown as ResolvedChannelLimits), retentionSweepMs: sweepMs };
}

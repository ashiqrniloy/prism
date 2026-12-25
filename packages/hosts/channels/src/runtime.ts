import { randomUUID } from "node:crypto";
import type { Agent } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { createAdmissionAudit } from "./admission-audit.js";
import { createChannelApprovalStore } from "./approvals.js";
import { createChannelDeliveryJournal } from "./delivery.js";
import { registerChannelHostUi } from "./host-ui.js";
import { resolveChannelLimits } from "./limits.js";
import { createRuntimeAdmit } from "./runtime-admit.js";
import { createRuntimeCore } from "./runtime-core.js";
import { createRuntimeReconcile } from "./runtime-reconcile.js";
import { createRuntimeTurn } from "./runtime-turn.js";
import type { Counters, RuntimeContext } from "./runtime-types.js";
import { createThreadSessions } from "./shared-thread.js";
import { createChannelStateStore } from "./state.js";
import type { ChannelAdmission, ChannelAdmitOptions, ChannelInboundEvent, ChannelRuntime, ChannelRuntimeOptions } from "./types.js";

export function createChannelRuntime(agent: Agent, options: ChannelRuntimeOptions): ChannelRuntime {
  const limits = resolveChannelLimits(options.limits);
  const threads = createThreadSessions(options);
  const audit = createAdmissionAudit(options, (connectionId, message) => {
    try {
      const safe = options.redactor === undefined ? message : options.redactor.redact(message);
      agent.config?.host?.log?.error("channel admission audit failed", { connectionId, message: safe });
    } catch {
      // A failing logger must not surface as a failed admission.
    }
  });
  const journal =
    options.checkpoints === undefined
      ? undefined
      : createChannelStateStore({ checkpoints: options.checkpoints, maxJournalRecordBytes: limits.maxJournalRecordBytes });
  const replies =
    options.checkpoints === undefined
      ? undefined
      : createChannelDeliveryJournal({ checkpoints: options.checkpoints, maxJournalRecordBytes: limits.maxJournalRecordBytes });
  const counters: Counters = {
    admitted: 0,
    denied: 0,
    unsupported: 0,
    duplicates: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    suspended: 0,
    deliveries: 0,
    deliveryFailures: 0,
    renderFallbacks: 0,
    truncated: 0,
    storageFailures: 0,
    leaseLosses: 0,
  };
  const ctx: RuntimeContext = {
    agent,
    options,
    threads,
    audit,
    lifecycle: options.lifecycle,
    abortForDrain: () => {},
    limits,
    redactor: options.redactor,
    journal,
    replies,
    approvals: options.checkpoints === undefined ? undefined : createChannelApprovalStore(options.checkpoints),
    leaseOwnerId: `channel-runtime-${randomUUID()}`,
    counters,
    routes: new Map(),
    seenEvents: new Map(),
    inflight: new Set(),
    slotWaiters: [],
    activeRuns: 0,
    stopped: false,
  };
  const core = createRuntimeCore(ctx);
  const turns = createRuntimeTurn(ctx, core);
  const admissions = createRuntimeAdmit(ctx, core, turns);
  const recovery = createRuntimeReconcile(ctx, core);
  const hostDraining = (): Error => Object.assign(new Error("host draining"), { code: "host_draining", name: "HostDrainingError" });
  ctx.abortForDrain = () => {
    void recovery.stop(hostDraining()).catch(ignore("a channel drain abort must not leak a rejection"));
  };
  let ui: ReturnType<typeof registerChannelHostUi>;
  // Off by default; one sweep at a time, never on the message path.
  let sweeping = false;
  const sweepTimer =
    limits.retentionSweepMs === undefined || journal === undefined
      ? undefined
      : setInterval(() => {
          if (sweeping) return;
          sweeping = true;
          void recovery
            .sweep()
            .catch(() => {
              counters.storageFailures += 1;
            })
            .finally(() => {
              sweeping = false;
            });
        }, limits.retentionSweepMs);
  sweepTimer?.unref?.();
  async function admitEvent(event: ChannelInboundEvent, admitOptions?: ChannelAdmitOptions): Promise<ChannelAdmission> {
    if (
      ctx.stopped ||
      (ctx.lifecycle !== undefined && !ctx.lifecycle.admit()) ||
      !core.validEvent(event) ||
      Buffer.byteLength(event.text, "utf8") > limits.maxInputBytes ||
      core.declaredAttachmentBytes(event) > limits.maxAttachmentBytes
    )
      return admissions.admit(event, admitOptions);
    if (admitOptions?.refuse !== undefined) return core.denial(admitOptions.refuse);
    return (await ui.admit(event)) ?? (await admissions.admit(event, admitOptions));
  }
  const runtime: ChannelRuntime = {
    async admit(event, admitOptions) {
      const admission = await admitEvent(event, admitOptions);
      if (audit !== undefined) core.track(audit.record(event, audit.noted(event), admission));
      return admission;
    },
    async notify(input) {
      const admission = await admissions.notifyBinding(input);
      if (audit !== undefined) {
        const { connectionId, externalConversationId, threadId, notifyId: eventId } = input ?? {};
        const about = { action: "notify" as const, principal: input?.identity?.principal };
        core.track(audit.record({ connectionId, externalConversationId, threadId, eventId }, about, admission));
      }
      return admission;
    },
    drain: recovery.drain,
    diagnostics: recovery.diagnostics,
    async stop() {
      if (sweepTimer !== undefined) clearInterval(sweepTimer);
      ui.close();
      await recovery.stop();
    },
    reconcile: recovery.reconcile,
    listUnresolved: recovery.listUnresolved,
    prune: recovery.prune,
    sweep: recovery.sweep,
  };
  ui = registerChannelHostUi(runtime, ctx, core);
  return runtime;
}

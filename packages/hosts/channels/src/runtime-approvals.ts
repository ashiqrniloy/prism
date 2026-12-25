// Plan 270 Task 5: issuing approval cards. Reads what the run waits on from the session's stored suspension, asks the
// host who may decide, and binds one token to the card. Answers are handled in `runtime-admit.ts`.
import { pendingSuspensionOf, resolveCeilings, runStateBounds, type SuspendedRunEntryData } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { allHeld, cardCalls, DEFAULT_CARD_CODE_UNITS, fullCard, UNDECIDABLE_NOTICE, withheldCards } from "./approval-card.js";
import { approverRef, DESIGNATED_SCOPE, type DesignatedApproval } from "./approvals.js";
import type { RuntimeCore } from "./runtime-core.js";
import { MAX_ERROR_BYTES, MAX_ID_BYTES, type RouteState, type RuntimeContext, type Turn } from "./runtime-types.js";
import type { ChannelApprovalControl, ChannelApprovalRequest, ChannelInboundEvent, ChannelReplyControl } from "./types.js";

/** A card ready to send. Without `controls` nobody can decide in chat. */
export interface IssuedApproval {
  readonly text: string;
  readonly controls?: readonly ChannelReplyControl[];
  readonly card?: true;
  /** Set when the card goes to another conversation than the requester's. */
  readonly to?: DesignatedApproval["destination"];
}

/** The approval answer an event carries: a parsed button, or a typed `/approve <token>` or `/deny <token>`. */
export function approvalFromEvent(event: ChannelInboundEvent): ChannelApprovalControl | undefined {
  if (event.approval !== undefined) {
    const control = event.approval;
    if (
      typeof control?.token === "string" &&
      /^[A-Za-z0-9_-]{32,64}$/.test(control.token) &&
      (control.outcome === "allow_once" || control.outcome === "reject_once")
    ) {
      return control;
    }
    return undefined;
  }
  const match = /^\/(approve|deny)\s+([A-Za-z0-9_-]{32,64})$/i.exec(event.text.trim());
  if (match === null || match[1] === undefined || match[2] === undefined) return undefined;
  return { token: match[2], outcome: match[1].toLowerCase() === "approve" ? "allow_once" : "reject_once" };
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_ID_BYTES;
}

export function createRuntimeApprovals(ctx: RuntimeContext, core: RuntimeCore) {
  const { approvals, counters, limits, options, redactor } = ctx;
  const ceilings = resolveCeilings(ctx.agent.config?.ceilings);

  function logFailure(message: string, connectionId: string, error: unknown): void {
    try {
      const detail = core.boundText(core.redact(error instanceof Error ? error.message : String(error)), MAX_ERROR_BYTES);
      ctx.agent.config?.host?.log?.error(message, { connectionId, message: detail });
    } catch {
      // A failing logger must not stop the approval.
    }
  }

  /** The stored suspension of the route's run, with its calls; `undefined` when the session waits on something else. */
  async function readSuspension(run: { readonly sessionId: string; readonly runId: string }): Promise<SuspendedRunEntryData | undefined> {
    const session = await ctx.agent.session({ id: run.sessionId });
    try {
      const suspension = pendingSuspensionOf(await session.entries(), runStateBounds(ceilings));
      return suspension?.runId === run.runId ? suspension : undefined;
    } finally {
      await session.close().catch(ignore("closing the session must not mask what was read from it"));
    }
  }

  /** The host's approvers, checked; `undefined` when nobody it named can decide. */
  async function designate(request: ChannelApprovalRequest, turn: Turn): Promise<DesignatedApproval | undefined> {
    const { event } = turn;
    try {
      const target = await options.approvers?.(request);
      const active = Array.isArray(target?.identities) ? target.identities.filter((identity) => core.identityActive(identity)) : [];
      if (target === undefined || active.length === 0) throw new Error("approvers named no active identity");
      const destination =
        target.destination === "thread"
          ? { externalConversationId: event.externalConversationId, threadId: event.threadId }
          : { externalConversationId: target.destination?.externalConversationId, threadId: target.destination?.threadId };
      if (!validId(destination.externalConversationId) || (destination.threadId !== undefined && !validId(destination.threadId))) {
        throw new Error("approvers named no valid destination");
      }
      return {
        approvers: active.map(approverRef),
        destination: {
          externalConversationId: destination.externalConversationId,
          ...(destination.threadId === undefined ? {} : { threadId: destination.threadId }),
        },
        origin: {
          ownership: turn.ownership,
          eventId: event.eventId,
          ...(event.claims === undefined ? {} : { claims: event.claims }),
        },
      };
    } catch (error) {
      logFailure("channel approvers failed", event.connectionId, error);
      return undefined;
    }
  }

  async function decisionUrl(request: ChannelApprovalRequest): Promise<string | undefined> {
    try {
      const url = await options.decisionUrl?.(request);
      return typeof url === "string" ? url : undefined;
    } catch (error) {
      logFailure("channel decisionUrl failed", request.route.connectionId, error);
      return undefined;
    }
  }

  /** Whether the platform and the reply cap both take the text as one uncut message. */
  function fits(text: string): boolean {
    const { cardCodeUnits, maxCardCodeUnits = DEFAULT_CARD_CODE_UNITS } = options.capabilities ?? {};
    return (cardCodeUnits?.(text) ?? text.length) <= maxCardCodeUnits && Buffer.byteLength(text, "utf8") <= limits.maxResponseBytes;
  }

  /**
   * The card for what the route's run waits on, with a fresh one-use token bound to the requester or to the host's
   * approvers. `undefined` on a storage failure.
   */
  async function issue(turn: Turn, route: RouteState, prefix = ""): Promise<IssuedApproval | undefined> {
    const run = route.suspendedRun;
    if (approvals === undefined || run === undefined) return { text: UNDECIDABLE_NOTICE };
    const { event, authorization } = turn;
    try {
      const suspension = await readSuspension(run);
      const pending = suspension?.interruption.pendingDecisions ?? [];
      const [first] = pending;
      if (suspension === undefined || first === undefined) return { text: UNDECIDABLE_NOTICE };
      const request: ChannelApprovalRequest = {
        pending,
        requester: authorization.identity,
        route: {
          connectionId: event.connectionId,
          externalConversationId: event.externalConversationId,
          externalActorId: event.externalActorId,
          ...(event.threadId === undefined ? {} : { threadId: event.threadId }),
          sessionId: run.sessionId,
          runId: run.runId,
        },
      };
      const designated = options.approvers === undefined ? undefined : await designate(request, turn);
      if (options.approvers !== undefined && designated === undefined) return { text: UNDECIDABLE_NOTICE };

      const calls = cardCalls(suspension, redactor, ceilings.askPreviewChars);
      const held = allHeld(calls);
      const full = fullCard(calls, prefix);
      const complete = full !== undefined && fits(full);
      const short = complete ? [] : withheldCards(calls, prefix, await decisionUrl(request));
      const text = complete ? full : (short.find(fits) ?? (short.at(-1) as string));

      const { token } = await approvals.create({
        ownership: designated === undefined ? turn.ownership : DESIGNATED_SCOPE,
        identity: authorization.identity,
        connectionId: event.connectionId,
        externalConversationId: event.externalConversationId,
        externalActorId: event.externalActorId,
        ...(event.threadId === undefined ? {} : { threadId: event.threadId }),
        grantRevision: authorization.grantRevision,
        agentAlias: route.alias,
        sessionId: run.sessionId,
        runId: run.runId,
        approvalId: first.approvalId,
        approvalIds: pending.map((entry) => entry.approvalId),
        ...(designated === undefined ? {} : { designated }),
        ...(held ? { held } : {}),
        outcome: complete ? "any" : "reject_once",
        ttlMs: limits.approvalTtlMs,
      });
      const deny = { label: "Deny", value: `p:d:${token}` };
      const to = designated?.destination;
      const elsewhere = to !== undefined && (to.externalConversationId !== event.externalConversationId || to.threadId !== event.threadId);
      return {
        text,
        card: true,
        controls: complete ? [{ label: held ? "Check again" : "Allow once", value: `p:a:${token}` }, deny] : [deny],
        ...(elsewhere ? { to } : {}),
      };
    } catch {
      counters.storageFailures += 1;
      return undefined;
    }
  }

  return { issue };
}

export type RuntimeApprovals = ReturnType<typeof createRuntimeApprovals>;

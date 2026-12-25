import { createHash } from "node:crypto";
import { type OwnershipScope } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { approverRef, type ChannelApprovalRecord, DESIGNATED_SCOPE, type DesignatedApproval, isApprover } from "./approvals.js";
import type { AgentIdentity } from "./identity.js";
import { approvalFromEvent } from "./runtime-approvals.js";
import type { RuntimeCore } from "./runtime-core.js";
import { type ResumeRequest, type RuntimeTurn, sameGrant } from "./runtime-turn.js";
import {
  APPROVAL_REISSUED_NOTICE,
  AWAITING_DECISION_NOTICE,
  type CommandName,
  HELP_TEXT,
  MAX_ID_BYTES,
  parseCommand,
  REQUESTER_LOST_NOTICE,
  type RouteState,
  type RuntimeContext,
  type Turn,
} from "./runtime-types.js";
import { SHARED_THREAD_ACTOR } from "./shared-thread.js";
import { bindingActorFor, CHANNEL_JOURNAL_NAMESPACES, type ChannelBindingRecord, type StoredChannelRecord } from "./state.js";
import type {
  ChannelAction,
  ChannelAdmission,
  ChannelAdmitOptions,
  ChannelApprovalControl,
  ChannelAuthorization,
  ChannelInboundEvent,
  ChannelNotifyInput,
} from "./types.js";

/** Binding records read per page when `notify` looks a route up in the journal. */
const NOTIFY_SCAN_PAGE = 100;

export function createRuntimeAdmit(ctx: RuntimeContext, core: RuntimeCore, turnRuntime: RuntimeTurn) {
  const { approvals, counters, journal, limits, options, routes, threads } = ctx;
  const {
    alreadySeen,
    authorizeEvent,
    beginOperation,
    bindingKeyFor,
    declaredAttachmentBytes,
    denial,
    dropOperation,
    ensureRoute,
    hydrateRoute,
    identityActive,
    key,
    nowIso,
    pendingCount,
    redact,
    resolveNewSessionId,
    settleOperation,
    track,
    unsupported,
    validEvent,
  } = core;
  const { commandNotice, enqueue, issueApproval, notify, sameOwnership, sendApproval, sideTurn, startResume } = turnRuntime;

  type StoredApproval = NonNullable<Awaited<ReturnType<NonNullable<typeof approvals>["load"]>>>;

  /** The card's record: in the clicker's own scope, or, when the host names approvers, in the runtime's. */
  async function loadApproval(token: string, turn: Turn): Promise<(StoredApproval & { readonly ownership: OwnershipScope }) | undefined> {
    const ownership = options.approvers === undefined ? turn.ownership : DESIGNATED_SCOPE;
    const stored = await approvals?.load({ ownership, connectionId: turn.event.connectionId, token });
    return stored === undefined || stored === null ? undefined : { ...stored, ownership };
  }

  /** Whether this person may answer this card from this place. */
  function mayAnswer(record: ChannelApprovalRecord, event: ChannelInboundEvent, authorization: ChannelAuthorization): boolean {
    const { designated } = record;
    if ((designated === undefined) !== (options.approvers === undefined)) return false;
    const place = designated?.destination ?? record;
    if (place.externalConversationId !== event.externalConversationId || place.threadId !== event.threadId) return false;
    if (designated !== undefined) return isApprover(designated, authorization.identity);
    return record.externalActorId === event.externalActorId && sameGrant(record, authorization);
  }

  /**
   * The turn a card for named approvers resumes: the requester's, authorized again. `lost` when the requester would
   * no longer be let in as the person the card was made for; its turn then answers the approver.
   */
  async function requesterTurn(
    record: ChannelApprovalRecord,
    designated: DesignatedApproval,
    click: Turn,
  ): Promise<{ readonly turn: Turn; readonly event: ChannelInboundEvent; readonly lost: boolean } | ChannelAdmission> {
    const { origin } = designated;
    const event: ChannelInboundEvent = {
      connectionId: record.connectionId,
      externalConversationId: record.externalConversationId,
      externalActorId: record.externalActorId,
      ...(record.threadId === undefined ? {} : { threadId: record.threadId }),
      eventId: origin.eventId,
      text: "",
      ...(origin.claims === undefined ? {} : { claims: origin.claims }),
    };
    const base = {
      ownership: origin.ownership,
      alias: record.agentAlias,
      operationId: `${click.operationId}-run`,
      cancelled: false,
    };
    const authorization = await authorizeEvent(event, "message");
    // The authorizer failed rather than refused: the card stays usable.
    if ("status" in authorization && authorization.reason === "authorization_failed") return authorization;
    if (!("status" in authorization) && sameGrant(record, authorization)) {
      const ownership = await threads.ownershipFor(event, authorization.identity);
      if (ownership === "authorization_failed") return denial(ownership);
      if (typeof ownership !== "string" && sameOwnership(ownership, origin.ownership)) {
        return { turn: { ...base, event, authorization }, event, lost: false };
      }
    }
    return { turn: { ...base, event: click.event, authorization: click.authorization }, event, lost: true };
  }

  async function handleApproval(event: ChannelInboundEvent, authorization: ChannelAuthorization, turn: Turn): Promise<ChannelAdmission> {
    const control = approvalFromEvent(event);
    if (control === undefined || approvals === undefined) return denial(control === undefined ? "rejected" : "unavailable");
    let stored: Awaited<ReturnType<typeof loadApproval>>;
    try {
      stored = await loadApproval(control.token, turn);
    } catch {
      counters.storageFailures += 1;
      return denial("unavailable");
    }
    if (stored === undefined) return denial("rejected");
    const { record } = stored;
    if (
      record.state !== "pending" ||
      (record.outcome !== "any" && record.outcome !== control.outcome) ||
      record.connectionId !== event.connectionId ||
      !mayAnswer(record, event, authorization)
    ) {
      return denial("rejected");
    }
    if (record.designated === undefined) return await answerCard(stored, control, turn, { turn, event, lost: false });
    const requester = await requesterTurn(record, record.designated, turn);
    if ("status" in requester) return requester;
    // The run's further replies are journaled in the requester's scope, where `reconcile` finds them.
    if (journal !== undefined && (await beginOperation(requester.turn, "approval", { advanceCursor: false })) === "unavailable") {
      return denial("unavailable");
    }
    const outcome = await answerCard(stored, control, turn, requester);
    if (outcome.status !== "accepted") await dropOperation(requester.turn);
    return outcome;
  }

  /** Uses the token once: resumes the run with the decision, drops it, or sends an expired card again. */
  async function answerCard(
    stored: StoredApproval & { readonly ownership: OwnershipScope },
    control: ChannelApprovalControl,
    click: Turn,
    requester: { readonly turn: Turn; readonly event: ChannelInboundEvent; readonly lost: boolean },
  ): Promise<ChannelAdmission> {
    const { record } = stored;
    const { turn } = requester;
    const route = ensureRoute(requester.event, turn.ownership, record.agentAlias ?? "default");
    if (route === undefined) return denial("capacity");
    const hydrated = await hydrateRoute(route, turn, record.designated === undefined);
    if (hydrated !== "ok") return denial(hydrated === "missing" ? "rejected" : "unavailable");
    // Read again after the token is used: with several approvers another click may have won meanwhile.
    const waiting = (): boolean => {
      const run = route.suspendedRun;
      return (
        !route.resuming &&
        run !== undefined &&
        run.runId === record.runId &&
        run.sessionId === record.sessionId &&
        (run.approvalId === undefined || run.approvalId === record.approvalId)
      );
    };
    if (!waiting()) return denial("rejected");
    const expired = Date.parse(record.expiresAt) <= Date.now();
    try {
      const consumed = await approvals?.consume({
        ownership: stored.ownership,
        connectionId: record.connectionId,
        token: control.token,
        expectedVersion: stored.version,
        // An expired token is only retired (CAS), so one stale click sends one new card.
        ...(expired ? { acceptExpired: true } : { decidedBy: approverRef(click.authorization.identity), decision: control.outcome }),
      });
      if (consumed !== "consumed" || !waiting()) return denial("rejected");
      if (expired && !requester.lost) {
        const card = await issueApproval(turn, route, `${APPROVAL_REISSUED_NOTICE}\n\n`);
        if (card === undefined) return denial("unavailable");
        await settleOperation(turn, "succeeded", { errorCode: "approval_reissued" });
        track(sendApproval(turn, card, true));
        counters.admitted += 1;
        return { status: "accepted", operationId: click.operationId };
      }
      await settleOperation(turn, "succeeded");
      if (!waiting()) return denial("rejected");
      startResume(route, turn, resumeFor(record, control, click, requester.lost));
      counters.admitted += 1;
      return { status: "accepted" };
    } catch {
      counters.storageFailures += 1;
      return denial("unavailable");
    }
  }

  /** What one answer does to the run; a card for named approvers also says who decided. */
  function resumeFor(record: ChannelApprovalRecord, control: ChannelApprovalControl, click: Turn, lost: boolean): ResumeRequest {
    if (lost) return { decisions: [], action: "command", authorized: true, notice: REQUESTER_LOST_NOTICE };
    const decisions = (record.approvalIds ?? [record.approvalId]).map((approvalId) => ({ approvalId, outcome: control.outcome }));
    if (record.designated === undefined) return { decisions, action: "approval", approval: record };
    const verb = control.outcome !== "allow_once" ? "Denied" : record.held ? "Checked again" : "Approved";
    const notice = redact(`${verb} by ${threads.labelOf(click.authorization.identity)}.`);
    const { destination } = record.designated;
    if (destination.externalConversationId !== record.externalConversationId || destination.threadId !== record.threadId) {
      track(notify(sideTurn(click, "decided"), notice));
    }
    return { decisions, action: "approval", approval: record, authorized: true, notice };
  }

  /** A command's reply: one notice, and the command counts as admitted. */
  function answered(turn: Turn, text: string): ChannelAdmission {
    commandNotice(turn, text);
    counters.admitted += 1;
    return { status: "accepted" };
  }

  /**
   * The journal-retry wrapper the commands share: save a binding over the route's version, and on a
   * conflict reload once and save over the current version. `"conflict"` when a concurrent change won
   * both times (or removed the record), `"unavailable"` when the journal is absent or failed: a store
   * outage is never reported as a conflict (plan 267 Task 6).
   */
  async function saveBindingRetrying(
    route: RouteState,
    ownership: OwnershipScope,
    record: ChannelBindingRecord,
  ): Promise<StoredChannelRecord<ChannelBindingRecord> | "conflict" | "unavailable"> {
    if (journal === undefined) return "unavailable";
    const bindingKey = bindingKeyFor(route, ownership);
    try {
      const saved = await journal.saveBinding(bindingKey, record, route.bindingVersion ?? 0, route.lease?.fencingToken);
      if (saved !== null) return saved;
      const current = await journal.loadBinding(bindingKey);
      if (current === null) return "conflict";
      return (await journal.saveBinding(bindingKey, record, current.version, route.lease?.fencingToken)) ?? "conflict";
    } catch {
      // The journal threw (not a CAS miss, which is `null`): the caller reports it as unavailable.
      return "unavailable";
    }
  }

  function statusCommand(route: RouteState, turn: Turn): ChannelAdmission {
    const state = route.resuming
      ? "resuming"
      : route.active !== undefined
        ? "running"
        : route.suspended
          ? "awaiting decision"
          : route.queue.length > 0
            ? `queued (${route.queue.length})`
            : "idle";
    return answered(turn, `Agent: ${route.alias}; state: ${state}.`);
  }

  async function newCommand(route: RouteState, turn: Turn): Promise<ChannelAdmission> {
    if (route.suspended) return answered(turn, "Resolve or cancel the suspended request before starting a new conversation.");
    if (route.active !== undefined || route.queue.length > 0) {
      return answered(turn, "Finish or cancel the current request before starting a new conversation.");
    }
    if (journal !== undefined && route.sessionId !== undefined) {
      const nextGeneration = route.generation + 1;
      const saved = await saveBindingRetrying(route, turn.ownership, {
        sessionId: await resolveNewSessionId(turn, route, nextGeneration),
        agentAlias: route.alias,
        generation: nextGeneration,
        suspended: false,
        updatedAt: nowIso(),
      });
      if (saved === "unavailable") {
        counters.storageFailures += 1;
        commandNotice(turn, "Could not start a new conversation. Try again.");
        return denial("unavailable");
      }
      if (saved === "conflict") return answered(turn, "Could not start a new conversation: the conversation changed meanwhile. Try again.");
      route.bindingVersion = saved.version;
    }
    route.generation += 1;
    route.sessionId = undefined;
    route.leafId = undefined;
    route.suspended = false;
    return answered(turn, "Started a new conversation.");
  }

  async function cancelCommand(route: RouteState, turn: Turn): Promise<ChannelAdmission> {
    if (route.suspended && !route.resuming && route.suspendedRun !== undefined) {
      try {
        await settleOperation(turn, "succeeded");
        const approvalId = (route.suspendedRun as { approvalId?: string }).approvalId ?? "cancel";
        startResume(route, turn, { decisions: [{ approvalId, outcome: "reject_once" }], action: "command" });
        counters.admitted += 1;
        return { status: "accepted" };
      } catch {
        return denial("unavailable");
      }
    }
    const active = route.active;
    const queued = route.queue.filter((queuedTurn) => !queuedTurn.cancelled);
    if (active?.controller !== undefined) active.controller.abort(new Error("Channel user cancelled the request"));
    for (const queuedTurn of queued) {
      queuedTurn.cancelled = true;
      track(settleOperation(queuedTurn, "cancelled", { errorCode: "cancelled_while_queued" }));
    }
    const suffix = queued.length === 1 ? "" : "s";
    if (active?.controller !== undefined && queued.length > 0) {
      return answered(turn, `Cancelling the current request and ${queued.length} queued request${suffix}.`);
    }
    if (active?.controller !== undefined) return answered(turn, "Cancelling the current request.");
    if (queued.length > 0) return answered(turn, `Cancelled ${queued.length} queued request${suffix}.`);
    return answered(turn, "Nothing to cancel.");
  }

  async function handleCommand(name: CommandName, event: ChannelInboundEvent, turn: Turn): Promise<ChannelAdmission> {
    if (name === "help") return answered(turn, HELP_TEXT);
    const route = ensureRoute(event, turn.ownership, turn.alias);
    if (route === undefined) return denial("capacity");
    if ((await hydrateRoute(route, turn)) === "unavailable") return denial("unavailable");
    if (name === "status") return statusCommand(route, turn);
    if (name === "new") return await newCommand(route, turn);
    return await cancelCommand(route, turn);
  }

  /**
   * Validate host-supplied notify input. Ids only: nothing here is used as a destination, and
   * `text` reaches the bound conversation alone (redacted, bounded by the reply cap).
   */
  function validNotifyInput(input: ChannelNotifyInput): boolean {
    if (input === null || typeof input !== "object") return false;
    if (typeof input.text !== "string" || input.text.trim().length === 0) return false;
    if (input.threadId !== undefined && !boundedId(input.threadId)) return false;
    return boundedId(input.connectionId) && boundedId(input.externalConversationId) && boundedId(input.notifyId, 8);
  }

  function boundedId(value: string, reserved = 0): boolean {
    return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_ID_BYTES - reserved;
  }

  /**
   * Whether the event's route already has a conversation: the live route, else the stored binding. Creates
   * neither, so chatter in an unrelated thread leaves nothing behind.
   */
  async function routeBound(event: ChannelInboundEvent, ownership: OwnershipScope): Promise<boolean | "unavailable"> {
    const route = routes.get(threads.routeKeyOf(event, ownership));
    if (route !== undefined && (route.hydrated || route.sessionId !== undefined || route.generation > 0)) return true;
    if (route?.active !== undefined || (route?.queue.length ?? 0) > 0) return true;
    if (journal === undefined) return false;
    try {
      const stored = await journal.loadBinding({
        ownership,
        connectionId: event.connectionId,
        externalConversationId: event.externalConversationId,
        externalActorId: threads.routeActorOf(event),
        ...(event.threadId === undefined ? {} : { threadId: event.threadId }),
      });
      return stored !== null;
    } catch {
      counters.storageFailures += 1;
      return "unavailable";
    }
  }

  /** The scope an authorized event runs under, or why it goes no further (a follow-up needs a bound thread). */
  async function scopeEvent(event: ChannelInboundEvent, identity: AgentIdentity): Promise<OwnershipScope | ChannelAdmission> {
    const ownership = await threads.ownershipFor(event, identity);
    if (typeof ownership === "string") return denial(ownership);
    if (event.followUp !== true) return ownership;
    const bound = await routeBound(event, ownership);
    if (bound === "unavailable") return denial("unavailable");
    return bound ? ownership : unsupported("unbound_thread");
  }

  /**
   * The one already-bound route this notice may address: exact destination, same ownership (when
   * the route recorded it), and never a guess. Plan 263 Task 8: with a journal, the owner's stored
   * bindings are read too, so a notice works after a restart before the user writes again. More
   * than one bound actor or alias for the pair is `ambiguous`: notify is unicast and has no fan-out.
   * A shared thread has one route, looked up by its marker.
   */
  async function notifyRoute(
    input: ChannelNotifyInput,
    ownership: OwnershipScope,
  ): Promise<RouteState | "ambiguous" | "capacity" | "unavailable" | undefined> {
    const eventFor = (externalActorId: string): ChannelInboundEvent => ({
      connectionId: input.connectionId,
      externalConversationId: input.externalConversationId,
      externalActorId,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      eventId: `notify-${input.notifyId}`,
      text: "",
    });
    if (threads.isShared(input)) {
      const event = eventFor(SHARED_THREAD_ACTOR);
      const bound = await routeBound(event, ownership);
      if (bound === "unavailable") return "unavailable";
      return bound ? (ensureRoute(event, ownership) ?? "capacity") : undefined;
    }
    const candidates = new Map<string, RouteState | { readonly externalActorId: string; readonly alias: string }>();
    const candidateKey = (actor: string, alias: string | undefined): string => key([actor, alias ?? "default"]);
    for (const route of routes.values()) {
      if (route.connectionId !== input.connectionId) continue;
      if (route.externalConversationId !== input.externalConversationId) continue;
      if (route.threadId !== input.threadId) continue;
      if (route.ownershipHint !== undefined && !sameOwnership(route.ownershipHint, ownership)) continue;
      candidates.set(candidateKey(route.externalActorId, route.alias), route);
    }
    if (journal !== undefined && candidates.size < 2) {
      const pair = {
        ownership,
        connectionId: input.connectionId,
        externalConversationId: input.externalConversationId,
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      };
      try {
        let cursor: string | undefined;
        do {
          const page = await journal.list<ChannelBindingRecord>({
            ownership,
            namespace: CHANNEL_JOURNAL_NAMESPACES.binding,
            limit: NOTIFY_SCAN_PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const entry of page.items) {
            const alias = typeof entry.record?.agentAlias === "string" ? entry.record.agentAlias : undefined;
            const actor = bindingActorFor(entry.key, alias, pair);
            // A shared binding left from an earlier `threadSessions: "shared"` is no sender's.
            if (actor === undefined || actor === SHARED_THREAD_ACTOR) continue;
            const id = candidateKey(actor, alias);
            if (!candidates.has(id)) candidates.set(id, { externalActorId: actor, alias: alias ?? "default" });
          }
          cursor = page.nextCursor;
        } while (cursor !== undefined && candidates.size < 2);
      } catch {
        counters.storageFailures += 1;
        return "unavailable";
      }
    }
    if (candidates.size > 1) return "ambiguous";
    const only = candidates.values().next().value;
    if (only === undefined || "queue" in only) return only;
    return ensureRoute(eventFor(only.externalActorId), ownership, only.alias) ?? "capacity";
  }

  function samePrincipal(left: AgentIdentity, right: AgentIdentity): boolean {
    return left.principal.kind === right.principal.kind && left.principal.id === right.principal.id;
  }

  /**
   * Host-initiated unicast notice: authorize the notification action for the bound actor, confirm
   * the caller's identity is the one that grant names, and reuse the notice reply path (staged
   * reply → `deliver`) without ever starting an agent run or touching the turn queue.
   */
  async function notifyBinding(input: ChannelNotifyInput): Promise<ChannelAdmission> {
    if (ctx.stopped || (ctx.lifecycle !== undefined && !ctx.lifecycle.admit())) return denial("stopped");
    if (!validNotifyInput(input)) return denial("malformed");
    if (!identityActive(input.identity)) return denial("revoked");
    const ownership = await threads.ownershipFor(input, input.identity);
    if (typeof ownership === "string") return denial(ownership);
    const route = await notifyRoute(input, ownership);
    if (route === undefined) return denial("rejected");
    if (route === "ambiguous") return denial("ambiguous_route");
    if (route === "capacity" || route === "unavailable") return denial(route);
    const event: ChannelInboundEvent = {
      connectionId: route.connectionId,
      externalConversationId: route.externalConversationId,
      externalActorId: route.externalActorId,
      ...(route.threadId === undefined ? {} : { threadId: route.threadId }),
      eventId: `notify-${input.notifyId}`,
      text: "",
    };
    const authorization = await authorizeEvent(event, "notify");
    if ("status" in authorization) return authorization;
    if (!admitting()) return denial("stopped");
    if (authorization.notifications !== true) return denial("rejected");
    if (!samePrincipal(authorization.identity, input.identity)) return denial("rejected");
    const granted = await threads.ownershipFor(event, authorization.identity);
    if (typeof granted === "string" || !sameOwnership(granted, ownership)) return denial("rejected");
    const operationId = `chan-op-${createHash("sha256")
      .update(
        key([
          "notify",
          route.connectionId,
          ownership.tenantId,
          ownership.accountId,
          ownership.userId,
          route.externalActorId,
          route.alias,
          input.notifyId,
        ]),
      )
      .digest("hex")
      .slice(0, 32)}`;
    const turn: Turn = { event, authorization, ownership, alias: route.alias, operationId, cancelled: false };
    const hydrated = await hydrateRoute(route, turn, false);
    if (hydrated === "unavailable") return denial("unavailable");
    if (hydrated === "missing") return denial("rejected");
    if (pendingCount() >= limits.maxPendingPerProcess) return denial("capacity");
    if (journal !== undefined) {
      const begun = await beginOperation(turn, "notify", { advanceCursor: false });
      if (begun === "unavailable") return denial("unavailable");
      if (begun === "duplicate") {
        counters.duplicates += 1;
        counters.admitted += 1;
        return { status: "accepted", operationId, duplicate: true };
      }
    } else if (alreadySeen(event)) {
      counters.duplicates += 1;
      counters.admitted += 1;
      return { status: "accepted", operationId, duplicate: true };
    }
    await notify(turn, redact(input.text));
    await settleOperation(turn, "succeeded");
    counters.admitted += 1;
    return { status: "accepted", operationId };
  }

  const admitting = () => !ctx.stopped && (ctx.lifecycle === undefined || ctx.lifecycle.admit());
  async function admit(event: ChannelInboundEvent, admitOptions: ChannelAdmitOptions = {}): Promise<ChannelAdmission> {
    if (!admitting()) return denial("stopped");
    if (!validEvent(event)) return denial("malformed");
    if (Buffer.byteLength(event.text, "utf8") > limits.maxInputBytes) return denial("oversized");
    if (declaredAttachmentBytes(event) > limits.maxAttachmentBytes) return denial("oversized");
    const control = approvalFromEvent(event);
    const command = control === undefined ? parseCommand(event.text, event.botUsername) : undefined;
    // `/status@another_bot` in a group chat is for that bot: no reply, no turn, nothing journaled.
    if (command === "ignored") return unsupported("unknown_command");
    const isCommand = command !== undefined;
    const action: ChannelAction = control === undefined ? (isCommand ? "command" : "message") : "approval";
    const authorization = await authorizeEvent(event, action);
    if ("status" in authorization) return authorization;
    const ownership = await scopeEvent(event, authorization.identity);
    if ("status" in ownership) return ownership;
    if (!admitting()) return denial("stopped");

    // One agent per connection: every route binds the default alias.
    const alias = "default";
    const operationId = `chan-op-${createHash("sha256")
      .update(key([event.connectionId, event.eventId]))
      .digest("hex")
      .slice(0, 32)}`;
    const turn: Turn = { event, authorization, ownership, alias, operationId, cancelled: false };

    if (journal !== undefined) {
      const begun = await beginOperation(turn, action);
      if (begun === "unavailable") return denial("unavailable");
      if (begun === "duplicate") {
        counters.duplicates += 1;
        counters.admitted += 1;
        return { status: "accepted", operationId, duplicate: true };
      }
    } else if (isCommand === false && alreadySeen(event)) {
      counters.duplicates += 1;
      counters.admitted += 1;
      return { status: "accepted", operationId, duplicate: true };
    }

    try {
      if (action === "approval") {
        const outcome = await handleApproval(event, authorization, turn);
        if (outcome.status === "accepted") await settleOperation(turn, "succeeded");
        else await dropOperation(turn);
        return outcome;
      }
      if (command !== undefined) {
        const outcome = await handleCommand(command.name, event, turn);
        if (outcome.status === "accepted") {
          await settleOperation(turn, "succeeded");
          if (turn.opRecord !== undefined && turn.opRecord.state === "accepted") counters.storageFailures += 1;
        } else {
          await dropOperation(turn); // denied or unsupported commands stay retryable
        }
        return outcome;
      }

      const route = ensureRoute(event, turn.ownership, alias);
      if (route === undefined) {
        await dropOperation(turn);
        return denial("capacity");
      }
      if ((await hydrateRoute(route, turn)) === "unavailable") {
        await dropOperation(turn);
        return denial("unavailable");
      }
      if (route.suspended) {
        track(notify(turn, AWAITING_DECISION_NOTICE));
        await dropOperation(turn);
        return denial("awaiting_decision");
      }
      if (route.queue.length >= limits.maxPendingPerBinding || pendingCount() >= limits.maxPendingPerProcess) {
        await dropOperation(turn);
        return denial("capacity");
      }
      if (admitOptions.prepare !== undefined) {
        // Media work (download, transcription, extraction) only for an authorized, routed turn.
        const prepared = await admitOptions.prepare(event);
        const text = prepared?.text ?? event.text;
        if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > limits.maxInputBytes) {
          await dropOperation(turn);
          return denial("oversized");
        }
        if (text !== event.text) turn.event = { ...event, text };
        // Preparation awaited: re-check what may have changed meanwhile.
        if (!admitting()) {
          await dropOperation(turn);
          return denial("stopped");
        }
        if (route.suspended) {
          track(notify(turn, AWAITING_DECISION_NOTICE));
          await dropOperation(turn);
          return denial("awaiting_decision");
        }
        if (route.queue.length >= limits.maxPendingPerBinding || pendingCount() >= limits.maxPendingPerProcess) {
          await dropOperation(turn);
          return denial("capacity");
        }
      }
      enqueue(route, turn, ownership);
      counters.admitted += 1;
      return { status: "accepted", operationId };
    } catch (error) {
      await dropOperation(turn).catch(ignore("rollback of a failed admission is best effort; the denial reports the failure"));
      counters.failed += 1;
      return denial(error instanceof TypeError ? "malformed" : "unavailable");
    }
  }

  return { admit, notifyBinding };
}

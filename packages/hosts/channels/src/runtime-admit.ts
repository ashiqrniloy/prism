import { createHash } from "node:crypto";
import { type OwnershipScope } from "@arnilo/prism";
import { type AgentIdentity, ownershipFromIdentity } from "./identity.js";
import type { RuntimeCore } from "./runtime-core.js";
import type { RuntimeTurn } from "./runtime-turn.js";
import {
  APPROVAL_REISSUED_NOTICE,
  AWAITING_DECISION_NOTICE,
  type CommandName,
  HELP_TEXT,
  MAX_ID_BYTES,
  parseCommand,
  type RouteState,
  type RuntimeContext,
  type Turn,
} from "./runtime-types.js";
import { bindingActorFor, CHANNEL_JOURNAL_NAMESPACES, type ChannelBindingRecord } from "./state.js";
import type {
  ChannelAction,
  ChannelAdmission,
  ChannelAdmitOptions,
  ChannelAuthorization,
  ChannelInboundEvent,
  ChannelNotifyInput,
} from "./types.js";

/** Binding records read per page when `notify` looks a route up in the journal. */
const NOTIFY_SCAN_PAGE = 100;

export function createRuntimeAdmit(ctx: RuntimeContext, core: RuntimeCore, turnRuntime: RuntimeTurn) {
  const { approvals, counters, journal, limits, routes } = ctx;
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
  const { approvalFromEvent, commandNotice, enqueue, notify, reissueApprovalControls, sameOwnership, startResume } = turnRuntime;
  async function handleApproval(event: ChannelInboundEvent, authorization: ChannelAuthorization, turn: Turn): Promise<ChannelAdmission> {
    const control = approvalFromEvent(event);
    if (control === undefined || approvals === undefined) return denial(control === undefined ? "rejected" : "unavailable");
    let stored: Awaited<ReturnType<typeof approvals.load>>;
    try {
      stored = await approvals.load({ ownership: turn.ownership, connectionId: event.connectionId, token: control.token });
    } catch {
      counters.storageFailures += 1;
      return denial("unavailable");
    }
    if (stored === null) return denial("rejected");
    const record = stored.record;
    if (
      record.state !== "pending" ||
      record.outcome !== control.outcome ||
      record.connectionId !== event.connectionId ||
      record.externalConversationId !== event.externalConversationId ||
      record.externalActorId !== event.externalActorId ||
      record.threadId !== event.threadId ||
      record.principalKind !== authorization.identity.principal.kind ||
      record.principalId !== authorization.identity.principal.id ||
      record.grantRevision !== authorization.grantRevision
    ) {
      return denial("rejected");
    }
    // The binding matched the clicking actor; an expired token re-issues fresh controls below.
    const expired = Date.parse(record.expiresAt) <= Date.now();
    const route = ensureRoute(event, record.agentAlias ?? "default");
    if (route === undefined) return denial("capacity");
    if ((await hydrateRoute(route, turn)) === "unavailable") return denial("unavailable");
    const suspended = route.suspendedRun;
    if (
      route.resuming ||
      (!route.suspended && suspended === undefined) ||
      (suspended !== undefined && (suspended.runId !== record.runId || suspended.sessionId !== record.sessionId)) ||
      !sameOwnership(turn.ownership, ownershipFromIdentity(authorization.identity))
    ) {
      return denial("rejected");
    }
    if (expired) {
      // Same pending decision only: a route that has moved on to another approval keeps its controls.
      if (suspended === undefined || (suspended.approvalId !== undefined && suspended.approvalId !== record.approvalId)) {
        return denial("rejected");
      }
      try {
        // Retire the expired token (CAS) so one stale click re-issues one set of controls.
        const retired = await approvals.consume({
          ownership: turn.ownership,
          connectionId: event.connectionId,
          token: control.token,
          expectedVersion: stored.version,
          acceptExpired: true,
        });
        if (retired !== "consumed") return denial("rejected");
        const controls = await reissueApprovalControls(turn, route, record.approvalId);
        if (controls === undefined) return denial("unavailable");
        await settleOperation(turn, "succeeded", { errorCode: "approval_reissued" });
        track(notify(turn, APPROVAL_REISSUED_NOTICE, controls));
        counters.admitted += 1;
        return { status: "accepted", operationId: turn.operationId };
      } catch {
        counters.storageFailures += 1;
        return denial("unavailable");
      }
    }
    try {
      const consumed = await approvals.consume({
        ownership: turn.ownership,
        connectionId: event.connectionId,
        token: control.token,
        expectedVersion: stored.version,
      });
      if (consumed !== "consumed") return denial("rejected");
      await settleOperation(turn, "succeeded");
      startResume(route, turn, [{ approvalId: record.approvalId, outcome: record.outcome }], "approval", record);
      counters.admitted += 1;
      return { status: "accepted" };
    } catch {
      counters.storageFailures += 1;
      return denial("unavailable");
    }
  }

  /** A command's reply: one notice, and the command counts as admitted. */
  function answered(turn: Turn, text: string): ChannelAdmission {
    commandNotice(turn, text);
    counters.admitted += 1;
    return { status: "accepted" };
  }

  /**
   * The journal-retry wrapper the commands share: save a binding over the route's version, and on a
   * conflict reload once and save over the current version. `null` when the journal is unavailable.
   */
  async function saveBindingRetrying(route: RouteState, ownership: OwnershipScope, record: ChannelBindingRecord) {
    if (journal === undefined) return null;
    const bindingKey = bindingKeyFor(route, ownership);
    const saved = await journal.saveBinding(bindingKey, record, route.bindingVersion ?? 0, route.lease?.fencingToken).catch(() => null);
    if (saved !== null) return saved;
    const current = await journal.loadBinding(bindingKey).catch(() => null);
    if (current === null) return null;
    return await journal.saveBinding(bindingKey, record, current.version, route.lease?.fencingToken).catch(() => null);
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
      if (saved === null) {
        counters.storageFailures += 1;
        commandNotice(turn, "Could not start a new conversation. Try again.");
        return denial("unavailable");
      }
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
        startResume(route, turn, [{ approvalId, outcome: "reject_once" }], "command");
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
    const route = ensureRoute(event, turn.alias);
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
   * The one already-bound route this notice may address: exact destination, same ownership (when
   * the route recorded it), and never a guess. Plan 263 Task 8: with a journal, the owner's stored
   * bindings are read too, so a notice works after a restart before the user writes again. More
   * than one bound actor or alias for the pair is `ambiguous`: notify is unicast and has no fan-out.
   */
  async function notifyRoute(
    input: ChannelNotifyInput,
    ownership: OwnershipScope,
  ): Promise<RouteState | "ambiguous" | "capacity" | "unavailable" | undefined> {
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
            if (actor === undefined) continue;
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
    const event: ChannelInboundEvent = {
      connectionId: input.connectionId,
      externalConversationId: input.externalConversationId,
      externalActorId: only.externalActorId,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      eventId: `notify-${input.notifyId}`,
      text: "",
    };
    return ensureRoute(event, only.alias) ?? "capacity";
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
    if (ctx.stopped) return denial("stopped");
    if (!validNotifyInput(input)) return denial("malformed");
    if (!identityActive(input.identity)) return denial("revoked");
    let ownership: OwnershipScope;
    try {
      ownership = ownershipFromIdentity(input.identity);
    } catch {
      return denial("malformed");
    }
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
    if (authorization.notifications !== true) return denial("rejected");
    if (!samePrincipal(authorization.identity, input.identity)) return denial("rejected");
    if (!sameOwnership(ownershipFromIdentity(authorization.identity), ownership)) return denial("rejected");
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

  async function admit(event: ChannelInboundEvent, admitOptions: ChannelAdmitOptions = {}): Promise<ChannelAdmission> {
    if (ctx.stopped) return denial("stopped");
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

    // One agent per connection: every route binds the default alias.
    const alias = "default";
    const ownership = ownershipFromIdentity(authorization.identity);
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

      const route = ensureRoute(event, alias);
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
        if (ctx.stopped) {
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
      await dropOperation(turn).catch(() => undefined);
      counters.failed += 1;
      return denial(error instanceof TypeError ? "malformed" : "unavailable");
    }
  }

  return { admit, notifyBinding };
}

import { randomUUID } from "node:crypto";
import {
  type Agent,
  type ContentBlock,
  type Decision,
  isSessionNotFound,
  type Message,
  type OwnershipScope,
  type PendingDecision,
  type RunResult,
  SESSION_CONFLICT_CODE,
  type Session,
} from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { UNDECIDABLE_NOTICE } from "./approval-card.js";
import type { ChannelApprovalRecord } from "./approvals.js";
import { assertIdentityMatchesOwnership } from "./identity.js";
import { collectReplyFiles, NO_REPLY_FILES, omittedFilesNotice, type ReplyFiles } from "./outbound-files.js";
import { createRuntimeApprovals, type IssuedApproval } from "./runtime-approvals.js";
import type { RuntimeCore } from "./runtime-core.js";
import { createTurnPreview, type TurnPreview } from "./runtime-preview.js";
import {
  APPROVAL_SENT_NOTICE,
  APPROVAL_UNSENT_NOTICE,
  FAILURE_NOTICE,
  MAX_ERROR_BYTES,
  type RouteState,
  type RuntimeContext,
  type Turn,
  UNSUPPORTED_MEDIA_NOTICE,
} from "./runtime-types.js";
import type {
  ChannelAction,
  ChannelAuthorization,
  ChannelOperationState,
  ChannelReply,
  ChannelReplyControl,
  ChannelSendResult,
} from "./types.js";

/** How a reply is shown, and where when not in its turn's conversation. */
interface ReplyPresentation {
  readonly controls?: readonly ChannelReplyControl[];
  readonly card?: boolean;
  readonly outbound?: ReplyFiles;
  readonly to?: IssuedApproval["to"];
}

export interface ResumeRequest {
  readonly decisions: readonly Decision[];
  /** `command` drops the suspended run instead of resuming it. */
  readonly action: ChannelAction;
  readonly approval?: ChannelApprovalRecord;
  /** The turn's sender was authorized for this answer already. */
  readonly authorized?: boolean;
  /** Sent before the run goes on, or instead of the denial notice when it is dropped. */
  readonly notice?: string;
}

/** Whether the grant names the person and revision the card was made for. */
export function sameGrant(record: ChannelApprovalRecord, authorization: ChannelAuthorization): boolean {
  const { principal } = authorization.identity;
  return (
    record.grantRevision === authorization.grantRevision && record.principalKind === principal.kind && record.principalId === principal.id
  );
}

export function createRuntimeTurn(ctx: RuntimeContext, core: RuntimeCore) {
  const { counters, journal, limits, options, replies, threads } = ctx;
  const {
    acquireSlot,
    authorizeEvent,
    boundText,
    claimTurn,
    dropOperation,
    identityActive,
    nowIso,
    persistBinding,
    redact,
    releaseLease,
    replyKeyFor,
    resolveBinding,
    settleOperation,
    track,
  } = core;
  const { issue } = createRuntimeApprovals(ctx, core);

  /** A settled run's answer: its text, and its files when `sendFiles` is on. */
  async function sendAnswer(turn: Turn, text: string, content: readonly ContentBlock[]): Promise<void> {
    const outbound = options.sendFiles === true ? collectReplyFiles(content, limits, redact) : NO_REPLY_FILES;
    if (text.trim().length === 0 && outbound.files.length === 0 && outbound.omitted === 0) {
      await notify(turn, "The request completed without a text answer.");
    } else await sendReply(turn, redact(text), "final", { outbound });
  }

  /** Stages one reply, sends it, and records the outcome. `true` only when the platform confirmed it. */
  async function sendReply(turn: Turn, text: string, kind: "final" | "notice", presentation: ReplyPresentation = {}): Promise<boolean> {
    if (!identityActive(turn.authorization.identity)) {
      counters.failed += 1;
      return false;
    }
    const { controls, outbound = NO_REPLY_FILES } = presentation;
    const card = presentation.card === true ? { card: true } : {};
    const { externalConversationId, threadId } = presentation.to ?? turn.event;
    const omitted = omittedFilesNotice(outbound.omitted);
    const body = boundText(text.trim().length === 0 ? "" : text, limits.maxResponseBytes - (omitted.length === 0 ? 0 : omitted.length + 2));
    const bounded = body.length === 0 || omitted.length === 0 ? `${body}${omitted}` : `${body}\n\n${omitted}`;
    const files = outbound.files.length === 0 ? {} : { files: outbound.files };
    const fileCount = outbound.files.length === 0 ? {} : { fileCount: outbound.files.length };
    const reply: ChannelReply = {
      connectionId: turn.event.connectionId,
      externalConversationId,
      text: bounded,
      kind,
      ...(controls === undefined ? {} : { controls }),
      ...card,
      ...files,
      ...(threadId === undefined ? {} : { threadId }),
      ...(presentation.to === undefined ? { inReplyTo: turn.event.eventId } : {}),
    };
    const store = replies;
    let stagedVersion: number | undefined;
    if (store !== undefined) {
      const keyInput = replyKeyFor(turn);
      try {
        const existing = await store.load(keyInput);
        // A settled or ambiguous reply is never resent automatically; only an authorized reconcile does.
        if (existing !== null && existing.record.state !== "pending") return existing.record.state === "delivered";
        if (existing === null) {
          const staged = await store.mark(
            keyInput,
            {
              operationId: turn.operationId,
              connectionId: turn.event.connectionId,
              externalConversationId,
              ...(threadId === undefined ? {} : { threadId }),
              kind,
              text: bounded,
              ...(controls === undefined ? {} : { controls }),
              ...card,
              ...fileCount,
              state: "pending",
              attempts: 0,
              createdAt: nowIso(),
              updatedAt: nowIso(),
            },
            0,
          );
          if (staged === null) {
            counters.storageFailures += 1;
            return false; // invariant: a reply is persisted before it is sent
          }
          stagedVersion = staged.version;
        } else {
          stagedVersion = existing.version;
        }
      } catch {
        counters.storageFailures += 1;
        return false;
      }
    }

    let result: ChannelSendResult | undefined;
    let ambiguous = false;
    try {
      result = await options.deliver(reply);
    } catch {
      ambiguous = true;
    }
    counters.renderFallbacks += result?.renderFallbacks ?? 0;
    if (result?.delivered) counters.deliveries += 1;
    else if (!ambiguous) counters.deliveryFailures += 1;

    const delivered = result?.delivered === true;
    if (store === undefined || stagedVersion === undefined) return delivered;
    const state = ambiguous ? "delivery_unknown" : result?.delivered ? "delivered" : "delivery_failed";
    try {
      const current = await store.load(replyKeyFor(turn));
      const saved = await store.mark(
        replyKeyFor(turn),
        {
          ...(current?.record ?? {
            operationId: turn.operationId,
            connectionId: turn.event.connectionId,
            externalConversationId,
            ...(threadId === undefined ? {} : { threadId }),
            kind,
            text: bounded,
            ...(controls === undefined ? {} : { controls }),
            ...card,
            ...fileCount,
            state: "pending" as const,
            attempts: 0,
            createdAt: nowIso(),
            updatedAt: nowIso(),
          }),
          state,
          attempts: (current?.record.attempts ?? 0) + 1,
          updatedAt: nowIso(),
          ...(result?.messageId === undefined ? {} : { messageId: result.messageId }),
          ...(result?.reason === undefined ? {} : { reason: boundText(result.reason, MAX_ERROR_BYTES) }),
        },
        current?.version ?? stagedVersion,
        turn.lease?.fencingToken,
      );
      if (saved === null) counters.storageFailures += 1;
      else if (turn.opRecord !== undefined) await settleOperation(turn, turn.opRecord.state, { replyStaged: true });
    } catch {
      counters.storageFailures += 1;
    }
    return delivered;
  }

  async function notify(turn: Turn, text: string): Promise<void> {
    await sendReply(turn, text, "notice");
  }

  /** Fixed chat text with a reference; the redacted error reaches only the host logger, under the same id. */
  function failureNotice(turn: Turn, message: string | undefined): string {
    const correlationId = randomUUID();
    const redacted = message === undefined ? "" : redact(message).trim();
    try {
      ctx.agent.config?.host?.log?.error("channel turn failed", {
        correlationId,
        connectionId: turn.event.connectionId,
        operationId: turn.operationId,
        ...(redacted.length === 0 ? {} : { message: boundText(redacted, MAX_ERROR_BYTES) }),
      });
    } catch {
      // A failing logger must not stop the notice.
    }
    return `${FAILURE_NOTICE} Reference: ${correlationId}`;
  }

  function operationStateFor(status: RunResult["status"]): ChannelOperationState {
    if (status === "completed" || status === "stopped") return "succeeded";
    if (status === "aborted") return "cancelled";
    if (status === "suspended") return "suspended";
    return "failed";
  }

  function sameOwnership(left: OwnershipScope, right: OwnershipScope): boolean {
    return left.tenantId === right.tenantId && left.accountId === right.accountId && left.userId === right.userId;
  }

  /** A second reply of one turn: the reply journal keeps one record per operation, so it gets its own. */
  function sideTurn(turn: Turn, name: string): Turn {
    return { ...turn, operationId: `${turn.operationId}-${name}`, opRecord: undefined, opVersion: undefined };
  }

  /** Sends the approval card. When it goes to approvers in another conversation, the requester is told, once. */
  async function sendApproval(turn: Turn, issued: IssuedApproval | undefined, again = false): Promise<void> {
    if (issued === undefined) return await notify(turn, UNDECIDABLE_NOTICE);
    const { text, to, ...presentation } = issued;
    const delivered = await sendReply(turn, text, "notice", { ...presentation, ...(to === undefined ? {} : { to }) });
    if (to !== undefined && !again) await notify(sideTurn(turn, "asked"), delivered ? APPROVAL_SENT_NOTICE : APPROVAL_UNSENT_NOTICE);
  }

  async function settleSuspendedOperation(
    route: RouteState,
    ownership: OwnershipScope,
    state: ChannelOperationState,
    errorCode?: string,
  ): Promise<void> {
    if (journal === undefined || route.suspendedRun === undefined) return;
    const keyInput = { ownership, connectionId: route.connectionId, operationId: route.suspendedRun.operationId };
    try {
      const current = await journal.loadOperation(keyInput);
      if (current === null) return;
      const saved = await journal.saveOperation(
        keyInput,
        {
          ...current.record,
          state,
          updatedAt: nowIso(),
          ...(errorCode === undefined ? {} : { errorCode }),
        },
        current.version,
        route.lease?.fencingToken,
      );
      if (saved === null) counters.storageFailures += 1;
    } catch {
      counters.storageFailures += 1;
    }
  }

  /** The turn as its sender is authorized now; `undefined` when the grant, person or scope changed since the card. */
  async function reauthorized(turn: Turn, action: ChannelAction, approval: ChannelApprovalRecord | undefined): Promise<Turn | undefined> {
    const authorization = await authorizeEvent(turn.event, action);
    if ("status" in authorization) return undefined;
    const ownership = await threads.ownershipFor(turn.event, authorization.identity);
    if (typeof ownership === "string" || !sameOwnership(ownership, turn.ownership)) return undefined;
    if (approval !== undefined && !sameGrant(approval, authorization)) return undefined;
    return { ...turn, authorization, ownership };
  }

  async function resumeSuspended(route: RouteState, turn: Turn, resume: ResumeRequest): Promise<void> {
    try {
      const resumedTurn = resume.authorized === true ? turn : await reauthorized(turn, resume.action, resume.approval);
      if (resumedTurn === undefined) return;
      const { ownership } = resumedTurn;
      if (resume.action === "command") {
        await settleSuspendedOperation(route, ownership, "failed", "denied");
        route.suspended = false;
        route.suspendedRun = undefined;
        await persistBinding(route, ownership);
        await notify(resumedTurn, resume.notice ?? "Approval denied. The request will not continue.");
        return;
      }
      const sessionId = resume.approval?.sessionId ?? route.sessionId ?? route.suspendedRun?.sessionId;
      if (!sessionId) return;
      if (resume.notice !== undefined) await notify(sideTurn(resumedTurn, "decided"), resume.notice);
      let finalText = "";
      let finalContent: readonly ContentBlock[] = [];
      // Assigned inside the session callback: the cast keeps TypeScript from narrowing it to the initial value.
      let status = "succeeded" as "succeeded" | "failed" | "cancelled" | "suspended" | "denied";
      let errorMsg: string | undefined;
      let newPending: readonly PendingDecision[] | undefined;
      const preview = createPreview(route, () => turn.controller?.signal.aborted !== true);

      // Plan 263 Task 8: a resume is a run, so it holds one `maxActiveSessions` slot like a new turn; the slot
      // is released when the resumed run settles, before delivery (as in `runTurn`).
      const releaseSlot = await acquireSlot();
      try {
        await withTurnSession({ sessionId }, false, async (session) => {
          try {
            const stream = session.resume(resume.decisions, {
              signal: turn.controller?.signal,
              // Always the requester, also when someone else approved: the run and its credentials stay theirs.
              principal: resumedTurn.authorization.identity.principal,
              ownership,
            });
            for await (const event of stream) {
              preview.push(event);
              if (event.type === "message.completed" && event.message.role === "assistant") {
                finalContent = event.message.content;
                finalText = finalContent
                  .filter((c) => c.type === "text")
                  .map((c) => (c as { text: string }).text)
                  .join("");
              } else if (event.type === "run.completed") {
                status = "succeeded";
              } else if (event.type === "run.failed") {
                status = "failed";
              } else if (event.type === "run.suspended") {
                status = "suspended";
                newPending = event.interruption?.pendingDecisions;
              } else if (event.type === "decision.resolved") {
                if (event.decisions.some((d) => d.outcome === "deny")) {
                  status = "denied";
                }
              }
            }
          } catch (err) {
            status = "failed";
            errorMsg = err instanceof Error ? err.message : undefined;
          } finally {
            preview.close();
          }
          recordLeaf(route, session);
        });
      } finally {
        releaseSlot();
      }
      if (turn.controller?.signal.aborted) {
        status = "cancelled";
      }

      if (status === "suspended") {
        route.suspended = true;
        if (route.suspendedRun !== undefined) {
          route.suspendedRun = {
            ...route.suspendedRun,
            approvalId: newPending?.[0]?.approvalId ?? route.suspendedRun.approvalId,
          };
        }
        await persistBinding(route, ownership);
        await sendApproval(resumedTurn, await issue(resumedTurn, route));
        return;
      }

      const opState = status === "succeeded" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed";
      await settleSuspendedOperation(route, ownership, opState, status === "denied" ? "denied" : errorMsg);
      route.suspended = false;
      route.suspendedRun = undefined;
      await persistBinding(route, ownership);

      if (status === "succeeded") {
        counters.completed += 1;
        await sendAnswer(resumedTurn, finalText, finalContent);
      } else if (status === "denied") {
        if (finalText.trim().length > 0) await sendReply(resumedTurn, redact(finalText), "final");
        else await notify(resumedTurn, "Approval denied. The request will not continue.");
      } else if (status === "cancelled") {
        counters.cancelled += 1;
        await notify(resumedTurn, "Request cancelled.");
      } else {
        counters.failed += 1;
        await notify(resumedTurn, failureNotice(resumedTurn, errorMsg));
      }
    } catch {
      counters.failed += 1;
      await sendApproval(turn, await issue(turn, route));
    } finally {
      turn.controller = undefined;
      route.resuming = false;
      if (route.active === turn) route.active = undefined;
      if (route.queue.length > 0) scheduleRoute(route);
    }
  }

  function createPreview(route: RouteState, isLive: () => boolean): TurnPreview {
    return createTurnPreview({ onDelta: options.onAssistantDelta, intervalMs: limits.previewIntervalMs, redact, route, isLive });
  }

  /**
   * Turn input for one admitted event. Voice/document text was already produced by the adapter; an
   * image becomes model input only when the resolved agent's model declares `image` input *and* the
   * host wired `fetchAttachment` — otherwise the turn is refused with a bounded notice instead of
   * silently running without the attachment or dumping bytes into the journal.
   */
  async function mediaTurnInput(agent: Agent, turn: Turn): Promise<string | Message | "unsupported"> {
    const attachments = turn.event.attachments ?? [];
    const text = threads.speakerText(turn.event, turn.authorization.identity);
    if (attachments.length === 0) return text;
    const images = attachments.filter((ref) => ref.kind === "image");
    if (images.length === 0) return turn.event.text.trim().length === 0 ? "unsupported" : text;
    const declaresImage = agent.config?.model?.capabilities?.input?.includes("image") === true;
    const fetchAttachment = options.fetchAttachment;
    if (!declaresImage || fetchAttachment === undefined) return "unsupported";
    const content: ContentBlock[] = text.length === 0 ? [] : [{ type: "text", text }];
    for (const ref of images) {
      const fetched = await fetchAttachment(ref).catch(ignore("a failed attachment fetch answers unsupported"));
      if (fetched === undefined || fetched === null || !(fetched.bytes instanceof Uint8Array) || fetched.bytes.byteLength === 0) {
        return "unsupported";
      }
      content.push({
        type: "image",
        ...(typeof fetched.mimeType === "string" && fetched.mimeType.length > 0 ? { mimeType: fetched.mimeType } : {}),
        data: Buffer.from(fetched.bytes).toString("base64"),
      });
    }
    return { role: "user", content };
  }

  /**
   * Plan 263 Task 8: the one owner of a per-turn session handle. It opens the bound session (a fresh one when
   * `create` is set and the stored id is gone, which also rebinds `binding.sessionId`), runs `fn`, and closes the
   * handle in `finally`, so open handles are bounded by active turns. With plan 247 Task 2, the close ends the
   * session's state only when this was its last open handle. A failing close never replaces `fn`'s outcome.
   */
  async function withTurnSession<T>(
    binding: { sessionId: string; readonly leafId?: string },
    create: boolean,
    fn: (session: Session) => Promise<T>,
  ): Promise<T> {
    let session: Session;
    try {
      session = await ctx.agent.session({
        id: binding.sessionId,
        ...(binding.leafId === undefined ? {} : { leafId: binding.leafId }),
        ...(create ? { create: true } : {}),
      });
    } catch (err) {
      if (!create || !isSessionNotFound(err)) throw err;
      session = await ctx.agent.session();
      binding.sessionId = session.id;
    }
    try {
      return await fn(session);
    } finally {
      await session.close().catch(ignore("closing the turn session must not mask the turn result"));
    }
  }

  /** Plan 248 Task 2: the binding follows the session's leaf after every run, suspended and resumed ones included. */
  function recordLeaf(route: RouteState, session: Session): void {
    if (session.leafId !== undefined) route.leafId = session.leafId;
  }

  /**
   * Same execution as `session.run`, subscribed first so partial answer text can be previewed.
   * The subscription is bounded (default queue policy), so a slow preview callback can only drop
   * previews — the returned result always comes from the run itself. Plan 248 Task 3: settling the run
   * closes the subscription (as the kernel's `ownedStream` does), so a run that rejects before its first
   * event ends the loop and its rejection reaches `runTurn` instead of hanging the turn.
   */
  async function runWithPreview(
    _agent: Agent,
    session: Session,
    input: string | Message | readonly Message[],
    turn: Turn,
    route: RouteState,
    controller: AbortController,
  ): Promise<RunResult> {
    const iterator = session.subscribe()[Symbol.asyncIterator]();
    const runPromise = session.run(input, {
      interactive: false,
      principal: turn.authorization.identity.principal,
      ownership: turn.ownership,
      signal: controller.signal,
      idempotencyKey: turn.operationId,
    });
    // Attached before any await: the rejection is handled here and re-thrown by `await runPromise` below.
    const close = (): void => void iterator.return?.();
    runPromise.then(close, close);
    const preview = createPreview(route, () => !controller.signal.aborted && !turn.cancelled);
    try {
      // `return()` closes without dropping queued events, so the loop still sees every event the run emitted.
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) preview.push(next.value);
    } finally {
      close();
      preview.close();
    }
    return await runPromise;
  }

  async function runTurn(route: RouteState, turn: Turn): Promise<void> {
    if (turn.cancelled) {
      counters.cancelled += 1;
      await settleOperation(turn, "cancelled", { errorCode: "cancelled_before_start" });
      await notify(turn, "Request cancelled before it started.");
      return;
    }
    if (!identityActive(turn.authorization.identity)) {
      counters.denied += 1;
      await settleOperation(turn, "failed", { errorCode: "identity_revoked" });
      return;
    }
    // Plan 263 Task 3: the slot bounds runs, not deliveries. It is released when the run settles, so a
    // slow or rate-limited send holds only its own route (`pumpRoute` awaits this whole turn).
    const releaseSlot = await acquireSlot();
    let held = true;
    const release = (): void => {
      if (!held) return;
      held = false;
      releaseSlot();
    };
    let session: Session | undefined;
    try {
      if (turn.cancelled) {
        // cancelled while waiting for a concurrency slot (host shutdown)
        await settleOperation(turn, "cancelled", { errorCode: "cancelled_while_queued" });
        return;
      }
      if (!identityActive(turn.authorization.identity)) {
        counters.denied += 1;
        await settleOperation(turn, "failed", { errorCode: "identity_revoked" });
        return;
      }
      const agent: Agent = ctx.agent;
      assertIdentityMatchesOwnership(turn.authorization.identity, agent.config?.ownership);
      const input = await mediaTurnInput(agent, turn);
      if (input === "unsupported") {
        release();
        counters.unsupported += 1;
        await settleOperation(turn, "failed", { errorCode: "unsupported_media" });
        await notify(turn, UNSUPPORTED_MEDIA_NOTICE);
        return;
      }
      const hostLeaf = route.sessionId === undefined && options.resolveBinding !== undefined;
      const binding = await resolveBinding(turn, route);
      const claim = await claimTurn(turn, route);
      if (claim !== "ok") {
        // Another worker owns this binding, or the journal is unavailable: never run unclaimed work.
        if (claim === "deferred") {
          counters.duplicates += 1;
          // Our record is unclaimed (a same-event race would have been a duplicate at admission),
          // so dropping it keeps the event retryable instead of dead-lettering it silently.
          await dropOperation(turn);
        }
        return;
      }
      const result = await withTurnSession(binding as { sessionId: string; readonly leafId?: string }, true, async (opened) => {
        session = opened;
        // A host-supplied leaf is a branch point: its first append branches instead of tip-checking.
        if (hostLeaf && binding.leafId !== undefined && opened.leafId === binding.leafId) await opened.checkout(binding.leafId);
        const openedLeaf = opened.leafId;
        const controller = new AbortController();
        turn.controller = controller;
        const runOnce = (): Promise<RunResult> =>
          options.onAssistantDelta === undefined
            ? opened.run(input, {
                interactive: false,
                principal: turn.authorization.identity.principal,
                ownership: turn.ownership,
                signal: controller.signal,
                idempotencyKey: turn.operationId,
              })
            : runWithPreview(agent, opened, input, turn, route, controller);
        try {
          let settled = await runOnce();
          // A stale binding leaf (another writer, or a 0.14.x record) conflicts at the run's first append, before
          // any model call. The session then adopts the store's tip at its next run (plan 230 Task 2): retry once.
          // An idempotency duplicate carries another code and is never retried.
          if (settled.status === "failed" && settled.error?.code === SESSION_CONFLICT_CODE && opened.leafId === openedLeaf) {
            settled = await runOnce();
          }
          return settled;
        } finally {
          turn.controller = undefined;
          release();
        }
      });
      recordLeaf(route, session as Session);
      route.suspended = result.status === "suspended";
      route.suspendedRun =
        result.status === "suspended"
          ? {
              operationId: turn.operationId,
              runId: result.runId,
              sessionId: result.sessionId,
              approvalId: result.pending?.[0]?.approvalId,
            }
          : undefined;
      await settleOperation(turn, operationStateFor(result.status), {
        runId: result.runId,
        sessionId: result.sessionId,
        ...(result.error?.code === undefined ? {} : { errorCode: String(result.error.code) }),
      });
      await persistBinding(route, turn.ownership);
      if (result.status === "completed" || result.status === "stopped") {
        counters.completed += 1;
        await sendAnswer(turn, result.text, result.content);
        return;
      }
      if (result.status === "aborted") {
        counters.cancelled += 1;
        await notify(turn, "Request cancelled.");
        return;
      }
      if (result.status === "suspended") {
        counters.suspended += 1;
        await sendApproval(turn, await issue(turn, route));
        return;
      }
      counters.failed += 1;
      await notify(turn, failureNotice(turn, result.error?.message));
    } catch (error) {
      release();
      counters.failed += 1;
      if (session !== undefined) {
        recordLeaf(route, session);
        await persistBinding(route, turn.ownership);
      }
      await settleOperation(turn, "failed", {
        errorCode: "runtime_error",
      });
      await notify(turn, failureNotice(turn, error instanceof Error ? error.message : undefined));
    } finally {
      release();
    }
  }

  /** A queued turn waits while a decision is pending: running it would replace the suspended run and lose the approval. */
  function held(route: RouteState): boolean {
    return route.suspended || route.resuming;
  }

  async function pumpRoute(route: RouteState): Promise<void> {
    while (!held(route)) {
      const turn = route.queue.shift();
      if (turn === undefined) return;
      route.active = turn;
      await runTurn(route, turn);
      route.active = undefined;
    }
  }

  function scheduleRoute(route: RouteState): void {
    if (route.pumping || held(route)) return;
    route.pumping = true;
    const task = pumpRoute(route).then(async () => {
      route.pumping = false;
      if (route.queue.length > 0 && !held(route)) {
        scheduleRoute(route);
        return;
      }
      // Route is idle (or waits for a decision): an idle route no longer forces a lease to be held.
      if (route.ownershipHint !== undefined) await releaseLease(route, route.ownershipHint);
    });
    track(task);
  }

  function enqueue(route: RouteState, turn: Turn, ownershipKey: OwnershipScope): void {
    route.ownershipHint = ownershipKey;
    route.queue.push(turn);
    scheduleRoute(route);
  }

  function commandNotice(turn: Turn, text: string): void {
    track(notify(turn, text));
  }

  function startResume(route: RouteState, turn: Turn, resume: ResumeRequest): void {
    route.resuming = true;
    route.active = turn;
    turn.controller = new AbortController();
    track(resumeSuspended(route, turn, resume));
  }

  return { commandNotice, enqueue, issueApproval: issue, notify, sameOwnership, sendApproval, sideTurn, startResume };
}

export type RuntimeTurn = ReturnType<typeof createRuntimeTurn>;

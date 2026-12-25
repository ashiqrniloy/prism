/** Plan 255 Task 12: a session's event dispatch, run ledger and steer queue, moved out of `session.ts`. */

import type { AgentEvent, AgentEventRecord, JsonValue, Message, SteerOptions } from "../../contracts.js";
import type { AgentInput } from "../../input.js";
import { redactAgentEvent, redactRunLedgerRecord, type SecretRedactor } from "../../redaction.js";
import { ceilingsOf } from "../../run-limits.js";
import { tryAgentRuntime } from "../create-agent.js";
import { inputToMessages, messageTextBytes, randomId, SteerSoftInterrupt, throwIfAborted } from "../helpers.js";
import type { RuntimeAgentSession } from "../session.js";
import { liveRun } from "./run-scope.js";

export function steer(session: RuntimeAgentSession, input: AgentInput, options: SteerOptions = {}): void {
  session.assertOpen();
  const run = liveRun(session);
  if (!run) throw new Error("Agent session has no active run to steer");
  const messages = inputToMessages(input).map((message) => session.redact(message));
  if (messages.length === 0) throw new Error("steer requires non-empty input");
  let addBytes = 0;
  for (const message of messages) addBytes += messageTextBytes(message);
  const ceilings = ceilingsOf(session.agent);
  if (run.steers.length + messages.length > ceilings.pendingSteers) {
    throw new Error(`steer queue exceeds ceilings.pendingSteers (${ceilings.pendingSteers})`);
  }
  if (run.steerBytes + addBytes > ceilings.pendingSteerBytes) {
    throw new Error(`steer queue exceeds ceilings.pendingSteerBytes (${ceilings.pendingSteerBytes})`);
  }
  run.steers.push(...messages);
  run.steerBytes += addBytes;
  for (const listener of [...session.steerListeners]) listener();
  if (options.softInterrupt) {
    if (run.providerTurnAbort) run.providerTurnAbort.abort(new SteerSoftInterrupt());
    else run.softInterrupt = true;
  }
}

export function emit(session: RuntimeAgentSession, event: AgentEvent): void {
  dispatchEvent(session, event, session.runScope?.redactor);
}

/**
 * An event raised outside a run (a background task ending after the run did). the run's redactor is gone
 * then, so the agent's own redactor and the resolved secrets apply instead.
 */
export function emitBetweenRuns(session: RuntimeAgentSession, event: AgentEvent): void {
  dispatchEvent(session, event, session.runScope?.redactor ?? session.runRedactor());
}

export function redactBetweenRuns<T>(session: RuntimeAgentSession, value: T): T {
  const redactor = session.runScope?.redactor ?? session.runRedactor();
  return redactor ? redactor.redact(value) : value;
}

/** Plan 247 Task 2: `session.opened` for the first handle of an id only; a second handle hydrates silently. */
export function emitOpened(session: RuntimeAgentSession, restored: boolean): void {
  const registry = tryAgentRuntime(session.agent)?.openSessions;
  // A handle the registry does not count (none today) emits as before and leaves the flag alone.
  if (registry && registry.countOf(session.id) > 0 && !registry.claimOpened(session.id)) return;
  session.observeOnly({ type: "session.opened", sessionId: session.id, runId: "", restored });
}

export function observeOnly(session: RuntimeAgentSession, event: AgentEvent): void {
  const redacted = redactAgentEvent(event, session.runScope?.redactor ?? session.runRedactor());
  observe(session, redacted);
  tryAgentRuntime(session.agent)?.emitAgentEvent?.(redacted);
}

function runIdOf(event: AgentEvent): string | undefined {
  const runId = "runId" in event ? event.runId : undefined;
  return typeof runId === "string" && runId.length > 0 ? runId : undefined;
}

export function dispatchEvent(session: RuntimeAgentSession, event: AgentEvent, redactor: SecretRedactor | undefined): void {
  const runId = runIdOf(event);
  const run = session.runScope;
  const sequenced =
    runId !== undefined && run?.id === runId ? ({ ...event, seq: run.nextEventSeq++ } as AgentEvent) : event;
  const redacted = redactAgentEvent(sequenced, redactor);
  for (const subscriber of session.subscribers) subscriber.push(redacted);
  observe(session, redacted);
  // Background work is agent-visible: a host watching `agent.subscribe()` sees it without a session stream.
  if (redacted.type.startsWith("background.")) tryAgentRuntime(session.agent)?.emitAgentEvent?.(redacted);

  recordToLedger(session, sequenced, redacted);
}

/**
 * Observe hooks: every agent event is an observe hook (roadmap §2.4). The bus drops a failure of a
 * `hook.error` observer itself, so a failing error sink never re-enters here.
 */
export function observe(session: RuntimeAgentSession, redacted: AgentEvent): void {
  session.hooks().observe(redacted.type, redacted);
}

export function recordToLedger(session: RuntimeAgentSession, event: AgentEvent, redacted: AgentEvent): void {
  const run = session.runScope;
  if (run?.ledger) {
    const sequence = redacted.seq ?? event.seq;
    const record: AgentEventRecord = {
      id: randomId("event"),
      sessionId: event.sessionId ?? session.id,
      runId: event.runId,
      traceId: run.traceId,
      ...(sequence !== undefined ? { sequence } : {}),
      type: event.type,
      timestamp: new Date().toISOString(),
      event: redacted,
      redacted: Boolean(run.redactor),
      ...run.ownership,
    };
    const { ledger, redactor } = run;
    session.ledgerChain = session.ledgerChain.then(async () => {
      if (session.ledgerFailure) return;
      try {
        await ledger.appendEvent(redactRunLedgerRecord(record, redactor));
      } catch (error) {
        session.ledgerFailure = error;
      }
    });
  }
}

/**
 * Run end (finish, suspension, or denial): closes the run-scoped subscribers only. Subscribers that
 * opted into `SubscribeOptions.acrossRuns` stay open for the next run of session session.
 */
export function closeRunSubscribers(session: RuntimeAgentSession): void {
  for (const subscriber of session.subscribers) if (!subscriber.acrossRuns) subscriber.close();
}

export function closeSubscribers(session: RuntimeAgentSession): void {
  for (const subscriber of session.subscribers) subscriber.close();
  session.subscribers.clear();
}

export async function drainLedger(session: RuntimeAgentSession): Promise<void> {
  await session.ledgerChain;
  const failure = session.ledgerFailure;
  session.ledgerChain = Promise.resolve();
  session.ledgerFailure = undefined;
  if (failure) throw failure;
}

/** Register a `steer()` listener (the `RunController.steers()` wake-up); returns its unsubscribe. */
export function onSteer(session: RuntimeAgentSession, listener: () => void): () => void {
  session.steerListeners.add(listener);
  return () => {
    session.steerListeners.delete(listener);
  };
}

export async function applyPendingSteers(session: RuntimeAgentSession, runId: string, signal: AbortSignal): Promise<boolean> {
  if (!liveRun(session)?.steers.length) return false;
  await session.drainSteers(runId, signal);
  return true;
}

/** Drain the steer queue through the `run.input` gate; returns the messages that survived it. */
export async function drainSteers(session: RuntimeAgentSession, runId: string, signal: AbortSignal): Promise<readonly Message[]> {
  const run = liveRun(session);
  const drained = run ? run.steers.splice(0) : [];
  if (run) run.steerBytes = 0;
  const kept: Message[] = [];
  for (const message of drained) {
    throwIfAborted(signal);
    // Mid-run steer passes the same `run.input` gate as run-start input: a handler that drops the
    // message removes it (it never enters history or the session store) and the run continues, while
    // `ctx.reject(reason)` fails the run closed.
    const steered = await session.hooks().transform("run.input", [message], { sessionId: session.id, runId });
    if (steered.length === 0) {
      session.emit({
        type: "package.event",
        sessionId: session.id,
        runId,
        package: "kernel",
        name: "steer.rejected",
        // Kernel-owned payloads are JSON-serializable but carry optional members, which `JsonValue`
        // does not admit structurally; the cast is the one place that boundary is crossed.
        data: {
          message: session.redact(message),
          record: { guardrail: "run.input", stage: "input", action: "block", reason: "run.input dropped the steered message" },
        } as unknown as JsonValue,
      });
      continue;
    }
    for (const survivor of steered) session.history.push(survivor);
    for (const survivor of steered) await session.appendMessage(survivor, runId, signal);
    kept.push(...steered);
  }
  return kept;
}

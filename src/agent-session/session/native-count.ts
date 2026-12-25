/** `models.countTokens: "native"`: a provider's own count of each request, taken just before the request is sent. */

import type { Agent, ModelProvider, ProviderEvent, ProviderRequest } from "../../contracts.js";
import { providerError } from "../../models/events.js";
import type { CallerIdentity } from "../../packages/loader-types.js";
import { raceAbort } from "../../provider-kit/abort-race.js";
import { ignore } from "../../util/ignore.js";
import { throwIfAborted } from "../helpers.js";
import { tryAgentRuntime } from "../runtime-registry.js";
import { inputCapFor } from "./compaction-runner.js";
import type { SessionHost } from "./types.js";

const DEFAULT_COUNT_TIMEOUT_MS = 2_000;
/** The longest delay a timer takes; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** A request that stayed over its cap is stopped again only after it grew by this share of the cap. */
const COMPACT_AGAIN_SHARE = 0.25;
/** The code of the error a stopped send yields: no request reached a provider. */
const REQUEST_NOT_SENT = "request_not_sent";

/** Agents already told that a native count fell back: one note per agent, not one per turn. */
const agentsNoted = new WeakSet<Agent>();

/** Counts the requests of one provider attempt. A `model.call` handler can open several; the last count stands. */
export class NativeCounter {
  /** The provider's count of the last request, or `undefined` when it gave none. */
  tokens: number | undefined;
  /** The last request was over its model's cap and was not sent. */
  stopped = false;
  /** A request went to a provider. */
  sent = false;

  constructor(
    private readonly session: SessionHost,
    private readonly caller: CallerIdentity & { readonly signal: AbortSignal },
    private readonly estimate: (request: ProviderRequest) => number,
    /** Whether a count over the cap may still stop a send, so recovery can compact first; `undefined` leaves the cap unread. */
    private readonly mayStop: () => boolean | undefined,
  ) {}

  /** Counts `request`, then streams `send()`, or one error (`REQUEST_NOT_SENT`, class `context_overflow`) when the count stops the send. */
  async *stream(target: ModelProvider, request: ProviderRequest, send: () => AsyncIterable<ProviderEvent>): AsyncIterable<ProviderEvent> {
    this.tokens = undefined;
    this.stopped = false;
    const mayStop = this.sent ? undefined : this.mayStop();
    const { tokens, cap } = await this.count(target, request, mayStop !== undefined);
    this.tokens = tokens;
    this.session.inputMeter =
      tokens === undefined ? { tokens: this.estimate(request), source: "estimated" } : { tokens, source: "reported" };
    const over = tokens !== undefined && cap !== undefined && tokens > cap;
    if (over && mayStop && !this.settledOver(tokens, cap)) {
      this.stopped = true;
      const message = `counted input of ${tokens.toLocaleString("en-US")} tokens exceeds the input cap of ${cap.toLocaleString("en-US")}: the request was not sent`;
      yield { type: "error", error: { name: "ContextOverflowError", code: REQUEST_NOT_SENT, failureClass: "context_overflow", message } };
      return;
    }
    // Compaction cannot bring this request under its cap. Trying again every turn would only fold the history away.
    if (over && !mayStop) this.session.overCap = { tokens, cap };
    else if (!over && tokens !== undefined && cap !== undefined) this.session.overCap = undefined;
    this.sent = true;
    yield* send();
  }

  /** Whether a request of about this size already went out over this cap. */
  private settledOver(tokens: number, cap: number): boolean {
    const last = this.session.overCap;
    return last?.cap === cap && tokens <= last.tokens + cap * COMPACT_AGAIN_SHARE;
  }

  /** `cap` only when `check` asks for it: reading it can list the provider's models, so it shares the time bound. */
  private async count(target: ModelProvider, request: ProviderRequest, check: boolean): Promise<{ tokens?: number; cap?: number }> {
    const { session, caller } = this;
    if (typeof target.countTokens !== "function") {
      this.noteFallback(target, "it has no token count");
      return {};
    }
    const ms = Math.min(session.agent.config.models?.countTimeoutMs ?? DEFAULT_COUNT_TIMEOUT_MS, MAX_TIMER_MS);
    const timeout = AbortSignal.timeout(ms);
    // A handler may have put its own signal on the request; either one ends the turn, only the timer falls back.
    const stop = request.signal ? AbortSignal.any([caller.signal, request.signal]) : caller.signal;
    const signal = AbortSignal.any([stop, timeout]);
    const bounded = { ...request, signal };
    const packages = tryAgentRuntime(session.agent)?.packages;
    try {
      const [{ inputTokens }, cap] = await Promise.all([
        packages ? packages.countTokensFor(target, bounded, { ...caller, signal }) : raceAbort(target.countTokens(bounded), signal),
        check
          ? raceAbort(inputCapFor(session, request.model), signal).catch(ignore("without a cap the count is only recorded"))
          : undefined,
      ]);
      throwIfAborted(stop);
      if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) throw new TypeError("not a token count");
      return { tokens: inputTokens, cap };
    } catch (error) {
      throwIfAborted(stop);
      // The class only: a provider's error text can quote the request.
      this.noteFallback(target, timeout.aborted ? `no count within ${ms} ms` : `${providerError(error).error.failureClass} failure`);
      return {};
    }
  }

  private noteFallback(target: ModelProvider, reason: string): void {
    const { agent } = this.session;
    if (agentsNoted.has(agent)) return;
    agentsNoted.add(agent);
    tryAgentRuntime(agent)?.packages.kernelNote(
      "info",
      `Native token count not available from ${target.id} (${reason}); using the estimate.`,
    );
  }
}

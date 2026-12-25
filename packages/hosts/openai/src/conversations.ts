import { randomUUID } from "node:crypto";
import {
  type Agent,
  type Decision,
  isSessionNotFound,
  OwnershipScopeError,
  type PendingDecision,
  type RunStateBounds,
  resolveCeilings,
  runStateBounds,
  type Session,
  type SessionEntry,
} from "@arnilo/prism";
import { createSessionRegistry, pendingFromSuspension, principalKeyOf, RegistryError, type SessionRegistry } from "@arnilo/prism-hosts/kit";
import { RequestError, responseNotFound } from "./errors.js";
import type { ResolvedOpenAILimits } from "./limits.js";
import { type Caller, closedError, logFailure, type SessionSource } from "./request-run.js";
import type { ResponseIds, ResponseRef } from "./response-id.js";

/** One response's own entries on the conversation's branch. */
export interface Turn {
  readonly runId: string;
  readonly part: number;
  /** Its messages, and the suspension it ended in, oldest first. */
  readonly entries: readonly SessionEntry[];
  /**
   * `acted`: it ends in a tool's result. The session does not say if a tool ended the run or the run stopped there.
   * `open`: the run still works, or it ended before a final message (it failed, was cut, or was stopped).
   */
  readonly state: "answered" | "suspended" | "acted" | "open";
}

export interface StoredResponse {
  readonly turn: Turn;
  /** What the response waits for now; empty once it was answered or passed over. */
  readonly pending: readonly PendingDecision[];
  readonly running: boolean;
}

/** A stored conversation's session, held for one request. */
export interface StoredSource extends SessionSource {
  /** The client has an id of this conversation, so a new one is kept even when its run fails. */
  keep(): void;
  /** This response's run works from here until `ended`, which may come before the request releases the session. */
  started(runId: string, part: number): void;
  /** Without `ok` the session is closed at the end: a run that failed on a conflict leaves it behind the store. */
  ended(ok: boolean): void;
}

export interface ConversationsOptions {
  readonly agent: Agent;
  readonly limits: ResolvedOpenAILimits;
  readonly ids: ResponseIds;
  readonly keepSessions: boolean;
}

/** The conversations stored responses belong to: one session each, opened under its caller's scope. */
export class Conversations {
  readonly #agent: Agent;
  readonly #ids: ResponseIds;
  readonly #keepSessions: boolean;
  readonly #bounds: RunStateBounds;
  readonly #registry: SessionRegistry<string, Session>;
  /** Being deleted: a request that opened one now would write to a session that is going away. */
  readonly #deleting = new Set<string>();
  /** The response each open conversation is working on. */
  readonly #running = new Map<string, Pick<Turn, "runId" | "part">>();

  constructor(options: ConversationsOptions) {
    this.#agent = options.agent;
    this.#ids = options.ids;
    this.#keepSessions = options.keepSessions;
    this.#bounds = runStateBounds(resolveCeilings(options.agent.config?.ceilings));
    this.#registry = createSessionRegistry({
      maxOpen: options.limits.maxOpenSessions,
      maxPerPrincipal: options.limits.maxSessionsPerPrincipal,
      idleMs: options.limits.idleSessionMs,
      close: (session) => logFailure(options.agent, session.id, () => session.close()),
    });
  }

  /** The session a request runs in: a new conversation, or the one `ref` names. Refused while another request holds it. */
  source(caller: Caller, ref?: ResponseRef): StoredSource {
    const sessionId = ref?.sessionId ?? `session_${randomUUID()}`;
    const key = sessionKey(caller, sessionId);
    let kept = ref !== undefined;
    let settled = false;
    return {
      started: (runId, part) => {
        this.#running.set(key, { runId, part });
      },
      ended: (ok) => {
        settled = ok;
        this.#running.delete(key);
      },
      keep: () => {
        kept = true;
      },
      open: () => (ref ? this.#continue(caller, ref) : this.#acquire(caller, sessionId, true)),
      end: async (session) => {
        this.#running.delete(key);
        if (kept && settled) this.#registry.release(key, session);
        else if (kept) await this.#registry.close(key);
        else await logFailure(this.#agent, sessionId, () => this.#drop(caller, sessionId, !this.#keepSessions));
      },
    };
  }

  /** Checks that a run may go on from `ref`, and with `decisions` that they answer everything it waits for. */
  async requireContinuable(session: Session, caller: Caller, ref: ResponseRef, decisions: readonly Decision[] | undefined): Promise<void> {
    const entries = await session.entries();
    const turns = turnsOf(entries);
    const id = this.#newerThan(turns, caller, ref);
    if (id !== undefined) {
      throw new RequestError(409, "not_latest_response", "Only the latest response of a conversation can be continued", {
        param: "previous_response_id",
        details: { latest_response_id: id },
        noRetry: true,
      });
    }
    if (!decisions) return;
    const pending = this.#pending(
      entries,
      turns,
      turns.findIndex((turn) => isTurn(turn, ref)),
    );
    if (pending.length === 0) throw notWaiting();
    const decided = new Set(decisions.map((decision) => decision.approvalId));
    if (decisions.length !== pending.length || !pending.every((entry) => decided.has(entry.approvalId))) throw invalidDecisions();
  }

  /** The id to go on from once a failed run has taken the place of `ref`; undefined while `ref` can still be continued. */
  async replacing(session: Session, caller: Caller, ref: ResponseRef): Promise<string | undefined> {
    try {
      return this.#newerThan(turnsOf(await session.entries()), caller, ref);
    } catch {
      // The caller gets the run's own error; the next request on `ref` names the id.
      return undefined;
    }
  }

  /** Reads the store, not an open handle: another process may have continued the conversation. */
  async read(caller: Caller, ref: ResponseRef): Promise<StoredResponse> {
    const key = sessionKey(caller, ref.sessionId);
    if (this.#deleting.has(key)) throw responseNotFound();
    const held = this.#registry.isHeld(key) ? this.#registry.get(key) : undefined;
    const entries = held ? await held.entries() : await this.#readStored(caller, ref.sessionId);
    const turns = turnsOf(entries);
    const index = turns.findIndex((turn) => isTurn(turn, ref));
    if (index < 0) throw responseNotFound();
    const running = this.#running.get(key);
    return {
      turn: turns[index] as Turn,
      pending: this.#pending(entries, turns, index),
      running: running !== undefined && isTurn(running, ref),
    };
  }

  /** Deletes the whole conversation `ref` belongs to. */
  async delete(caller: Caller, ref: ResponseRef): Promise<void> {
    await this.#continue(caller, ref);
    try {
      await this.#drop(caller, ref.sessionId, true);
    } catch (error) {
      throw isSessionNotFound(error) ? responseNotFound() : error;
    }
  }

  closeAll(): Promise<void> {
    return this.#registry.closeAll();
  }

  /** The id of the latest response after `ref`. A turn that neither answered nor ran a tool does not count. */
  #newerThan(turns: readonly Turn[], caller: Caller, ref: ResponseRef): string | undefined {
    const latest = turns
      .slice(turns.findIndex((turn) => isTurn(turn, ref)) + 1)
      .filter((turn) => turn.state !== "open")
      .at(-1);
    return latest && this.#ids.encode({ ...ref, runId: latest.runId, part: latest.part }, ownerOf(caller));
  }

  #pending(entries: readonly SessionEntry[], turns: readonly Turn[], index: number): readonly PendingDecision[] {
    if (index !== turns.length - 1 || turns[index]?.state !== "suspended") return [];
    return pendingFromSuspension(entries, this.#bounds)?.pending ?? [];
  }

  /** Closed before it is deleted: closing may still write. */
  async #drop(caller: Caller, sessionId: string, remove: boolean): Promise<void> {
    const key = sessionKey(caller, sessionId);
    this.#deleting.add(key);
    try {
      await this.#registry.close(key);
      if (remove) await this.#agent.sessions.delete(sessionId);
    } finally {
      this.#deleting.delete(key);
    }
  }

  async #readStored(caller: Caller, sessionId: string): Promise<readonly SessionEntry[]> {
    const session = await this.#open(caller, sessionId, false);
    try {
      return await session.entries();
    } finally {
      await logFailure(this.#agent, sessionId, () => session.close());
    }
  }

  /** Holds the conversation of `ref`. A handle that has not seen that response is behind the store, so it is opened again. */
  async #continue(caller: Caller, ref: ResponseRef): Promise<Session> {
    const key = sessionKey(caller, ref.sessionId);
    const open = this.#registry.get(key) !== undefined;
    const session = await this.#acquire(caller, ref.sessionId, false);
    if (!open) return session;
    let known: boolean;
    try {
      known = turnsOf(await session.entries()).some((turn) => isTurn(turn, ref));
    } catch (error) {
      this.#registry.release(key, session);
      throw error;
    }
    if (known) return session;
    await this.#registry.close(key);
    return this.#acquire(caller, ref.sessionId, false);
  }

  async #open(caller: Caller, sessionId: string, create: boolean): Promise<Session> {
    try {
      return await this.#agent.session({ id: sessionId, create, ownership: caller.ownership });
    } catch (error) {
      if (!create && (isSessionNotFound(error) || error instanceof OwnershipScopeError)) throw responseNotFound();
      throw error;
    }
  }

  async #acquire(caller: Caller, sessionId: string, create: boolean): Promise<Session> {
    const key = sessionKey(caller, sessionId);
    if (this.#deleting.has(key)) throw responseNotFound();
    try {
      return await this.#registry.acquire(key, ownerOf(caller), () => this.#open(caller, sessionId, create));
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      if (error.reason === "foreign") throw responseNotFound();
      if (error.reason === "closed") throw closedError();
      if (error.reason === "full") {
        throw new RequestError(429, "overloaded", "Too many conversations are open", { headers: { "retry-after": "1" } });
      }
      throw new RequestError(409, "response_in_progress", "The conversation has a request in progress", {
        headers: { "retry-after": "1" },
      });
    }
  }
}

/** Who may use an id: the principal together with the scope its sessions get, so one id in two tenants is two owners. */
export function ownerOf({ principal, ownership }: Caller): string {
  return JSON.stringify([principalKeyOf(principal), ownership.tenantId ?? null, ownership.accountId ?? null, ownership.userId ?? null]);
}

export function notWaiting(): RequestError {
  return new RequestError(409, "not_waiting", "The response is not waiting for decisions", {
    param: "previous_response_id",
    noRetry: true,
  });
}

export function invalidDecisions(): RequestError {
  return new RequestError(400, "invalid_decisions", "Decide every pending approval exactly once", { param: "input" });
}

function sessionKey(caller: Caller, sessionId: string): string {
  return JSON.stringify([ownerOf(caller), sessionId]);
}

function isTurn(turn: Pick<Turn, "runId" | "part">, ref: ResponseRef): boolean {
  return turn.runId === ref.runId && turn.part === ref.part;
}

/**
 * Splits a branch into responses: a new one starts with each run, and with each resume of a suspended run. A compaction
 * adds an entry and removes none, so it changes nothing here.
 */
function turnsOf(entries: readonly SessionEntry[]): readonly Turn[] {
  const turns: { runId: string; part: number; entries: SessionEntry[] }[] = [];
  for (const entry of entries) {
    if (entry.runId === undefined || !TURN_KINDS.has(entry.kind)) continue;
    const last = turns.at(-1);
    const sameRun = last?.runId === entry.runId;
    const resumed = sameRun && last.entries.at(-1)?.kind === "suspended_run";
    const turn = sameRun && !resumed ? last : { runId: entry.runId, part: resumed ? last.part + 1 : 0, entries: [] };
    if (turn !== last) turns.push(turn);
    // A checkpoint is a resume's first entry, so it starts the turn; it holds nothing to show.
    if (entry.kind !== "run_checkpoint") turn.entries.push(entry);
  }
  return turns.map((turn) => ({ ...turn, state: stateOf(turn.entries.at(-1)) }));
}

const TURN_KINDS: ReadonlySet<string> = new Set(["message", "suspended_run", "run_checkpoint"]);

function stateOf(last: SessionEntry | undefined): Turn["state"] {
  if (last?.kind === "suspended_run") return "suspended";
  if (last?.message?.role === "tool") return "acted";
  const final = last?.message?.role === "assistant" && !last.message.content.some((block) => block.type === "tool_call");
  return final ? "answered" : "open";
}

import {
  type Agent,
  isSessionNotFound,
  type OwnershipScope,
  OwnershipScopeError,
  type PendingDecision,
  type Principal,
  type Session,
} from "@arnilo/prism";
import { createSessionRegistry, RegistryError, type SessionRegistry } from "@arnilo/prism-hosts/kit";
import { type A2AArtifact, type A2AMessage, type A2AStreamResponse, type A2ATaskState, encodeTaskId } from "./codec.js";
import { A2AError } from "./errors.js";
import type { ResolvedA2ALimits } from "./limits.js";
import type { PushConfig } from "./push-config.js";

/** Receives a task's stream frames; `end` marks the last frame of the response. */
export type Listener = (frame: A2AStreamResponse, end: boolean) => void;

/** Who a request is for: the authorized principal and the scope its contexts and tasks live in. */
export interface Caller {
  readonly principal: Principal;
  readonly ownership: OwnershipScope | undefined;
  readonly principalKey: string;
  /** {@link scopeKeyOf} of `ownership`: a principal acting under two scopes sees each scope's tasks separately. */
  readonly scopeKey: string;
}

export function scopeKeyOf(ownership: OwnershipScope | undefined): string {
  return JSON.stringify([ownership?.tenantId ?? null, ownership?.accountId ?? null, ownership?.userId ?? null]);
}

export interface ContextEntry {
  readonly id: string;
  /** The registry key: the principal and the context id, so two principals never share an entry. */
  readonly key: string;
  readonly principalKey: string;
  readonly scopeKey: string;
  readonly session: Session;
}

export interface TaskRecord {
  readonly id: string;
  readonly contextId: string;
  readonly runId: string;
  readonly principalKey: string;
  readonly scopeKey: string;
  state: A2ATaskState;
  statusMessage?: A2AMessage;
  timestamp: string;
  pending: readonly PendingDecision[];
  readonly artifacts: A2AArtifact[];
  current?: { readonly artifactId: string; text: string };
  artifactSeq: number;
  /** At most `maxSubscribersPerTask`; a detached listener removes itself at once. */
  readonly listeners: Set<Listener>;
  /** Push configs by id; they live and go with this record. */
  readonly pushConfigs: Map<string, PushConfig>;
  segment: Promise<void>;
  settle?: () => void;
  controller?: AbortController;
  cancelRequested: boolean;
  timedOut: boolean;
}

export function notFound(): A2AError {
  return new A2AError("taskNotFound", "Task not found");
}

/** Answered for every request once `close()` has started. */
export function serverClosed(): A2AError {
  return new A2AError("overloaded", "The A2A server is closed", 503);
}

export function codeOf(error: unknown): unknown {
  return error instanceof Error ? (error as { code?: unknown }).code : undefined;
}

export interface A2AContexts {
  readonly registry: SessionRegistry<string, ContextEntry>;
  keyOf(principalKey: string, contextId: string): string;
  /** The caller's open context, opening (or creating) its session on a miss. */
  contextFor(contextId: string, caller: Caller, create: boolean): Promise<ContextEntry>;
}

/** Open contexts; a task in progress holds its context, and at `maxContexts` the least recently used idle one is closed. */
export function createContexts(agent: Agent, limits: ResolvedA2ALimits): A2AContexts {
  const registry = createSessionRegistry<string, ContextEntry>({
    maxOpen: limits.maxContexts,
    close: async (entry, { held }) => {
      if (held) entry.session.abort("A2A context closed");
      await entry.session.close();
    },
  });
  const keyOf = (principalKey: string, contextId: string) => JSON.stringify([principalKey, contextId]);
  async function contextFor(contextId: string, caller: Caller, create: boolean): Promise<ContextEntry> {
    const { principalKey, scopeKey, ownership } = caller;
    const key = keyOf(principalKey, contextId);
    try {
      const entry = await registry.acquire(
        key,
        principalKey,
        async (): Promise<ContextEntry> => {
          try {
            const session = await agent.session({ id: contextId, create, ...(ownership ? { ownership } : {}) });
            return { id: contextId, key, principalKey, scopeKey, session };
          } catch (error) {
            if (isSessionNotFound(error) || error instanceof OwnershipScopeError || codeOf(error) === "ERR_PRISM_OWNERSHIP_WIDEN")
              throw notFound();
            throw error;
          }
        },
        { hold: false },
      );
      // An open context answers only under the scope it was opened with, as its stored session would.
      if (entry.scopeKey !== scopeKey) throw notFound();
      return entry;
    } catch (error) {
      if (!(error instanceof RegistryError)) throw error;
      if (error.reason === "full") throw new A2AError("overloaded", "Too many open contexts", 429);
      if (error.reason === "closed") throw serverClosed();
      throw notFound();
    }
  }
  return { registry, keyOf, contextFor };
}

/**
 * The in-process task records. At `maxTasks` a new task evicts the requesting principal's oldest settled
 * record; another principal's records are never evicted, so a full table answers 429.
 */
export class TaskTable {
  readonly #records = new Map<string, TaskRecord>();
  readonly #maxTasks: number;
  readonly #onEvict: ((record: TaskRecord) => void) | undefined;

  constructor(maxTasks: number, onEvict?: (record: TaskRecord) => void) {
    this.#maxTasks = maxTasks;
    this.#onEvict = onEvict;
  }

  get(id: string): TaskRecord | undefined {
    return this.#records.get(id);
  }

  values(): IterableIterator<TaskRecord> {
    return this.#records.values();
  }

  get size(): number {
    return this.#records.size;
  }

  register(record: TaskRecord): void {
    if (this.#records.size >= this.#maxTasks) {
      for (const [id, candidate] of this.#records) {
        if (candidate.principalKey !== record.principalKey || candidate.state === "TASK_STATE_WORKING") continue;
        this.#records.delete(id);
        this.#onEvict?.(candidate);
        if (this.#records.size < this.#maxTasks) break;
      }
      if (this.#records.size >= this.#maxTasks) throw new A2AError("overloaded", "Too many tasks", 429);
    }
    this.#records.set(record.id, record);
  }
}

export function newRecord(
  contextId: string,
  runId: string,
  owner: Pick<Caller, "principalKey" | "scopeKey">,
  state: A2ATaskState,
): TaskRecord {
  return {
    id: encodeTaskId(contextId, runId),
    contextId,
    runId,
    principalKey: owner.principalKey,
    scopeKey: owner.scopeKey,
    state,
    timestamp: new Date().toISOString(),
    pending: [],
    artifacts: [],
    artifactSeq: 0,
    listeners: new Set(),
    pushConfigs: new Map(),
    segment: Promise.resolve(),
    cancelRequested: false,
    timedOut: false,
  };
}

/** `TASK_STATE_WORKING` tasks per principal; a principal whose count reaches 0 has no entry. */
export class WorkingCounts {
  readonly #counts = new Map<string, number>();

  count(principalKey: string): number {
    return this.#counts.get(principalKey) ?? 0;
  }

  add(principalKey: string): void {
    this.#counts.set(principalKey, this.count(principalKey) + 1);
  }

  remove(principalKey: string): void {
    const next = this.count(principalKey) - 1;
    if (next > 0) this.#counts.set(principalKey, next);
    else this.#counts.delete(principalKey);
  }

  /** Principals with work in progress. */
  get size(): number {
    return this.#counts.size;
  }
}

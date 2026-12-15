import type { Message, ToolCallContent, ToolCallDeltaContent } from "../contracts.js";
import { createId } from "../ids.js";

/**
 * Plan 243 Task 2: the tool-call ids of one run, so every call the kernel ingests from a provider has
 * an id unique within the session. The set holds the ids of the branch the run started from (added in
 * the history pass that already walks it), of every message the run appends, of every call ingested
 * earlier in the run, and of the calls a resumed suspension owns. It only grows.
 */
export class RunToolCallIds {
  private readonly ids = new Set<string>();
  /** The branch's ids, kept by the session's history repair and shared, not copied (plan 255 Task 11). Read only. */
  private readonly bases: ReadonlySet<string>[] = [];
  /**
   * Set when the run's starting branch begins at a compaction: ids before it are invisible to the
   * walk while package state may still hold them, so every provider call is assigned.
   */
  private assignAll = false;
  /** Stored ids of resumed pending calls an external agent's re-ask already claimed. */
  private readonly claimed = new Set<string>();

  has(id: string): boolean {
    if (this.ids.has(id)) return true;
    for (const base of this.bases) if (base.has(id)) return true;
    return false;
  }

  /** Adds every id of `ids` without copying it. The holder may add to it later; the set only grows. */
  addBase(ids: ReadonlySet<string>): void {
    if (!this.bases.includes(ids)) this.bases.push(ids);
  }

  add(id: string): void {
    this.ids.add(id);
  }

  /** Adds the id of every `tool_call` block in `messages`. */
  addMessages(messages: readonly Message[]): void {
    for (const message of messages) {
      for (const block of message.content) if (block.type === "tool_call") this.ids.add(block.id);
    }
  }

  assignAllCalls(): void {
    this.assignAll = true;
  }

  /** A per-turn view: same-response duplicates and the delta index map. Commit it once the turn's stream is accepted. */
  turn(): TurnToolCallIds {
    return new TurnToolCallIds(this);
  }

  /** @internal The id for a provider id, given the ids the current turn already used. */
  pick(providerId: string, turnIds: ReadonlySet<string>): { readonly id: string; readonly providerId?: string } {
    if (!this.assignAll && providerId !== "" && !this.has(providerId) && !turnIds.has(providerId)) return { id: providerId };
    return { id: createId("call"), providerId };
  }

  /**
   * Plan 243 Task 3: the session id for an external agent's call id. A re-ask that names a resumed
   * suspension's ready call by the vendor's id (`providerId ?? id`) gets that call's stored id, once;
   * any other vendor id follows the provider rule and joins the set.
   */
  external(vendorId: string, resumedCalls: readonly ToolCallContent[]): Assigned {
    const stored = resumedCalls.find((call) => (call.providerId ?? call.id) === vendorId && !this.claimed.has(call.id));
    if (stored) {
      this.claimed.add(stored.id);
      return stored.providerId === undefined ? { id: stored.id } : { id: stored.id, providerId: stored.providerId };
    }
    const assigned = this.pick(vendorId, NO_IDS);
    this.ids.add(assigned.id);
    return assigned;
  }
}

const NO_IDS: ReadonlySet<string> = new Set();

export interface Assigned {
  readonly id: string;
  readonly providerId?: string;
}

/** One provider turn's assignments. A failed attempt is discarded without touching the run set. */
export class TurnToolCallIds {
  private readonly used = new Set<string>();
  private readonly byIndex = new Map<number, Assigned>();
  /** Provider id → delta indexes that no whole call has taken yet, oldest first. */
  private readonly unconsumed = new Map<string, number[]>();

  constructor(private readonly run: RunToolCallIds) {}

  private take(providerId: string): Assigned {
    const assigned = this.run.pick(providerId, this.used);
    this.used.add(assigned.id);
    return assigned;
  }

  /** A delta gets its index's id: assigned once, on the first delta that names one, then reused by every later delta. */
  delta(delta: ToolCallDeltaContent): ToolCallDeltaContent {
    let assigned = this.byIndex.get(delta.index);
    if (!assigned) {
      if (delta.id === undefined) return delta;
      assigned = this.take(delta.id);
      this.byIndex.set(delta.index, assigned);
      const indexes = this.unconsumed.get(delta.id);
      if (indexes) indexes.push(delta.index);
      else this.unconsumed.set(delta.id, [delta.index]);
    }
    return withIds(delta, assigned);
  }

  /** A whole call takes the id of the delta index with its provider id that no whole call took yet; otherwise it is assigned. */
  call(call: ToolCallContent): ToolCallContent {
    const indexes = this.unconsumed.get(call.id);
    const index = indexes?.shift();
    const assigned = index === undefined ? this.take(call.id) : this.byIndex.get(index)!;
    return withIds(call, assigned);
  }

  /** Adds this turn's ids to the run set. */
  commit(): void {
    for (const id of this.used) this.run.add(id);
  }
}

function withIds<T extends ToolCallContent | ToolCallDeltaContent>(block: T, assigned: Assigned): T {
  // Unchanged blocks are returned as they are, so stored JSON keeps its bytes; `id` keeps its key position.
  if (assigned.providerId === undefined) {
    if (block.id === assigned.id && block.providerId === undefined) return block;
    const { providerId: _dropped, ...rest } = block;
    return { ...rest, id: assigned.id } as T;
  }
  return { ...block, id: assigned.id, providerId: assigned.providerId };
}

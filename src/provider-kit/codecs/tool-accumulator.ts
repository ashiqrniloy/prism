import type { ProviderEvent } from "../../contracts.js";
import { providerToolCall, toolCallFromArgumentsText } from "../../models/events.js";

/** One streamed tool call under assembly: its id, product name, and argument text so far. */
export interface ToolCallDraft {
  id?: string;
  name?: string;
  argumentsText: string;
}

/**
 * Per-index tool-call assembly shared by the Chat, Messages and Responses stream decoders (plan 257
 * Task 16). Each codec keeps its own wire parsing; this owns the drafts, the Chat split rule and the
 * incomplete-call check. Drafts keep insertion order, which is the order calls are emitted in.
 */
export interface ToolCallAccumulator<D extends ToolCallDraft = ToolCallDraft> {
  /** Replaces the draft at `index` (a wire "call started" frame). */
  start(index: number, draft: D): void;
  /** The draft at `index`, if any. */
  get(index: number): D | undefined;
  /** The draft at `index`, created empty when the wire sends a fragment before any start frame. */
  draft(index: number): D;
  /**
   * The Chat wire's accumulator index for a fragment at `wireIndex` carrying `id` (plan 257 Task 8).
   * A new non-empty id at an index that already holds a different id is a new call (gateways that
   * omit `index` send every call at 0): it takes the next free index, and the wire index then points
   * there, so the id-less continuations that follow append to the new call.
   */
  chatIndex(wireIndex: number, id: string | undefined): number;
  /** The first index whose draft fails `isComplete` (default: has an id and a name). */
  firstIncomplete(isComplete?: (draft: D) => boolean): number | undefined;
  /** Every draft, in insertion order. */
  drafts(): IterableIterator<D>;
}

/** Creates an empty accumulator. `empty` makes the draft for a fragment that arrives before its start frame. */
export function createToolCallAccumulator<D extends ToolCallDraft = ToolCallDraft>(
  empty: () => D = () => ({ argumentsText: "" }) as D,
): ToolCallAccumulator<D> {
  const drafts = new Map<number, D>();
  // Wire index → accumulator index; they differ once a new id at a held index starts a new call.
  const wireToIndex = new Map<number, number>();
  let nextIndex = 0;
  return {
    start(index, draft) {
      drafts.set(index, draft);
    },
    get(index) {
      return drafts.get(index);
    },
    draft(index) {
      let current = drafts.get(index);
      if (!current) {
        current = empty();
        drafts.set(index, current);
      }
      return current;
    },
    chatIndex(wireIndex, id) {
      let index = wireToIndex.get(wireIndex) ?? (drafts.has(wireIndex) ? nextIndex : wireIndex);
      const held = drafts.get(index);
      if (id && held?.id && id !== held.id) index = nextIndex;
      wireToIndex.set(wireIndex, index);
      nextIndex = Math.max(nextIndex, index + 1);
      return index;
    },
    firstIncomplete(isComplete = (draft) => Boolean(draft.id && draft.name)) {
      for (const [index, draft] of drafts) {
        if (!isComplete(draft)) return index;
      }
      return undefined;
    },
    drafts() {
      return drafts.values();
    },
  };
}

/**
 * The final `tool_call` event for a finished draft; `id` and `name` are already checked present.
 * Codecs store the product name in the draft, so the name is not mapped again here.
 */
export function draftToolCall(id: string, draft: ToolCallDraft): ProviderEvent {
  return providerToolCall(toolCallFromArgumentsText(id, draft.name!, draft.argumentsText));
}

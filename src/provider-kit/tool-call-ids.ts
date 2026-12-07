import type { ContentBlock, Message, ProviderRequest } from "../contracts.js";

/**
 * Plan 243 Task 2: the messages as the provider issued them. The kernel gives a tool call a new
 * session-unique `id` when the provider's id repeats, and keeps the provider's in `providerId`; the
 * wire must carry the provider's id for the call and for every tool result that answers it.
 *
 * Returns `messages` itself when no call carries a `providerId`, so request bytes stay unchanged. A
 * result whose call is not in `messages` (compacted away) keeps its `toolCallId`.
 */
export function toWireToolCallIds(messages: readonly Message[]): readonly Message[] {
  let wire: Map<string, string> | undefined;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "tool_call" && block.providerId !== undefined) (wire ??= new Map()).set(block.id, block.providerId);
    }
  }
  if (!wire) return messages;
  const ids = wire;
  return messages.map((message) => {
    let changed = false;
    const content = message.content.map((block): ContentBlock => {
      if (block.type === "tool_call" && block.providerId !== undefined) {
        changed = true;
        const { providerId, ...rest } = block;
        return { ...rest, id: providerId };
      }
      if (block.type === "tool_result") {
        const id = ids.get(block.toolCallId);
        if (id === undefined) return block;
        changed = true;
        return { ...block, toolCallId: id };
      }
      return block;
    });
    return changed ? ({ ...message, content } as Message) : message;
  });
}

/** The request with {@link toWireToolCallIds} applied: `request` itself when nothing changes. */
export function withWireToolCallIds<T extends ProviderRequest>(request: T): T {
  const messages = toWireToolCallIds(request.messages);
  return messages === request.messages ? request : { ...request, messages };
}

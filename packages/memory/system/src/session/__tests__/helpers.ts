import type { JsonObject, ModelClient, ModelConfig, ModelProvider, ToolDefinition } from "@arnilo/prism";
import { isMemoryId } from "../ids.js";
import { createSessionRecall, createSessionRecallTool, type SessionRecallOptions } from "../recall-tool.js";

/** The default worker model a scripted provider answers on. */
export const memoryModel: ModelConfig = { provider: "mock", model: "memory", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

/**
 * A scripted `ModelProvider` as the `ModelClient` the workers take. The workers never resolve a
 * provider or a credential; a host (or a test) hands them the client.
 */
export function clientFor(provider: ModelProvider, model: ModelConfig = memoryModel): ModelClient {
  return { model, generate: (request) => provider.generate({ ...request, model }) };
}

/**
 * The session tier's `memory.recall` (plan 219 Task 4) with the session tier always on, as the retired session `recall`
 * tool's tests drove it: `{ id }` becomes `{ ids: [id] }`, and its answer is that one record's (or `unknown_id`).
 */
export function sessionRecallTool(options: Omit<SessionRecallOptions, "enabled"> = {}): ToolDefinition {
  const tool = createSessionRecallTool(createSessionRecall({ ...options, enabled: () => true }));
  return {
    ...tool,
    async execute(args, context) {
      if (typeof args.id !== "string") return tool.execute(args, context);
      const { id, ...rest } = args;
      const result = await tool.execute({ ...rest, ids: [id] }, context);
      const value = result.value as { records?: readonly Record<string, unknown>[]; reason?: string; text: string };
      if (value.reason === "invalid_request") return result;
      const record = value.records?.[0] ?? {
        found: false,
        id,
        reason: isMemoryId(id) ? "unknown_id" : "invalid_id",
        text: value.text,
      };
      return { ...result, value: record as JsonObject };
    },
  };
}

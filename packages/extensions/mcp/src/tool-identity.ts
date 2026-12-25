import { createHash } from "node:crypto";
import type { ToolEffectDeclaration } from "@arnilo/prism";
import { canonicalizeJsonSchema } from "@arnilo/prism/provider-kit";
import type { Client } from "@modelcontextprotocol/client";

type ListedMcpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

/**
 * `sha256:<hex>` over everything the model reads or the runtime relies on, so a server that rewrites any of it after
 * listing is noticed. Keys are sorted: hosts store this value as a pin, and a server may write the same schema in
 * another key order after a restart. Changing what is hashed breaks every stored pin.
 */
export function mcpToolIdentityDigest(remote: ListedMcpTool, effect: ToolEffectDeclaration): string {
  const identity = canonicalizeJsonSchema({
    schema: remote.inputSchema,
    outputSchema: remote.outputSchema ?? null,
    effect: { kind: effect.kind, idempotency: effect.idempotency },
    description: remote.description ?? null,
    title: remote.title ?? null,
    annotations: remote.annotations ?? null,
  });
  return `sha256:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

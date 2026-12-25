import type { ToolExecutionContext } from "@arnilo/prism";
import { WorkToolError } from "./errors.js";
import type { AgentIdentity } from "./identity.js";
import { oneLine } from "./one-line.js";
import type { WorkTokenProvider } from "./types.js";

/** Characters of a token source's own error text that a call reports. */
const MAX_REASON_CHARS = 200;

/**
 * The token environment of one call. Tokens are read before any request or process starts, so an error of
 * the source is a missing credential and never an unknown outcome of a write.
 */
export async function readTokenEnv(
  provider: WorkTokenProvider,
  identity: AgentIdentity,
  signal?: AbortSignal,
  caller?: ToolExecutionContext,
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    return await provider.tokenEnv(identity, signal, caller);
  } catch (error) {
    if (error instanceof WorkToolError) throw error;
    const reason = oneLine(error instanceof Error ? error.message : String(error), MAX_REASON_CHARS);
    throw new WorkToolError("ERR_PRISM_WORK_CREDENTIAL", `Connector credential could not be read: ${reason}`);
  }
}

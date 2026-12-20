import { createHostSessionMap, type ElicitRequest, type ElicitResult } from "@arnilo/prism-hosts/kit";

export type { ElicitRequest, ElicitResult } from "@arnilo/prism-hosts/kit";

/** One MCP session bound to the agent session running under it. */
export interface BoundMcpSession {
  /** True only on a 2025-era connection whose client advertised `elicitation.form`. */
  readonly elicitation: boolean;
  elicit(request: ElicitRequest): Promise<ElicitResult>;
}

const map = createHostSessionMap<BoundMcpSession>();

export const brandMcpHost = map.brand;
export const isMcpHost = map.isHost;
export const bindMcpSession = map.bind;
export const unbindMcpSession = map.unbind;
export const boundMcpSession = map.get;

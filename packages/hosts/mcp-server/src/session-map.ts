import { AsyncLocalStorage } from "node:async_hooks";
import type { HostPort } from "@arnilo/prism";
import { createHostSessionMap, type ElicitRequest, type ElicitResult } from "@arnilo/prism-hosts/kit";

export type { ElicitRequest, ElicitResult } from "@arnilo/prism-hosts/kit";

/** One MCP session bound to the agent session running under it. */
export interface BoundMcpSession {
  /** True when the client advertised `elicitation.form`. */
  readonly elicitation: boolean;
  elicit(request: ElicitRequest): Promise<ElicitResult>;
}

const map = createHostSessionMap<BoundMcpSession>();

export const brandMcpHost = map.brand;
export const isMcpHost = map.isHost;
export const bindMcpSession = map.bind;
export const unbindMcpSession = map.unbind;
export const boundMcpSession = map.get;

const live = new AsyncLocalStorage<{ readonly port: HostPort; readonly bound: BoundMcpSession }>();

/**
 * Run `work` with `bound` as the client channel of everything it awaits. The kernel stamps a session id on a
 * command's `host.ui` request only; one from a hook or a tool is known by the run it is made in.
 */
export function withMcpSession<T>(port: HostPort, bound: BoundMcpSession, work: () => T): T {
  return live.run({ port, bound }, work);
}

/** The channel of the run this code executes in, when that run belongs to `port`. */
export function currentMcpSession(port: HostPort): BoundMcpSession | undefined {
  const store = live.getStore();
  return store?.port === port ? store.bound : undefined;
}

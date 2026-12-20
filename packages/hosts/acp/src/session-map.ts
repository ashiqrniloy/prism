import { createHostSessionMap, type ElicitRequest, type ElicitResult } from "@arnilo/prism-hosts/kit";

export type { ElicitRequest, ElicitResult } from "@arnilo/prism-hosts/kit";

/** One ACP session bound to the connection that owns it. */
export interface BoundAcpSession {
  readonly elicitation: boolean;
  notify(text: string): Promise<void>;
  elicit(request: ElicitRequest): Promise<ElicitResult>;
  /** Unblock a permission wait. The prompt maps the result to `reject_once` and does not run the tool. */
  cancelPermission(): void;
}

const map = createHostSessionMap<BoundAcpSession>();

export const brandAcpHost = map.brand;
export const isAcpHost = map.isHost;
export const bindAcpSession = map.bind;
export const unbindAcpSession = map.unbind;
export const boundAcpSession = map.get;

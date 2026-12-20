import type { JsonlItem } from "@arnilo/prism/driver-kit";
import type { Decoded, OutboundFrame } from "../adapter.js";
export type TransportItem =
  | JsonlItem
  | { readonly kind: "decoded"; readonly value: Decoded; readonly raw: import("@arnilo/prism").JsonValue };
export interface Transport {
  open?(frame: OutboundFrame): Promise<readonly TransportItem[] | undefined>;
  send(frame: OutboundFrame): Promise<void>;
  readonly frames: AsyncIterable<TransportItem>;
  close(): Promise<void>;
}

/** Default and host ceiling for `ProcessDriverConfig.maxLineBytes`. */
export const DEFAULT_MAX_LINE_BYTES = 1_048_576;
export const MAX_LINE_BYTES_CEILING = 64 * 1_048_576;

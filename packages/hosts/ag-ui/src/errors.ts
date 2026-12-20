import { clipUtf8 } from "@arnilo/prism-hosts/kit";

export type AgUiErrorCode =
  | "ERR_PRISM_AG_UI_LIMIT"
  | "ERR_PRISM_AG_UI_EVENT"
  | "ERR_PRISM_AG_UI_INPUT"
  | "ERR_PRISM_AG_UI_FORBIDDEN"
  | "ERR_PRISM_AG_UI_NOT_FOUND"
  | "ERR_PRISM_AG_UI_REPLAY"
  | "ERR_PRISM_AG_UI_BUSY"
  | "ERR_PRISM_AG_UI_OVERLOADED"
  | "ERR_PRISM_AG_UI_CLOSED";

export class AgUiError extends Error {
  readonly code: AgUiErrorCode;

  constructor(code: AgUiErrorCode, message: string) {
    super(truncate(message, 1_024));
    this.name = "AgUiError";
    this.code = code;
  }
}

function truncate(value: string, maxBytes: number): string {
  const clipped = clipUtf8(value, maxBytes);
  return clipped === value ? value : `${clipped}…`;
}

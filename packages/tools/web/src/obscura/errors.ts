export class ObscuraError extends Error {
  readonly code: string;
  /** The child's ANSI-stripped stderr tail (`ERR_OBSCURA_CLI`). Kept off `message`: it can quote
   *  page text, and no tool result includes it. */
  readonly stderrTail?: string;
  constructor(code: string, message: string, options?: ErrorOptions & { readonly stderrTail?: string }) {
    super(message, options);
    this.name = "ObscuraError";
    this.code = code;
    if (options?.stderrTail !== undefined) this.stderrTail = options.stderrTail;
  }
}

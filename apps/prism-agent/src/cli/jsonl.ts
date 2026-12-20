/** One kernel event, unchanged, plus a newline. The caller writes it immediately. */
export function jsonlLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export interface LineIO {
  /**
   * Write one line. A writer over a pipe returns a promise while the pipe is full (it resolves on
   * `drain`), so the next line waits and nothing queued is lost or piles up in memory.
   */
  write(line: string): unknown;
  writeError(text: string): void;
}

export async function writeEvent(io: LineIO, value: unknown): Promise<void> {
  const pending = io.write(jsonlLine(value));
  if (pending instanceof Promise) await pending;
}

export function exitLine(code: number): { readonly type: "prism-agent.exit"; readonly code: number } {
  return { type: "prism-agent.exit", code };
}

/** A `LineIO` over a process's stdout and stderr that waits for `drain` when stdout is full. */
export function streamLineIO(stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream): LineIO {
  return {
    write(line) {
      if (stdout.write(line)) return undefined;
      return new Promise<void>((resolve) => stdout.once("drain", () => resolve()));
    },
    writeError(text) {
      stderr.write(text.endsWith("\n") ? text : `${text}\n`);
    },
  };
}

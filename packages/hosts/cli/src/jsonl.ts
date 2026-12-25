import { ignore } from "@arnilo/prism/util";

/** Sequential JSONL writer with pipe backpressure (`drain`) and flush-on-end semantics. */
export interface JsonlWriter {
  write(value: unknown): Promise<void>;
  end(): Promise<void>;
}

type FlushableWritable = NodeJS.WritableStream & {
  writableEnded?: boolean;
  writableFinished?: boolean;
  end?: () => void;
};

function waitForDrain(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      stream.off("drain", onDrain);
      stream.off("close", onClose);
      stream.off("error", onError);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    stream.once("drain", onDrain);
    stream.once("close", onClose);
    stream.once("error", onError);
  });
}

function writeLine(stream: NodeJS.WritableStream, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let ok: boolean;
    try {
      ok = stream.write(line);
    } catch (error) {
      reject(error);
      return;
    }
    if (ok) resolve();
    else waitForDrain(stream).then(resolve, reject);
  });
}

function flushStream(stream: NodeJS.WritableStream): Promise<void> {
  if (stream === process.stdout || stream === process.stderr) {
    return new Promise<void>((resolve, reject) => {
      try {
        stream.write("", (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(error);
      }
    });
  }
  const writable = stream as FlushableWritable;
  if (writable.writableFinished) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      writable.off("finish", onDone);
      writable.off("close", onDone);
      writable.off("error", onError);
    };
    const onDone = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    writable.once("finish", onDone);
    writable.once("close", onDone);
    writable.once("error", onError);
    if (!writable.writableEnded) {
      try {
        writable.end?.();
      } catch (error) {
        cleanup();
        reject(error);
      }
    }
  });
}

/**
 * Create a JSONL writer over `stream` (default `process.stdout`). Each `write(value)` serializes one
 * JSON line and waits on `drain` whenever `stream.write` returns `false`, so backpressured pipes do
 * not drop trailing events or grow without bound. `end()` resolves after the last byte is flushed.
 */
export function createJsonlWriter(stream: NodeJS.WritableStream = process.stdout): JsonlWriter {
  let tail: Promise<void> = Promise.resolve();
  let ended: Promise<void> | undefined;
  return {
    write(value: unknown): Promise<void> {
      const line = `${JSON.stringify(value)}\n`;
      const next = tail.then(() => writeLine(stream, line));
      tail = next.catch(ignore("caller receives the write rejection via returned promise"));
      return next;
    },
    end(): Promise<void> {
      if (ended !== undefined) return ended;
      const done = tail.then(() => flushStream(stream));
      tail = done.catch(ignore("caller receives the end rejection via returned promise"));
      ended = done;
      return done;
    },
  };
}

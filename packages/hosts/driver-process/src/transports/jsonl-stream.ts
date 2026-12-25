import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createStdinWriter, readJsonl } from "@arnilo/prism/driver-kit";
import { formatOversizeLineError, type Transport } from "./types.js";

export function jsonlStream(child: ChildProcessWithoutNullStreams, redact: (text: string) => string, maxLineBytes: number): Transport {
  const writer = createStdinWriter(child.stdin);
  return {
    send: (frame) => writer.write(JSON.stringify(frame)),
    frames: readJsonl(child.stdout, {
      maxLineBytes,
      oversize: "fail",
      redact,
      formatOversizeError: (prefix) => formatOversizeLineError("jsonl-stream", maxLineBytes, prefix),
    }),
    close: () => writer.close(),
  };
}

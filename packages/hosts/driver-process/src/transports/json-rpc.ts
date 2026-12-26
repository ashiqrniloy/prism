import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { JsonValue } from "@arnilo/prism";
import { bridgeTools, createJsonRpcPeer, type DriverRunContext, JsonRpcError } from "@arnilo/prism/driver-kit";
import { ignore } from "@arnilo/prism/util";
import type { AgentAdapter, EncodeContext, OutboundFrame, ProcessDriverConfig, RpcFrame } from "../adapter.js";
import { ProcessDriverError } from "../errors.js";
import { formatOversizeLineError, recognizedJsonRpcMethods, resolveLineLimits, type Transport, type TransportItem } from "./types.js";

const HIGH_WATER = 256;
const LOW_WATER = 128;

export function jsonRpc(
  child: ChildProcessWithoutNullStreams,
  adapter: AgentAdapter,
  ctx: DriverRunContext<ProcessDriverConfig>,
  encoding: EncodeContext,
  redact: <T>(value: T) => T,
): Transport {
  // Frames wait here for the run's consumer. While it is consuming, a notification burst pauses the read
  // loop at HIGH_WATER (resuming at LOW_WATER), so the vendor blocks on a full pipe. While an opening
  // request or a stdin write is outstanding, pausing could deadlock (the reply sits behind the
  // notifications; a vendor blocked on stdout may stop reading stdin), so frames buffer under a byte bound.
  const frames: { readonly item: TransportItem; readonly bytes: number }[] = [];
  const { maxLineBytes, maxBufferedFrameBytes: maxBufferedBytes } = resolveLineLimits("json-rpc", ctx.config);
  const safeMethods = recognizedJsonRpcMethods(adapter);
  let bufferedBytes = 0;
  let wake: (() => void) | undefined;
  let resume: (() => void) | undefined;
  let finished = false;
  let accepting = true;
  let consuming = false;
  let opening = 0;
  let writing = 0;
  let failure: unknown;
  let rejectFailure: (error: unknown) => void = () => undefined;
  const failed = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  void failed.catch(ignore("unhandled-rejection guard: readers await the failure promise"));
  const release = () => {
    const next = resume;
    resume = undefined;
    next?.();
  };
  const fail = (error: unknown) => {
    failure ??= error;
    rejectFailure(failure);
    wake?.();
    release();
  };
  const push = (item: TransportItem, bytes: number) => {
    if (finished || failure) return;
    if (bufferedBytes + bytes > maxBufferedBytes) {
      fail(new ProcessDriverError("vendor_request_failed", "pending frame limit exceeded"));
      return;
    }
    frames.push({ item, bytes });
    bufferedBytes += bytes;
    wake?.();
  };
  const take = (): TransportItem | undefined => {
    const entry = frames.shift();
    if (!entry) return undefined;
    bufferedBytes -= entry.bytes;
    if (resume && frames.length <= LOW_WATER) release();
    return entry.item;
  };
  const drain = (): TransportItem[] => {
    bufferedBytes = 0;
    return frames.splice(0).map((entry) => entry.item);
  };
  const room = (): Promise<void> | undefined => {
    if (!consuming || opening || writing || finished || failure || frames.length < HIGH_WATER) return undefined;
    return new Promise<void>((resolve) => {
      resume = resolve;
    });
  };
  // A write that waits on stdin drain must not leave the read loop paused (see above).
  const writes = async (write: Promise<void>): Promise<void> => {
    writing++;
    release();
    try {
      await write;
    } finally {
      writing--;
    }
  };
  const bridge = bridgeTools(ctx.run, ctx.spec.prismTools ?? [], {
    tools: ctx.tools,
    origin: { kind: "external", agent: ctx.spec.name, agentId: ctx.spec.name, vendor: adapter.descriptor.vendor, depth: 0 },
  });
  const peer = createJsonRpcPeer({
    readable: child.stdout,
    writable: child.stdin,
    maxConcurrentRequests: 8,
    maxLineBytes,
    oversize: "fail",
    formatOversizeError: (prefix) => formatOversizeLineError("json-rpc", maxLineBytes, prefix, safeMethods, (text) => redact(text)),
    onNotification: (method, params) => {
      const value = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
      push({ kind: "value", value }, Buffer.byteLength(JSON.stringify(value)));
      return room();
    },
    onInvalid: (item) => push(item, item.kind === "invalid" ? Buffer.byteLength(item.raw) : 0),
    async onRequest(method, params) {
      if (!accepting || failure || finished || ctx.run.signal.aborted) throw new Error("driver run is closed");
      const handler = Object.hasOwn(adapter.requests ?? {}, method) ? adapter.requests?.[method] : undefined;
      if (!handler) {
        accepting = false;
        // Fail the run now: if the binary exits before the error reply is written, the
        // reply path never reports, and the run must not end as a success.
        fail(new ProcessDriverError("vendor_request_unhandled", redact(method)));
        throw new JsonRpcError(-32601, `unhandled request: ${redact(method)}`);
      }
      try {
        return await handler({
          ...encoding,
          params: params ?? null,
          run: ctx.run,
          host: ctx.host,
          tools: ctx.tools,
          bridge,
          ask: (request) => ctx.run.ask(request, { rewrite: adapter.descriptor.controls.rewrite }),
        });
      } catch (error) {
        accepting = false;
        throw new Error(redact(error instanceof Error ? error.message : "request handler failed"));
      }
    },
    onUnhandled: (method) => fail(new ProcessDriverError("vendor_request_unhandled", redact(method))),
    onRequestError(method, error) {
      fail(
        new ProcessDriverError(
          error instanceof JsonRpcError && error.code === -32601 ? "vendor_request_unhandled" : "vendor_request_failed",
          `${redact(method)}: ${redact(error instanceof Error ? error.message : "request failed")}`,
        ),
      );
    },
  });
  void peer.closed.then(() => {
    finished = true;
    wake?.();
    release();
  }, fail);
  const rpc = (frame: OutboundFrame): RpcFrame => {
    if (!frame || typeof frame !== "object" || Array.isArray(frame) || !("method" in frame) || typeof frame.method !== "string")
      throw new ProcessDriverError("adapter_invalid", "json-rpc encoding needs a method");
    return frame as RpcFrame;
  };
  const result = (frame: RpcFrame, value: JsonValue): TransportItem | undefined => {
    if (!frame.onResult) return { kind: "value", value };
    const decoded = frame.onResult(value);
    return decoded ? { kind: "decoded", value: decoded, raw: value } : undefined;
  };
  return {
    async open(outbound) {
      if (failure) throw failure;
      const frame = rpc(outbound);
      opening++;
      release();
      try {
        if (frame.notify) {
          await Promise.race([peer.notify(frame.method, frame.params), failed]);
          if (failure) throw failure;
          return drain();
        }
        const item = result(frame, await Promise.race([peer.request(frame.method, frame.params), failed]));
        if (failure) throw failure;
        // Notifications received before this reply must be applied before the next opening request.
        return [...drain(), ...(item ? [item] : [])];
      } finally {
        opening--;
      }
    },
    async send(outbound) {
      if (failure) throw failure;
      const frame = rpc(outbound);
      if (frame.notify) {
        await Promise.race([writes(peer.notify(frame.method, frame.params)), failed]);
        if (failure) throw failure;
        return;
      }
      // Keep reading notifications and callbacks while a turn request is outstanding.
      void peer
        .request(frame.method, frame.params)
        .then((value) => {
          const item = result(frame, value);
          if (item) push(item, 0);
        })
        .catch(fail);
    },
    frames: {
      async *[Symbol.asyncIterator]() {
        consuming = true;
        try {
          while (!finished || frames.length) {
            if (failure) throw failure;
            const item = take();
            if (item) {
              yield item;
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          if (failure) throw failure;
        } finally {
          consuming = false;
          release();
        }
      },
    },
    async close() {
      finished = true;
      wake?.();
      release();
      child.stdin.end();
    },
  };
}

/**
 * The worker threads behind the native fetch backend: HTML conversion (`./convert.ts`) and PDF text
 * (`./pdf.ts`) both parse hostile input in long synchronous stretches, and only a worker that can be
 * terminated bounds that.
 *
 * A pool starts no worker until its first job. Its workers are `unref`'d, get an empty env, and exit
 * after 30 s idle. A job that passes its deadline or is aborted has its worker terminated, and the
 * next job starts a new one. The deadline starts when the job is sent to a ready worker, so worker
 * start and the library import are not counted against it.
 */
import { parentPort, Worker } from "node:worker_threads";

const WORKER_IDLE_MS = 30_000;
/** Worker start plus the first library import measured 196–333 ms for HTML; this only catches a hung start. */
const WORKER_START_TIMEOUT_MS = 30_000;

export interface WorkerPoolOptions {
  /** Names the pool in the error a closed pool rejects with. */
  readonly name: string;
  readonly entry: URL;
  readonly maxWorkers: number;
  /** Deadline of one job in a ready worker. */
  readonly timeoutMs: number;
  /** Handed to every worker as its `workerData`. */
  readonly workerData?: unknown;
}
/** `worker_error`: the worker died, never started, or its handler threw. */
export type WorkerFailure = "timeout" | "worker_error";
export type WorkerOutcome<Reply> = { readonly reply: Reply } | { readonly failure: WorkerFailure };
export interface WorkerPool<Request, Reply> {
  /** Rejects with the signal's reason when `signal` aborts, and when the pool closes; any other failure is an outcome. */
  run(request: Request, signal?: AbortSignal): Promise<WorkerOutcome<Reply>>;
  /** Terminates every worker and rejects queued and running jobs; a later job starts fresh workers. */
  close(): Promise<void>;
}

interface Envelope<Request> {
  readonly id: number;
  readonly request: Request;
}
type WorkerMessage<Reply> = { readonly ready: true } | { readonly id: number; readonly reply: Reply } | { readonly id: number };

type Settled<Reply> = WorkerOutcome<Reply> | { readonly error: unknown };
interface Job<Request, Reply> extends Envelope<Request> {
  readonly settle: (result: Settled<Reply>) => void;
}
interface Slot<Request, Reply> {
  readonly worker: Worker;
  ready: boolean;
  job?: Job<Request, Reply>;
  timer?: ReturnType<typeof setTimeout>;
}

export function createWorkerPool<Request, Reply>(options: WorkerPoolOptions): WorkerPool<Request, Reply> {
  const slots = new Set<Slot<Request, Reply>>();
  const queue: Job<Request, Reply>[] = [];
  let nextId = 0;

  const setTimer = (slot: Slot<Request, Reply>, ms: number, onTime: () => void): void => {
    clearTimer(slot);
    slot.timer = setTimeout(onTime, ms);
    slot.timer.unref?.();
  };
  const clearTimer = (slot: Slot<Request, Reply>): void => {
    if (slot.timer !== undefined) clearTimeout(slot.timer);
    slot.timer = undefined;
  };
  const drop = (slot: Slot<Request, Reply>): void => {
    if (!slots.delete(slot)) return;
    clearTimer(slot);
    void slot.worker.terminate();
  };
  const finish = (slot: Slot<Request, Reply>, result: Settled<Reply>, keep: boolean): void => {
    const job = slot.job;
    slot.job = undefined;
    clearTimer(slot);
    if (!keep) drop(slot);
    job?.settle(result);
    pump();
  };
  const start = (slot: Slot<Request, Reply>, job: Job<Request, Reply>): void => {
    slot.job = job;
    if (!slot.ready) {
      setTimer(slot, WORKER_START_TIMEOUT_MS, () => finish(slot, { failure: "worker_error" }, false));
      return;
    }
    setTimer(slot, options.timeoutMs, () => finish(slot, { failure: "timeout" }, false));
    slot.worker.postMessage({ id: job.id, request: job.request } satisfies Envelope<Request>);
  };
  const idle = (slot: Slot<Request, Reply>): void => setTimer(slot, WORKER_IDLE_MS, () => drop(slot));
  const receive = (slot: Slot<Request, Reply>, message: WorkerMessage<Reply>): void => {
    if (!slots.has(slot)) return;
    if ("ready" in message) {
      slot.ready = true;
      if (slot.job !== undefined) start(slot, slot.job);
      else idle(slot);
      return;
    }
    if (message.id !== slot.job?.id) return;
    finish(slot, "reply" in message ? { reply: message.reply } : { failure: "worker_error" }, true);
  };
  const spawn = (): Slot<Request, Reply> => {
    const worker = new Worker(options.entry, { env: {}, workerData: options.workerData });
    const slot: Slot<Request, Reply> = { worker, ready: false };
    const failed = (): void => {
      if (!slots.has(slot)) return; // terminated on purpose
      if (slot.job === undefined) drop(slot);
      else finish(slot, { failure: "worker_error" }, false);
    };
    worker.on("message", (message: WorkerMessage<Reply>) => receive(slot, message));
    worker.on("error", failed);
    worker.on("exit", failed);
    worker.unref();
    slots.add(slot);
    return slot;
  };
  const pump = (): void => {
    while (queue.length > 0) {
      let slot = [...slots].find((candidate) => candidate.job === undefined);
      if (slot === undefined) {
        if (slots.size >= options.maxWorkers) return;
        slot = spawn();
      }
      const job = queue.shift();
      if (job !== undefined) start(slot, job);
    }
    for (const slot of slots) if (slot.job === undefined && slot.ready && slot.timer === undefined) idle(slot);
  };
  const cancel = (job: Job<Request, Reply>, error: unknown): void => {
    const queued = queue.indexOf(job);
    if (queued !== -1) {
      queue.splice(queued, 1);
      job.settle({ error });
      return;
    }
    const slot = [...slots].find((candidate) => candidate.job === job);
    if (slot !== undefined) finish(slot, { error }, false);
  };

  return {
    async run(request, signal) {
      signal?.throwIfAborted();
      const settled = await new Promise<Settled<Reply>>((resolve) => {
        const onAbort = (): void => cancel(job, signal?.reason);
        const job: Job<Request, Reply> = {
          id: ++nextId,
          request,
          settle: (result) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
          },
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(job);
        pump();
      });
      if ("error" in settled) throw settled.error;
      return settled;
    },
    async close() {
      const error = new Error(`${options.name} closed`);
      for (const job of queue.splice(0)) job.settle({ error });
      for (const slot of [...slots]) {
        const job = slot.job;
        slot.job = undefined;
        drop(slot);
        job?.settle({ error });
      }
    },
  };
}

/** The worker side: call it once the libraries are imported. A handler that throws sends back no detail. */
export function serveWorker<Request, Reply>(handle: (request: Request) => Reply | Promise<Reply>): void {
  const port = parentPort;
  if (port === null) return;
  port.on("message", async ({ id, request }: Envelope<Request>) => {
    let message: WorkerMessage<Reply>;
    try {
      message = { id, reply: await handle(request) };
    } catch {
      // Nothing from the page crosses back in an error.
      message = { id };
    }
    port.postMessage(message);
  });
  port.postMessage({ ready: true } satisfies WorkerMessage<Reply>);
}

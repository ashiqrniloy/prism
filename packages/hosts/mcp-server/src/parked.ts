import { randomUUID } from "node:crypto";
import type { ElicitForm, ElicitResponse } from "@arnilo/prism-hosts/kit";

/** `setTimeout` fires at once above this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A run's end: its value, or what it threw. */
export type RunEnd<T> = { readonly value: T } | { readonly error: unknown };

interface Question {
  readonly form: ElicitForm;
  /** Set once an `input_required` result carried it; only then can a follow-up answer it. */
  sent: boolean;
  resolve(response: ElicitResponse): void;
  reject(error: Error): void;
}

/** One agent run that can outlive the `tools/call` that started it. */
export interface ParkableRun<T> {
  /** The transport session key whose Prism handle the run uses. */
  readonly key: string;
  readonly end: Promise<RunEnd<T>>;
  abort(reason: unknown): void;
  /** Abort the run when `signal` aborts, until the returned function is called. */
  attach(signal: AbortSignal): () => void;
  /** Ask the client on the next `input_required` round; rejects when the run cannot be parked or ends first. */
  ask(form: ElicitForm): Promise<ElicitResponse>;
  /** The run's end, or `undefined` once a question waits for the client. */
  next(): Promise<RunEnd<T> | undefined>;
}

export interface ParkedRuns<T> {
  start(key: string, work: (signal: AbortSignal, run: ParkableRun<T>) => Promise<T>): ParkableRun<T>;
  /** Hold `run` under a new single-use id until `take` or the TTL. */
  park(run: ParkableRun<T>): { readonly id: string; readonly questions: ReadonlyMap<string, ElicitForm> };
  /** Remove the parked run and answer the questions its last round carried. `undefined`: not held here. */
  take(id: string, answer: (questionId: string) => ElicitResponse): ParkableRun<T> | undefined;
  /** Whether a parked run uses this session key. */
  holds(key: string): boolean;
  /** Abort every parked run: no follow-up can reach it any more. */
  abortAll(reason: unknown): void;
}

/**
 * The runs waiting in this process for a client's answer to a package question. At most `maxParked` runs wait at
 * once (a further question is refused, and a waiting run is never evicted for it); each has one timer while parked.
 * `onExpire` runs after an expired run has ended.
 */
export function createParkedRuns<T>(options: {
  readonly maxParked: number;
  readonly ttlMs: number;
  onExpire(key: string): Promise<void>;
}): ParkedRuns<T> {
  const questionsOf = new WeakMap<ParkableRun<T>, Map<string, Question>>();
  /** Runs that hold a slot: parked, or about to be because a question waits. */
  const waiting = new Set<ParkableRun<T>>();
  const parked = new Map<string, { readonly run: ParkableRun<T>; readonly timer: ReturnType<typeof setTimeout> }>();
  const pendingOf = (run: ParkableRun<T>) => questionsOf.get(run) as Map<string, Question>;
  const refuse = (run: ParkableRun<T>) => {
    for (const question of pendingOf(run).values()) question.reject(new Error("the run no longer waits for an answer"));
    pendingOf(run).clear();
  };

  function drop(id: string): ParkableRun<T> | undefined {
    const entry = parked.get(id);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    parked.delete(id);
    return entry.run;
  }

  function stop(id: string, reason: unknown): ParkableRun<T> | undefined {
    const run = drop(id);
    if (!run) return undefined;
    // The package's question is answered (`unavailable`) before the abort, so it never waits for an aborted run.
    refuse(run);
    waiting.delete(run);
    run.abort(reason);
    return run;
  }

  return {
    start(key, work) {
      const controller = new AbortController();
      const questions = new Map<string, Question>();
      let ended: RunEnd<T> | undefined;
      let wake: (() => void) | undefined;
      let finish!: (end: RunEnd<T>) => void;
      const run: ParkableRun<T> = {
        key,
        end: new Promise((resolve) => {
          finish = resolve;
        }),
        abort: (reason) => controller.abort(reason),
        attach(signal) {
          const abort = () => controller.abort(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
          return () => signal.removeEventListener("abort", abort);
        },
        ask(form) {
          if (ended || controller.signal.aborted) return Promise.reject(new Error("the run has ended"));
          if (!waiting.has(run) && waiting.size >= options.maxParked) return Promise.reject(new Error("too many parked runs"));
          waiting.add(run);
          return new Promise((resolve, reject) => {
            questions.set(randomUUID(), { form, sent: false, resolve, reject });
            wake?.();
          });
        },
        async next() {
          if (!ended && questions.size === 0) {
            const asked = new Promise<void>((resolve) => {
              wake = resolve;
            });
            await Promise.race([run.end, asked]);
            wake = undefined;
          }
          return ended;
        },
      };
      questionsOf.set(run, questions);
      const settle = (end: RunEnd<T>) => {
        ended = end;
        refuse(run);
        // A run that ended while parked keeps its slot until its follow-up collects the end, or the TTL.
        if (![...parked.values()].some((entry) => entry.run === run)) waiting.delete(run);
        finish(end);
      };
      work(controller.signal, run).then(
        (value) => settle({ value }),
        (error: unknown) => settle({ error }),
      );
      return run;
    },
    park(run) {
      const id = randomUUID();
      const timer = setTimeout(
        () => {
          const reason = Object.assign(new Error("elicitation timed out"), {
            code: "elicitation_timeout",
            name: "ElicitationTimeoutError",
          });
          if (stop(id, reason)) void run.end.then(() => options.onExpire(run.key));
        },
        Math.min(options.ttlMs, MAX_TIMER_MS),
      );
      timer.unref?.();
      parked.set(id, { run, timer });
      const questions = new Map<string, ElicitForm>();
      for (const [questionId, question] of pendingOf(run)) {
        question.sent = true;
        questions.set(questionId, question.form);
      }
      return { id, questions };
    },
    take(id, answer) {
      const run = drop(id);
      if (!run) return undefined;
      const questions = pendingOf(run);
      for (const [questionId, question] of [...questions]) {
        if (!question.sent) continue;
        questions.delete(questionId);
        question.resolve(answer(questionId));
      }
      // A question asked while the run was parked still waits: it goes out with the next round.
      if (questions.size === 0) waiting.delete(run);
      return run;
    },
    holds: (key) => [...parked.values()].some((entry) => entry.run.key === key),
    abortAll(reason) {
      for (const id of [...parked.keys()]) stop(id, reason);
    },
  };
}

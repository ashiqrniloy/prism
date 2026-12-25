import type { EmbeddingsProvider } from "@arnilo/prism";
import { raceAbort } from "@arnilo/prism/net";
import { createHashEmbedder } from "@arnilo/prism-memory-system/core";

/** An embeddings provider whose calls wait on `open()`, with the peak number of calls in flight. An abort ends a waiting call. */
export function gatedEmbeddings() {
  const embedder = createHashEmbedder({ dimensions: 8, id: "fake-embeddings" });
  let release: () => void = () => {};
  let gate: Promise<void> = Promise.resolve();
  let held: (inputs: readonly string[]) => boolean = () => true;
  let calls = 0;
  let active = 0;
  let peak = 0;
  let firstCall: () => void = () => {};
  const called = new Promise<void>((resolve) => {
    firstCall = resolve;
  });
  const provider: EmbeddingsProvider = {
    id: "fake-embeddings",
    async embedMany({ inputs, signal }) {
      calls += 1;
      active += 1;
      peak = Math.max(peak, active);
      firstCall();
      try {
        if (held(inputs)) await raceAbort(gate, signal);
        const vectors = await embedder.embed([...inputs]);
        return { vectors, usage: {}, dimensions: embedder.dimensions };
      } finally {
        active -= 1;
      }
    },
  };
  return {
    provider,
    calls: () => calls,
    active: () => active,
    peak: () => peak,
    called,
    /** Holds every later call, or only those `holds` accepts, until `open()`. */
    close: (holds: (inputs: readonly string[]) => boolean = () => true) => {
      held = holds;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    open: () => release(),
  };
}

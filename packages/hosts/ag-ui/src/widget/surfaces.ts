import type { AGUIEvent } from "@ag-ui/core";
import { type CreateA2UiRendererOptions, createA2UiRenderer, type Dom, readA2UiBatch } from "../renderer/index.js";

export interface RunSurfaces {
  push(event: AGUIEvent): void;
}

/** The A2UI surfaces of one run, painted by the reference renderer. `place` puts a new surface into the message list. */
export function createRunSurfaces(doc: Document, place: () => HTMLElement, onAction: CreateA2UiRendererOptions["onAction"]): RunSurfaces {
  const queue: AGUIEvent[] = [];
  const placed = new Set<string>();
  let wake: (() => void) | undefined;
  async function* stream(): AsyncGenerator<AGUIEvent> {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) yield next;
      else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  }
  const renderer = createA2UiRenderer({ stream: stream(), dom: doc as unknown as Dom, onAction });
  return {
    push(event) {
      queue.push(event);
      wake?.();
      for (const op of readA2UiBatch(event)?.ops ?? []) {
        const id = (op as { createSurface?: { surfaceId?: unknown } } | null)?.createSurface?.surfaceId;
        if (typeof id !== "string" || placed.has(id)) continue;
        placed.add(id);
        const slot = place();
        void renderer.surface(id).then((node) => slot.appendChild(node as unknown as Node));
      }
    },
  };
}

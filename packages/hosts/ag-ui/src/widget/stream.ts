import type { AGUIEvent } from "@ag-ui/core";
import { ignore } from "@arnilo/prism/util";

/** The events of one server-sent stream, grouped by network chunk. */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<readonly AGUIEvent[]> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const frames = (rest + decoder.decode(value, { stream: !done })).split(/\r?\n\r?\n/);
      rest = frames.pop() ?? "";
      const events = frames.flatMap(frameEvent);
      if (events.length > 0) yield events;
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(ignore("the stream is already over"));
  }
}

function frameEvent(frame: string): AGUIEvent[] {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5))
    .join("\n");
  return data.trim().length === 0 ? [] : [JSON.parse(data) as AGUIEvent];
}

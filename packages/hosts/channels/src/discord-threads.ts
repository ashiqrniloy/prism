// Plan 270 Task 3: Discord sends a thread's messages under the thread's own channel id and says nothing about
// its type, so the adapter reads the channel once and remembers the answer (a channel never becomes a thread).
import type { DiscordApi } from "./discord-wire.js";

/** `ANNOUNCEMENT_THREAD`, `PUBLIC_THREAD`, `PRIVATE_THREAD`. */
const THREAD_CHANNEL_TYPES: ReadonlySet<unknown> = new Set([10, 11, 12]);
const MAX_KNOWN_CHANNELS = 1_000;

/** Whether a channel is a thread: one `GET /channels/<id>` per channel, shared by concurrent callers. A failure is not remembered. */
export function createThreadLookup(api: DiscordApi, signal: () => AbortSignal): (channel: string) => Promise<boolean> {
  const known = new Map<string, Promise<boolean>>();
  return (channel) => {
    const existing = known.get(channel);
    if (existing !== undefined) return existing;
    if (known.size >= MAX_KNOWN_CHANNELS) known.delete(known.keys().next().value as string);
    const lookup = api.call("GET", `/channels/${channel}`, undefined, signal()).then((found) => THREAD_CHANNEL_TYPES.has(found.type));
    known.set(channel, lookup);
    lookup.catch(() => known.delete(channel));
    return lookup;
  };
}

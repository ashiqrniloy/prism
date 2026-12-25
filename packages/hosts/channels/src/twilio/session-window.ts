// WhatsApp takes a free-form message only within 24 hours of the person's last message. The time of that message must
// outlive the process, or a notice after a restart would be billed and then dropped.
import { createHash } from "node:crypto";
import { asRecord, ignore } from "@arnilo/prism/util";
import type { CheckpointStore } from "../checkpoint-contract.js";

/** Not a journal namespace: a retention sweep would close windows that are still open. */
const NAMESPACE = "prism.channels.v1.twilio-window";
const WINDOW_MS = 24 * 60 * 60_000;
/** A stored time this recent is not written again, so a lively chat costs one write a minute. It can only close a window early. */
const REWRITE_MS = 60_000;
/** Conversations kept in memory; older ones are read back from the store. */
const MAX_CACHED = 1_000;

export interface TwilioWindows {
  /** Notes an inbound message in memory. */
  remember(conversationId: string): void;
  /** Writes the noted time. Best effort: the next message tries again. */
  save(conversationId: string): Promise<void>;
  isOpen(conversationId: string): Promise<boolean>;
}

export function createTwilioWindows(connectionId: string, checkpoints: CheckpointStore): TwilioWindows {
  const lastInbound = new Map<string, number>();

  function put(id: string, at: number): void {
    lastInbound.delete(id);
    lastInbound.set(id, at);
    const oldest = lastInbound.keys().next();
    if (lastInbound.size > MAX_CACHED && oldest.done !== true) lastInbound.delete(oldest.value);
  }

  const keyOf = (id: string) => ({
    namespace: NAMESPACE,
    key: `w1:${createHash("sha256").update(`${connectionId}\u0000${id}`).digest("hex")}`,
  });

  async function load(id: string): Promise<{ readonly version: number; readonly at: number }> {
    const stored = await checkpoints.loadCheckpoint(keyOf(id));
    const at = asRecord(stored?.value)?.lastInboundAt;
    return { version: stored?.version ?? 0, at: typeof at === "number" ? at : 0 };
  }

  return {
    remember: (id) => put(id, Date.now()),
    async save(id) {
      const at = lastInbound.get(id);
      if (at === undefined) return;
      try {
        const stored = await load(id);
        if (at - stored.at < REWRITE_MS) return;
        await checkpoints.saveCheckpoint({
          ...keyOf(id),
          category: "channel-window",
          expectedVersion: stored.version,
          version: stored.version + 1,
          value: { lastInboundAt: at },
        });
      } catch (error) {
        ignore("the journal uses the same store and reports its failures; the next message saves again")(error);
      }
    },
    async isOpen(id) {
      const isRecent = (at: number) => Date.now() - at < WINDOW_MS;
      if (isRecent(lastInbound.get(id) ?? 0)) return true;
      // Another process may have received a later message.
      const stored = await load(id).catch(ignore("an unreadable time counts as a closed window"));
      return stored !== undefined && isRecent(stored.at);
    },
  };
}

// Where each conversation is answered: the address, the subject and the ids the reply headers name. A conversation id
// is a digest, so without this record nothing can be sent. It has to outlive the process.
import { createHash } from "node:crypto";
import { asRecord, ignore } from "@arnilo/prism/util";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { isEmailAddress } from "./address.js";

/** Not a journal namespace: retention sweeps would delete records that bound conversations still need. */
const NAMESPACE = "prism.channels.v1.email-thread";
/** Records kept in memory; older ones are read back from the store. */
const MAX_CACHED_THREADS = 1_000;

export interface EmailThread {
  /** The sender, and the only recipient of a reply. */
  readonly to: string;
  readonly subject: string;
  /** Message ids with their angle brackets, the thread's first one first; the last is the mail being answered. */
  readonly ids: readonly string[];
}

export interface EmailThreads {
  /** Keeps the thread of a mail in memory, for replies to that mail and to its conversation. */
  remember(externalConversationId: string, eventId: string, thread: EmailThread): void;
  /** Writes a remembered thread. Best effort: the next mail writes again. */
  save(externalConversationId: string): Promise<void>;
  find(externalConversationId: string, eventId: string | undefined): Promise<EmailThread | undefined>;
}

export function createEmailThreads(connectionId: string, checkpoints: CheckpointStore): EmailThreads {
  const cache = new Map<string, EmailThread>();

  function put(id: string, thread: EmailThread): void {
    cache.delete(id);
    cache.set(id, thread);
    const oldest = cache.keys().next();
    if (cache.size > MAX_CACHED_THREADS && oldest.done !== true) cache.delete(oldest.value);
  }

  const keyOf = (id: string) => ({
    namespace: NAMESPACE,
    key: `t1:${createHash("sha256").update(`${connectionId}\u0000${id}`).digest("hex")}`,
  });

  return {
    remember(id, eventId, thread) {
      put(id, thread);
      put(`${id} ${eventId}`, thread);
    },
    async save(id) {
      const thread = cache.get(id);
      if (thread === undefined) return;
      try {
        const version = (await checkpoints.loadCheckpoint(keyOf(id)))?.version ?? 0;
        await checkpoints.saveCheckpoint({
          ...keyOf(id),
          category: "channel-address",
          expectedVersion: version,
          version: version + 1,
          value: { to: thread.to, subject: thread.subject, ids: [...thread.ids] },
        });
      } catch (error) {
        ignore("the journal uses the same store and reports its failures; the next mail saves again")(error);
      }
    },
    async find(id, eventId) {
      const known = cache.get(`${id} ${eventId}`) ?? cache.get(id);
      if (known !== undefined) return known;
      const value = asRecord((await checkpoints.loadCheckpoint(keyOf(id)))?.value);
      if (!isEmailAddress(value?.to) || typeof value.subject !== "string" || !Array.isArray(value.ids)) return undefined;
      const thread = { to: value.to, subject: value.subject, ids: value.ids.filter((entry) => typeof entry === "string") };
      put(id, thread);
      return thread;
    },
  };
}

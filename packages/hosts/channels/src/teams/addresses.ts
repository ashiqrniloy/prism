// Plan 270 Task 7: where each conversation is reached. Teams has no fixed API host: a reply goes to the `serviceUrl`
// a verified activity named, and a conversation id can be longer than an event id. Both must outlive the process.
import { createHash } from "node:crypto";
import { asRecord, ignore } from "@arnilo/prism/util";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { validServiceUrl } from "./activity.js";

/** Not a journal namespace: retention sweeps would delete addresses that bound conversations still need. */
const NAMESPACE = "prism.channels.v1.teams-address";
/** Addresses kept in memory; older ones are read back from the store. */
const MAX_CACHED_ADDRESSES = 1_000;

export interface TeamsAddress {
  readonly serviceUrl: string;
  readonly conversationId: string;
}

export interface TeamsAddresses {
  /** Keeps a vouched address in memory. */
  remember(externalConversationId: string, address: TeamsAddress): void;
  /** Writes a remembered address, once per change. Best effort: the next message tries again. */
  save(externalConversationId: string): Promise<void>;
  find(externalConversationId: string): Promise<TeamsAddress | undefined>;
}

export function createTeamsAddresses(connectionId: string, checkpoints: CheckpointStore): TeamsAddresses {
  const cache = new Map<string, { readonly address: TeamsAddress; saved: boolean }>();

  function same(a: TeamsAddress | undefined, b: TeamsAddress): boolean {
    return a?.serviceUrl === b.serviceUrl && a.conversationId === b.conversationId;
  }

  function put(id: string, address: TeamsAddress, saved: boolean): void {
    cache.delete(id);
    cache.set(id, { address, saved });
    const oldest = cache.keys().next();
    if (cache.size > MAX_CACHED_ADDRESSES && oldest.done !== true) cache.delete(oldest.value);
  }

  const keyOf = (id: string) => ({
    namespace: NAMESPACE,
    key: `a1:${createHash("sha256").update(`${connectionId}\u0000${id}`).digest("hex")}`,
  });

  async function load(id: string) {
    const stored = await checkpoints.loadCheckpoint(keyOf(id));
    const value = asRecord(stored?.value);
    const address =
      validServiceUrl(value?.serviceUrl) && typeof value.conversationId === "string"
        ? { serviceUrl: value.serviceUrl, conversationId: value.conversationId }
        : undefined;
    return { version: stored?.version ?? 0, address };
  }

  return {
    remember(id, address) {
      const known = cache.get(id);
      put(id, address, known?.saved === true && same(known.address, address));
    },
    async save(id) {
      const entry = cache.get(id);
      if (entry === undefined || entry.saved) return;
      try {
        const { version, address } = await load(id);
        if (!same(address, entry.address)) {
          await checkpoints.saveCheckpoint({
            ...keyOf(id),
            category: "channel-address",
            expectedVersion: version,
            version: version + 1,
            value: { ...entry.address },
          });
        }
        entry.saved = true;
      } catch (error) {
        ignore("the journal uses the same store and reports its failures; the next message saves again")(error);
      }
    },
    async find(id) {
      const known = cache.get(id);
      if (known !== undefined) return known.address;
      const { address } = await load(id);
      if (address !== undefined) put(id, address, true);
      return address;
    },
  };
}

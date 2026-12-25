// Twilio accepts a message first and reports later that it did not arrive. The reply journal is what the host reads to
// find such replies, so the report is written there.
import type { CheckpointStore } from "../checkpoint-contract.js";
import { createChannelDeliveryJournal } from "../delivery.js";
import { CHANNEL_JOURNAL_NAMESPACES } from "../state.js";
import type { ChannelReplyRecord } from "../types.js";
import type { TwilioFailure } from "./webhook.js";

const PAGE = 100;
/** Twilio drops a queued message after at most 10 hours; older replies are not searched. */
const SEARCH_BACK_MS = 48 * 60 * 60_000;

/** A reply of several messages keeps every message id, so a report about any of them finds it. */
export function joinMessageSids(sids: readonly string[]): string {
  return sids.join(",");
}

/**
 * Marks the reply that `failure` is about `delivery_failed`, so `listUnresolved` lists it and `reconcile` can send it
 * again. A reply in any other state than `delivered` is left as it is. `false` when no reply holds the message id yet: the report can arrive before the send is journaled.
 */
export async function markReplyFailed(
  checkpoints: CheckpointStore,
  connectionId: string,
  maxJournalRecordBytes: number,
  failure: TwilioFailure,
): Promise<boolean> {
  const oldest = Date.now() - SEARCH_BACK_MS;
  let cursor: string | undefined;
  do {
    const page = await checkpoints.listCheckpoints({
      namespace: CHANNEL_JOURNAL_NAMESPACES.reply,
      keyPrefix: `r1:${connectionId}:`,
      order: "desc",
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const item of page.items) {
      if (Date.parse(item.updatedAt) < oldest) return false;
      const record = item.value as ChannelReplyRecord;
      if (record.connectionId !== connectionId || record.messageId?.split(",").includes(failure.messageSid) !== true) continue;
      // After a resend whose outcome is unknown, the record still holds the first attempt's ids: that is not a known failure.
      if (record.state !== "delivered") return true;
      const { tenantId, accountId, userId } = item;
      const saved = await createChannelDeliveryJournal({ checkpoints, maxJournalRecordBytes }).mark(
        { ownership: { tenantId, accountId, userId }, connectionId, operationId: record.operationId },
        { ...record, state: "delivery_failed", reason: failure.reason, updatedAt: new Date().toISOString() },
        item.version,
        item.fencingToken,
      );
      return saved !== null;
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return false;
}

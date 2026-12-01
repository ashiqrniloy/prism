import type { MemoryVectorRecord } from "@arnilo/prism-memory-system/core";
import type { MarkdownNoteReview } from "@arnilo/prism-memory-system/core/fabric";
import { parseMemoryNoteMetadata } from "./types.js";

/**
 * I8 for a hand edit (plan 219 Task 1): an edit that changes a stored episode's narrative, kind or episode fields is
 * rejected, so the indexed episode stays as written and `log.md` says why. Lifecycle fields (status) may still change.
 */
export function reviewEpisodeEdit(parsed: MemoryVectorRecord, previous: MemoryVectorRecord | undefined): MarkdownNoteReview | undefined {
  const before = previous === undefined ? undefined : parseMemoryNoteMetadata(previous.metadata);
  if (previous === undefined || before?.kind !== "episode") return undefined;
  const after = parseMemoryNoteMetadata(parsed.metadata);
  if (parsed.text === previous.text && after?.kind === "episode" && JSON.stringify(after.episode) === JSON.stringify(before.episode))
    return undefined;
  return {
    reject: {
      verb: "episode_immutable",
      note: "an episode is never edited; archive or forget it, or write a correcting episode with episode.corrects",
    },
  };
}

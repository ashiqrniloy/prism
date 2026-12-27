/** Going on past a note whose stored text is damaged, where the text is not what the caller came for. */
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";

/** True for the error that names a note whose stored text is damaged. */
export function isUnreadableNote(error: unknown): boolean {
  return error instanceof MemoryValidationError && error.code === "packed_text_corrupt";
}

/** The records of `ids` that can be read: one damaged text does not hide the others. */
export async function readableRecords<T>(
  ids: readonly string[],
  read: (ids: readonly string[]) => Promise<readonly T[]>,
): Promise<readonly T[]> {
  try {
    return await read(ids);
  } catch (error) {
    if (!isUnreadableNote(error)) throw error;
  }
  const records: T[] = [];
  if (ids.length > 1) for (const id of ids) records.push(...(await readableRecords([id], read)));
  return records;
}

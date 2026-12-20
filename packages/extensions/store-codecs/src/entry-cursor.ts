// The `(sort value, id)` keyset cursor every SQL page emits. Internal: the row mappers and the query builders
// re-export it under their own names.

export function encodeKeysetCursor(timestamp: string, id: string): string {
  return `${timestamp}\u0000${id}`;
}

export function decodeKeysetCursor(cursor: string): { timestamp: string; id: string } {
  const split = cursor.indexOf("\u0000");
  if (split <= 0 || split === cursor.length - 1 || cursor.indexOf("\u0000", split + 1) !== -1) {
    throw new Error("Invalid entry pagination cursor");
  }
  return { timestamp: cursor.slice(0, split), id: cursor.slice(split + 1) };
}

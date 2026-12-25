/** Calls the approval gate and the audit recorder remember at once; the oldest is forgotten past it. */
export const MAX_TRACKED_CALLS = 1024;

/** A call's key in the per-package maps: call ids are unique only within their session. */
export function callKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\0${toolCallId}`;
}

/** Set `key` as the newest entry and forget the oldest ones past {@link MAX_TRACKED_CALLS}. */
export function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= MAX_TRACKED_CALLS) return;
    map.delete(oldest);
  }
}

/** Forget every call of one session. */
export function forgetSession(map: Map<string, unknown>, sessionId: string): void {
  const prefix = callKey(sessionId, "");
  for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
}

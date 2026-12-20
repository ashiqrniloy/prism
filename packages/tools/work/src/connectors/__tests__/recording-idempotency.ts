import { createMemoryIdempotencyStore } from "../idempotency.js";
import type { IdempotencyStore } from "../types.js";

/** A memory idempotency store that remembers every key a call claimed (the draft-revision keys). */
export function createRecordingIdempotencyStore(): IdempotencyStore & { readonly keys: string[] } {
  const store = createMemoryIdempotencyStore();
  const keys: string[] = [];
  return {
    ...store,
    keys,
    begin(input) {
      keys.push(input.key);
      return store.begin(input);
    },
  };
}

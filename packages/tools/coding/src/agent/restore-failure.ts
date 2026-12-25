/**
 * Undo steps after a failed operation, whose own failure must not vanish (plan 267 Task 6): a
 * restore that fails leaves the worktree or index changed, so the caller has to learn it.
 */

/** Runs every step even when one fails; the failures, combined, or `undefined` when all succeeded. */
export async function runRestores(steps: ReadonlyArray<() => Promise<unknown>>): Promise<unknown> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (failure) {
      failures.push(failure);
    }
  }
  if (failures.length === 0) return undefined;
  return failures.length === 1 ? failures[0] : new AggregateError(failures, "several restore steps failed");
}

/**
 * `error` with `restoreError` attached as its `cause` (beside any cause it already had), so the
 * thrown error keeps its type and code and still says the restore failed. A non-`Error` thrown
 * value is wrapped. With no `restoreError`, `error` unchanged.
 */
export function withRestoreFailure(error: unknown, restoreError: unknown): unknown {
  if (restoreError === undefined) return error;
  if (error instanceof Error) {
    error.cause =
      error.cause === undefined
        ? restoreError
        : new AggregateError([error.cause, restoreError], "the original cause, then a failed restore");
    return error;
  }
  return new AggregateError([error, restoreError], "the operation failed and its restore failed too");
}

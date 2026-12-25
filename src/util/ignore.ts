/**
 * A rejection handler that drops the error on purpose. `reason` is a short literal saying why
 * dropping is correct here (best-effort cleanup, an expected failure with a fallback, a promise
 * whose failure the caller already sees). It makes each swallow a greppable, named decision:
 *
 * ```ts
 * await rm(tempDir, { recursive: true, force: true }).catch(ignore("temp dir cleanup is best effort"));
 * try { await socket.close(); } catch (error) { ignore("socket may already be closed")(error); }
 * ```
 *
 * The handler returns `undefined`, so `.catch(ignore(…))` on a `Promise<T>` gives `Promise<T | undefined>`.
 */
export function ignore(reason: string): (error: unknown) => undefined {
  // The reason is for the reader and for grep; the handler is the same for every reason.
  void reason;
  return dropError;
}

function dropError(_error: unknown): undefined {
  return undefined;
}

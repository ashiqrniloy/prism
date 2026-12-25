import { MediaContentError, type SsrfPolicy } from "@arnilo/prism";
import { pinnedFetch, raceAbort } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { RemoteSecretError } from "./types.js";

export interface JsonRequestOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly allowLoopback?: boolean;
  readonly allowedCidrs?: readonly string[];
}

/** Runs one step under the caller's signal and its own timeout, and turns a timeout into a fixed reason. */
export async function withStepTimeout<T>(signal: AbortSignal, timeoutMs: number, step: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  const bounded = AbortSignal.any([signal, timeout]);
  try {
    return await raceAbort(step(bounded), bounded);
  } catch (error) {
    if (timeout.aborted && !signal.aborted) throw new RemoteSecretError("no answer within the timeout");
    throw error;
  }
}

/**
 * One JSON request to exactly `url`'s host through the kernel's pinned fetch. The body of an error answer
 * is dropped unread, and every failure becomes a fixed reason: a header, an address or a JSON parser
 * message could carry a token or a piece of the secret.
 */
export async function requestJson(
  url: URL,
  init: { readonly method?: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string },
  options: JsonRequestOptions,
): Promise<{ readonly status: number; readonly body?: unknown }> {
  const ssrf: SsrfPolicy = {
    allowedHostnames: [url.hostname],
    ...(options.allowedCidrs !== undefined ? { allowedCidrs: options.allowedCidrs } : {}),
  };
  try {
    return await withStepTimeout(options.signal, options.timeoutMs, async (signal) => {
      const response = await pinnedFetch(
        url,
        { ...init, signal },
        { ssrf, allowLoopback: options.allowLoopback === true, maxResponseBytes: options.maxResponseBytes },
      );
      if (!response.ok) {
        response.body?.cancel().catch(ignore("the answer is already refused"));
        return { status: response.status };
      }
      return { status: response.status, body: (await response.json()) as unknown };
    });
  } catch (error) {
    options.signal.throwIfAborted();
    if (error instanceof RemoteSecretError) throw error;
    if (error instanceof MediaContentError && (error.code === "ssrf_denied" || error.code === "redirect")) {
      throw new RemoteSecretError("the request was refused: private address, redirect, or answer too large");
    }
    throw new RemoteSecretError(error instanceof SyntaxError ? "the answer is not JSON" : "the request failed without an HTTP answer");
  }
}

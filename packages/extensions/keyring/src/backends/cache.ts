import type { Secret } from "@arnilo/prism";
import { raceAbort } from "@arnilo/prism/net";
import { REMOTE_FAILURE_CACHE_MS, REMOTE_NOTE_INTERVAL_MS } from "../limits.js";
import { RemoteSecretError, type SecretBackend, type SecretLocation } from "./types.js";

export interface RemoteSecretEntry {
  readonly backend: string;
  readonly location: SecretLocation;
  /** Absent when setup refused the name: it stays reserved and answers `undefined`. */
  readonly source?: SecretBackend;
}

export interface RemoteSecrets {
  has(name: string): boolean;
  /** Never rejects for a backend failure; rejects only with the caller's own abort reason. */
  read(name: string, signal?: AbortSignal): Promise<Secret | undefined>;
  dispose(): void;
}

interface Cached {
  readonly secret: Secret | undefined;
  readonly until: number;
}

export interface RemoteSecretsOptions {
  readonly entries: ReadonlyMap<string, RemoteSecretEntry>;
  readonly cacheMs: number;
  readonly note: (message: string) => void;
  /** Milliseconds from a monotonic clock. */
  readonly now?: () => number;
}

/**
 * The names a host mapped to a remote secret manager. Reads of one name share one request, which runs
 * on this object's own signal: a caller that gives up does not cancel it for the others. A failure is
 * remembered for {@link REMOTE_FAILURE_CACHE_MS}, so a dead backend does not slow down every call.
 */
export function createRemoteSecrets(options: RemoteSecretsOptions): RemoteSecrets {
  const { entries, cacheMs, note } = options;
  const now = options.now ?? (() => performance.now());
  const closed = new AbortController();
  const cached = new Map<string, Cached>();
  const pending = new Map<string, Promise<Secret | undefined>>();
  const notedAt = new Map<string, number>();
  const notedBackends = new Set<string>();

  function noteFailure(name: string, backend: string, error: unknown): void {
    if (closed.signal.aborted) return;
    const failure = error instanceof RemoteSecretError ? error : new RemoteSecretError("the backend failed");
    if (failure.permanent) {
      if (notedBackends.has(backend)) return;
      notedBackends.add(backend);
      note(`credentials-keyring: remote backend "${backend}" is unavailable (${failure.reason}); its keyring: refs answer undefined`);
      return;
    }
    const last = notedAt.get(name);
    if (last !== undefined && now() - last < REMOTE_NOTE_INTERVAL_MS) return;
    notedAt.set(name, now());
    note(
      `credentials-keyring: remote secret "${name}" could not be read from backend "${backend}" (${failure.reason}); it answers undefined`,
    );
  }

  async function load(name: string, entry: RemoteSecretEntry, source: SecretBackend): Promise<Secret | undefined> {
    let secret: Secret | undefined;
    try {
      const value = await source.read(entry.location, closed.signal);
      secret = { type: "api_key", value, metadata: { source: entry.backend } };
    } catch (error) {
      noteFailure(name, entry.backend, error);
    }
    if (closed.signal.aborted) return undefined;
    cached.set(name, { secret, until: now() + (secret === undefined ? REMOTE_FAILURE_CACHE_MS : cacheMs) });
    return secret;
  }

  return {
    has: (name) => entries.has(name),
    async read(name, signal) {
      signal?.throwIfAborted();
      const entry = entries.get(name);
      if (!entry?.source || closed.signal.aborted) return undefined;
      const hit = cached.get(name);
      if (hit && now() < hit.until) return hit.secret;
      let request = pending.get(name);
      if (!request) {
        request = load(name, entry, entry.source).finally(() => pending.delete(name));
        pending.set(name, request);
      }
      return raceAbort(request, signal);
    },
    dispose() {
      closed.abort();
      cached.clear();
      for (const source of new Set([...entries.values()].map((entry) => entry.source))) source?.dispose?.();
    },
  };
}

import type { CredentialRecord, CredentialRequest, OAuthCredentials, Secret } from "@arnilo/prism";
import type { CredentialVault } from "./types.js";
import {
  createEmptyVault,
  deleteCredentialEntry,
  deleteOAuthEntry,
  getCredentialEntry,
  getOAuthEntry,
  listOAuthEntries,
  upsertCredentialEntry,
  upsertOAuthEntry,
  vaultToCredentialRecords,
} from "./vault.js";

/** `T` for the synchronous file store, `Promise<T>` for the encrypted store. */
type Out<T, Async extends boolean> = Async extends true ? Promise<T> : T;
type MaybePromise<T> = T | Promise<T>;

/**
 * What a vault-backed store does with its file. Each function returns a promise when `Async` is
 * `true`, a plain value when it is `false`.
 */
export interface VaultBackend<Async extends boolean> {
  readonly path: string;
  /** The identity of the file's current contents (`fileStamp`); `undefined` when it does not exist. */
  stamp(): Out<string | undefined, Async>;
  /** Reads and decodes the file; `undefined` when it does not exist. */
  load(): Out<CredentialVault | undefined, Async>;
  /** Encodes and writes `vault` atomically. */
  persist(vault: CredentialVault): Out<void, Async>;
  /** Runs `fn` holding the `<path>.lock` file. */
  lock<T>(fn: () => Out<T, Async>): Out<T, Async>;
  /** Runs `fn` after every earlier call on this handle settles (the identity for the synchronous store). */
  serialize<T>(fn: () => Out<T, Async>): Out<T, Async>;
}

export interface VaultStoreBody<Async extends boolean> {
  readonly path: string;
  resolve(request: CredentialRequest): Out<Secret | undefined, Async>;
  get(request: Pick<CredentialRequest, "name" | "provider">): Out<Secret | undefined, Async>;
  set(record: CredentialRecord): Out<void, Async>;
  delete(request: Pick<CredentialRequest, "name" | "provider">): Out<boolean, Async>;
  setOAuth(provider: string, credentials: OAuthCredentials, accountId?: string): Out<void, Async>;
  getOAuth(provider: string, accountId?: string): Out<OAuthCredentials | undefined, Async>;
  deleteOAuth(provider: string, accountId?: string): Out<boolean, Async>;
  list(): Out<CredentialRecord[], Async>;
  listOAuth(): Out<Array<{ provider: string; accountId?: string; credentials: OAuthCredentials }>, Async>;
  reload(): Out<void, Async>;
  flush(): Out<void, Async>;
}

function then<T, U>(value: MaybePromise<T>, fn: (resolved: T) => MaybePromise<U>): MaybePromise<U> {
  return value instanceof Promise ? value.then(fn) : fn(value);
}

function deleted(result: { vault: CredentialVault; deleted: boolean }): CredentialVault | undefined {
  return result.deleted ? result.vault : undefined;
}

/**
 * The one store body behind the encrypted and the plaintext file stores. It keeps the vault and the
 * stamp of the file contents it was read from or written as. Reads reload first when the file
 * changed (one `stat`). Writes run through `serialize`, each under the lock file: inside the lock
 * the body reloads if another handle or process changed the file, applies its mutation to that
 * vault, and persists.
 */
export function createVaultStoreBody<Async extends boolean>(backend: VaultBackend<Async>): VaultStoreBody<Async> {
  // The backend's `Out<T, Async>` is a `MaybePromise<T>`; the body works on that and casts once per method.
  const io = backend as unknown as {
    stamp(): MaybePromise<string | undefined>;
    load(): MaybePromise<CredentialVault | undefined>;
    persist(vault: CredentialVault): MaybePromise<void>;
    lock<T>(fn: () => MaybePromise<T>): MaybePromise<T>;
    serialize<T>(fn: () => MaybePromise<T>): MaybePromise<T>;
  };
  let vault = createEmptyVault();
  /** `undefined` before any read and while the file does not exist. */
  let stamp: string | undefined;

  const load = (): MaybePromise<void> => {
    // Stamp before reading: a write landing in between makes the next check reload again, never miss it.
    return then(io.stamp(), (nextStamp) =>
      then(io.load(), (loaded) => {
        vault = loaded ?? createEmptyVault();
        stamp = loaded ? nextStamp : undefined;
      }),
    );
  };

  const refresh = (): MaybePromise<void> => then(io.stamp(), (current) => (current !== stamp ? load() : undefined));

  const read = <T>(fn: (current: CredentialVault) => T): MaybePromise<T> => io.serialize(() => then(refresh(), () => fn(vault)));

  /** `mutate` returns the next vault, or `undefined` when there is nothing to write. */
  const write = (mutate: (current: CredentialVault) => CredentialVault | undefined): MaybePromise<boolean> =>
    io.serialize(() =>
      io.lock(() =>
        then(refresh(), () => {
          const next = mutate(vault);
          if (next === undefined) return false;
          return then(io.persist(next), () => {
            vault = next;
            return then(io.stamp(), (written) => {
              stamp = written;
              return true;
            });
          });
        }),
      ),
    );

  const done = (result: MaybePromise<boolean>): MaybePromise<void> => then(result, () => undefined);

  const body = {
    path: backend.path,
    resolve: (request: CredentialRequest) => read((current) => getCredentialEntry(current, request.name, request.provider)),
    get: (request: Pick<CredentialRequest, "name" | "provider">) =>
      read((current) => getCredentialEntry(current, request.name, request.provider)),
    set: (record: CredentialRecord) => done(write((current) => upsertCredentialEntry(current, record))),
    delete: (request: Pick<CredentialRequest, "name" | "provider">) =>
      write((current) => deleted(deleteCredentialEntry(current, request.name, request.provider))),
    setOAuth: (provider: string, credentials: OAuthCredentials, accountId?: string) =>
      done(write((current) => upsertOAuthEntry(current, provider, credentials, accountId))),
    getOAuth: (provider: string, accountId?: string) => read((current) => getOAuthEntry(current, provider, accountId)),
    deleteOAuth: (provider: string, accountId?: string) => write((current) => deleted(deleteOAuthEntry(current, provider, accountId))),
    list: () => read((current) => vaultToCredentialRecords(current)),
    listOAuth: () => read((current) => listOAuthEntries(current)),
    reload: () => io.serialize(load),
    flush: () => done(write((current) => current)),
  };
  return body as unknown as VaultStoreBody<Async>;
}

/** The unwrapped data keys of one store, in memory only. Nothing here touches the database or the key service itself. */

/** Keys one store keeps unwrapped at most. The oldest goes first; it is unwrapped again when it is needed. */
export const MAX_CACHED_DATA_KEYS = 10_000;

/** A row of the key table that can still be unwrapped. */
export interface WrappedDataKey {
  readonly keyId: string;
  /** `""` for rows without a tenant. */
  readonly tenantId: string;
  readonly wrappedDek: string;
}

/** Where the cache gets a key it does not have. */
export interface DataKeySource {
  /** The tenant's active key, created when the tenant has none. */
  active(tenantId: string): Promise<WrappedDataKey>;
  byId(keyId: string): Promise<WrappedDataKey>;
  /** The 32 key bytes in a buffer of the cache's own, which it overwrites with zeros later. */
  unwrap(key: WrappedDataKey): Promise<Buffer>;
}

interface CachedKey {
  readonly keyId: string;
  readonly tenantId: string;
  /** Wall-clock end. The timer alone would be late after the machine slept. */
  readonly until: number;
  /** Gone once the key is dropped. */
  dek: Buffer | undefined;
  timer?: ReturnType<typeof setTimeout>;
}

type KeyRef = { readonly tenantId: string } | { readonly keyId: string };

/**
 * Each key is unwrapped once per `ttlMs`, also when many callers need it at the same time. `until` counts from before the
 * key's row was read, so a key that another process rotated or destroyed is not used here for longer than `ttlMs`.
 */
export class DataKeyCache {
  readonly #ttlMs: number;
  readonly #source: DataKeySource;
  readonly #keys = new Map<string, CachedKey>();
  /** The key that encrypts for a tenant. The same objects as in `#keys`. */
  readonly #active = new Map<string, CachedKey>();
  readonly #loads = new Map<string, Promise<CachedKey>>();
  /** Counts evictions. A load that started before one must not put its key into the cache after it. */
  #epoch = 0;

  constructor(ttlMs: number, source: DataKeySource) {
    this.#ttlMs = ttlMs;
    this.#source = source;
  }

  /**
   * Calls `run` with the tenant's active key, or with the key of that id. `run` must be synchronous and must not keep
   * `dek`: a drop overwrites its bytes.
   */
  async use<T>(ref: KeyRef, run: (keyId: string, dek: Buffer) => T): Promise<T> {
    for (;;) {
      const key = this.#cached(ref) ?? (await this.#load(ref));
      // The key can be dropped between its load and this line. Zeros must never encrypt anything.
      if (key.dek) return run(key.keyId, key.dek);
    }
  }

  /** Overwrites and forgets the keys of one tenant, or every key. Loads that are running start again. */
  evict(tenantId?: string): void {
    this.#epoch += 1;
    for (const key of [...this.#keys.values()]) if (tenantId === undefined || key.tenantId === tenantId) this.#drop(key);
  }

  #cached(ref: KeyRef): CachedKey | undefined {
    const key = "keyId" in ref ? this.#keys.get(ref.keyId) : this.#active.get(ref.tenantId);
    if (key && Date.now() >= key.until) {
      this.#drop(key);
      return undefined;
    }
    return key;
  }

  #load(ref: KeyRef): Promise<CachedKey> {
    return "keyId" in ref
      ? this.#shared(`key:${ref.keyId}`, () => this.#fetch(() => this.#source.byId(ref.keyId)))
      : this.#shared(`active:${ref.tenantId}`, async () => {
          const key = await this.#fetch(() => this.#source.active(ref.tenantId));
          if (key.dek) this.#active.set(ref.tenantId, key);
          return key;
        });
  }

  async #fetch(read: () => Promise<WrappedDataKey>): Promise<CachedKey> {
    for (;;) {
      const epoch = this.#epoch;
      const until = Date.now() + this.#ttlMs;
      const wrapped = await read();
      if (epoch !== this.#epoch) continue;
      return this.#cached({ keyId: wrapped.keyId }) ?? this.#shared(`dek:${wrapped.keyId}`, () => this.#unwrap(wrapped, until, epoch));
    }
  }

  async #unwrap({ keyId, tenantId, ...rest }: WrappedDataKey, until: number, epoch: number): Promise<CachedKey> {
    const dek = await this.#source.unwrap({ keyId, tenantId, ...rest });
    const key: CachedKey = { keyId, tenantId, until, dek };
    if (epoch !== this.#epoch) {
      this.#drop(key);
      return key;
    }
    this.#keys.set(keyId, key);
    key.timer = setTimeout(() => this.#drop(key), Math.max(0, until - Date.now()));
    key.timer.unref?.();
    const [oldest] = this.#keys.values();
    if (this.#keys.size > MAX_CACHED_DATA_KEYS && oldest) this.#drop(oldest);
    return key;
  }

  #drop(key: CachedKey): void {
    clearTimeout(key.timer);
    key.dek?.fill(0);
    key.dek = undefined;
    if (this.#keys.get(key.keyId) === key) this.#keys.delete(key.keyId);
    if (this.#active.get(key.tenantId) === key) this.#active.delete(key.tenantId);
  }

  #shared(name: string, load: () => Promise<CachedKey>): Promise<CachedKey> {
    const running = this.#loads.get(name);
    if (running) return running;
    const started = load().finally(() => this.#loads.delete(name));
    this.#loads.set(name, started);
    return started;
  }
}

export type RegistryErrorReason = "full" | "busy" | "closed" | "foreign";

/**
 * A refusal from a session registry. Each host maps `reason` to its own answer: `full` to a 429, 503 or
 * `overloaded`, `busy` to its in-progress error, `closed` to its shut-down error, `foreign` (the key is held
 * for another principal) to its not-found error.
 */
export class RegistryError extends Error {
  readonly reason: RegistryErrorReason;
  constructor(reason: RegistryErrorReason, message: string) {
    super(message);
    this.name = "RegistryError";
    this.reason = reason;
  }
}

/** Why the registry closed an entry. */
export type RegistryCloseReason = "idle" | "evicted" | "closed";

export interface SessionRegistryOptions<V> {
  /** Milliseconds an idle (released) entry stays open. Omitted: no idle expiry. */
  readonly idleMs?: number;
  /** Entries open at once; at the cap the least recently used idle entry makes room. Omitted: no global cap. */
  readonly maxOpen?: number;
  /** Entries one principal may hold; at the cap that principal's least recently used idle entry makes room. */
  readonly maxPerPrincipal?: number;
  /**
   * Closes a value the registry dropped. `held` is true when a request still holds it (the host aborts
   * its run first). A throw or rejection is ignored.
   */
  readonly close: (value: V, info: { readonly held: boolean; readonly reason: RegistryCloseReason }) => void | Promise<void>;
  /** Clock, for tests. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * `exclusive` (default) holds the entry for one request and refuses a second with `busy`; `shared` counts
 * holders (several requests on one session); `false` only opens or touches the entry, leaving it idle.
 */
export type RegistryHold = "exclusive" | "shared" | false;

export interface SessionRegistry<K, V> {
  /**
   * The entry for `key`, opened with `open` when absent. Concurrent first acquires share one `open`.
   * Refuses `foreign` when another principal holds the key, `busy` on a second exclusive hold, `full`
   * when no idle entry can make room, and `closed` after `closeAll`.
   */
  acquire(key: K, principal: string, open: () => V | Promise<V>, options?: { readonly hold?: RegistryHold }): Promise<V>;
  /**
   * Holds an entry that is already open for `principal`, synchronously; undefined when it is not open for
   * them. Refuses `busy` as `acquire` does.
   */
  hold(key: K, principal: string, mode?: Exclude<RegistryHold, false>): V | undefined;
  /** Drops one hold and marks the entry used. A key that is gone, or now holds another value than `value`, is ignored. */
  release(key: K, value?: V): void;
  /** The open value for `key` (when `principal` is given, only that principal's), marked used. */
  get(key: K, principal?: string): V | undefined;
  /** The principal an open (or opening) entry belongs to; does not mark it used. */
  principalOf(key: K): string | undefined;
  /** Whether a request holds the entry. */
  isHeld(key: K): boolean;
  /** The open values of one principal, least recently used first. */
  valuesOf(principal: string): V[];
  /** Makes room for one more entry of `principal` by evicting idle entries; false when none can go. */
  makeRoom(principal: string): boolean;
  /** Drops and closes one entry; with `principal`, only when it belongs to that principal. False when nothing closed. */
  close(key: K, principal?: string): Promise<boolean>;
  /** Refuses every later acquire and closes every entry, held ones included. */
  closeAll(): Promise<void>;
  /** Entries open or opening. */
  readonly size: number;
  readonly closed: boolean;
}

interface Entry<V> {
  readonly principal: string;
  opening?: Promise<V>;
  value?: V;
  holds: number;
  exclusive: boolean;
  lastUsed: number;
}

/**
 * One registry of open sessions with an idle TTL, least-recently-used eviction and per-principal and global
 * caps. A held or opening entry is never evicted. One timer per registry, armed for the oldest idle entry
 * and unref'd. Memory is bounded by `maxOpen` (or `maxPerPrincipal` × principals) entries.
 */
export function createSessionRegistry<K, V>(options: SessionRegistryOptions<V>): SessionRegistry<K, V> {
  const now = options.now ?? Date.now;
  for (const name of ["idleMs", "maxOpen", "maxPerPrincipal"] as const) {
    const value = options[name];
    if (value !== undefined && !(value === Number.POSITIVE_INFINITY || (Number.isSafeInteger(value) && value > 0)))
      throw new TypeError(`${name} must be a positive safe integer`);
  }
  /** Key → entry, least recently used first. */
  const entries = new Map<K, Entry<V>>();
  /** Principal → its keys, least recently used first. */
  const byPrincipal = new Map<string, Set<K>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const idle = (entry: Entry<V>) => entry.holds === 0 && entry.opening === undefined;
  const drop = (key: K, entry: Entry<V>) => {
    entries.delete(key);
    const keys = byPrincipal.get(entry.principal);
    keys?.delete(key);
    if (keys?.size === 0) byPrincipal.delete(entry.principal);
  };
  const closeValue = async (entry: Entry<V>, reason: RegistryCloseReason, held: boolean) => {
    if (entry.value === undefined) return;
    try {
      await options.close(entry.value, { held, reason });
    } catch {
      // A failing close is the host's to log; the entry is gone either way.
    }
  };
  const evict = (key: K, entry: Entry<V>, reason: RegistryCloseReason) => {
    drop(key, entry);
    void closeValue(entry, reason, false);
  };
  const touch = (key: K, entry: Entry<V>) => {
    entry.lastUsed = now();
    entries.delete(key);
    entries.set(key, entry);
    const keys = byPrincipal.get(entry.principal);
    keys?.delete(key);
    keys?.add(key);
  };
  const arm = () => {
    if (timer !== undefined || closed || options.idleMs === undefined || options.idleMs === Number.POSITIVE_INFINITY) return;
    for (const entry of entries.values()) {
      if (!idle(entry)) continue;
      timer = setTimeout(sweep, Math.max(0, entry.lastUsed + options.idleMs - now()));
      (timer as { unref?: () => void }).unref?.();
      return;
    }
  };
  const sweep = () => {
    timer = undefined;
    const idleMs = options.idleMs ?? Number.POSITIVE_INFINITY;
    const at = now();
    for (const [key, entry] of [...entries]) {
      if (idle(entry) && at - entry.lastUsed >= idleMs) evict(key, entry, "idle");
    }
    arm();
  };
  const evictOldestIdle = (keys: Iterable<K>): boolean => {
    for (const key of keys) {
      const entry = entries.get(key);
      if (entry && idle(entry)) {
        evict(key, entry, "evicted");
        return true;
      }
    }
    return false;
  };
  const makeRoom = (principal: string): boolean => {
    const own = byPrincipal.get(principal);
    if (options.maxPerPrincipal !== undefined && own !== undefined && own.size >= options.maxPerPrincipal) {
      if (!evictOldestIdle([...own])) return false;
    }
    if (options.maxOpen !== undefined && entries.size >= options.maxOpen) {
      if (!evictOldestIdle([...entries.keys()])) return false;
    }
    return true;
  };
  const hold = (key: K, entry: Entry<V>, mode: RegistryHold) => {
    if (mode !== false) {
      if (entry.holds > 0 && (entry.exclusive || mode === "exclusive"))
        throw new RegistryError("busy", "the session has a request in progress");
      entry.holds += 1;
      entry.exclusive = mode === "exclusive";
    }
    touch(key, entry);
    if (mode === false) arm();
  };

  return {
    async acquire(key, principal, open, acquireOptions = {}) {
      const mode = acquireOptions.hold ?? "exclusive";
      if (closed) throw new RegistryError("closed", "the registry is closed");
      const found = entries.get(key);
      if (found) {
        if (found.principal !== principal) throw new RegistryError("foreign", "the session belongs to another principal");
        if (found.opening) await found.opening;
        if (entries.get(key) !== found) throw new RegistryError("closed", "the session was closed");
        hold(key, found, mode);
        return found.value as V;
      }
      if (!makeRoom(principal)) throw new RegistryError("full", "too many open sessions");
      const entry: Entry<V> = { principal, holds: 0, exclusive: false, lastUsed: now() };
      const opening = Promise.resolve().then(open);
      entry.opening = opening;
      entries.set(key, entry);
      let keys = byPrincipal.get(principal);
      if (!keys) {
        keys = new Set();
        byPrincipal.set(principal, keys);
      }
      keys.add(key);
      let value: V;
      try {
        value = await opening;
      } catch (error) {
        if (entries.get(key) === entry) drop(key, entry);
        throw error;
      } finally {
        entry.opening = undefined;
      }
      entry.value = value;
      if (entries.get(key) !== entry) {
        // Closed while it opened: this open was its only user.
        await closeValue(entry, "closed", false);
        throw new RegistryError("closed", "the registry is closed");
      }
      hold(key, entry, mode);
      return value;
    },
    hold(key, principal, mode = "exclusive") {
      const entry = entries.get(key);
      if (!entry || entry.value === undefined || entry.opening !== undefined || entry.principal !== principal) return undefined;
      hold(key, entry, mode);
      return entry.value;
    },
    release(key, value) {
      const entry = entries.get(key);
      if (!entry || entry.holds === 0 || (value !== undefined && entry.value !== value)) return;
      entry.holds -= 1;
      if (entry.holds === 0) entry.exclusive = false;
      touch(key, entry);
      arm();
    },
    get(key, principal) {
      const entry = entries.get(key);
      if (!entry || entry.value === undefined || (principal !== undefined && entry.principal !== principal)) return undefined;
      touch(key, entry);
      arm();
      return entry.value;
    },
    principalOf: (key) => entries.get(key)?.principal,
    isHeld: (key) => (entries.get(key)?.holds ?? 0) > 0,
    valuesOf(principal) {
      const out: V[] = [];
      for (const key of byPrincipal.get(principal) ?? []) {
        const value = entries.get(key)?.value;
        if (value !== undefined) out.push(value);
      }
      return out;
    },
    makeRoom,
    async close(key, principal) {
      const entry = entries.get(key);
      if (!entry || (principal !== undefined && entry.principal !== principal)) return false;
      drop(key, entry);
      await closeValue(entry, "closed", entry.holds > 0);
      return true;
    },
    async closeAll() {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const all = [...entries.values()];
      entries.clear();
      byPrincipal.clear();
      await Promise.all(all.map((entry) => closeValue(entry, "closed", entry.holds > 0)));
    },
    get size() {
      return entries.size;
    },
    get closed() {
      return closed;
    },
  };
}

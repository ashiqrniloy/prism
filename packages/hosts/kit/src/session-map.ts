import type { HostPort } from "@arnilo/prism";

/**
 * Per host port, the protocol connection each agent session is running under, so the port's `ui.request`
 * (which only sees the kernel-stamped `sessionId`) can reach the right client. A host brands the port it
 * builds; `bind` and `unbind` bracket a run.
 */
export interface HostSessionMap<T> {
  /** Mark `port` as built by this host and give it an empty table. */
  brand(port: HostPort): void;
  /** True for a port this map branded. */
  isHost(port: HostPort | undefined): port is HostPort;
  bind(port: HostPort | undefined, sessionId: string, bound: T): void;
  unbind(port: HostPort | undefined, sessionId: string): void;
  get(port: HostPort, sessionId: string | undefined): T | undefined;
}

/** A new {@linkcode HostSessionMap}. Tables are held weakly by port. */
export function createHostSessionMap<T>(): HostSessionMap<T> {
  const tables = new WeakMap<object, Map<string, T>>();
  return {
    brand: (port) => {
      tables.set(port, new Map());
    },
    isHost: (port): port is HostPort => port !== undefined && tables.has(port),
    bind: (port, sessionId, bound) => {
      if (port) tables.get(port)?.set(sessionId, bound);
    },
    unbind: (port, sessionId) => {
      if (port) tables.get(port)?.delete(sessionId);
    },
    get: (port, sessionId) => (sessionId ? tables.get(port)?.get(sessionId) : undefined),
  };
}

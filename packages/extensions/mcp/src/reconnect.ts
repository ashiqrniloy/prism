import type { PackageAPI } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import type { McpPackageConfig } from "./config.js";
import type { McpConnector } from "./connect.js";
import { type InternalServerEntry, redactMcpError, toServerStatus } from "./status.js";

const DEFAULT_RECONNECT = { attempts: 5, baseDelayMs: 1000, maxDelayMs: 30_000 } as const;

/** Waits `ms`; resolves false at once when `signal` aborts. */
function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A plain connect failure; `auth_required`, untrusted, or a missing credential is not retried. */
const retryable = (entry: InternalServerEntry): boolean => entry.state === "failed" && entry.reason === undefined;
const isDisabled = (entry: InternalServerEntry): boolean => entry.state === "disabled";

export interface McpReconnector {
  /**
   * The one reconnect path. A command (`automatic: false`) makes one interactive attempt now. A drop
   * (`automatic: true`) retries with doubling backoff, never opens a sign-in, and stops at a failure that a
   * retry cannot fix (`auth_required`, untrusted, a missing credential).
   */
  reconnect(entry: InternalServerEntry, mode: { readonly automatic: boolean; readonly signIn?: boolean }): Promise<void>;
  /** A bridge reported a drop: its tools leave new runs at once, and the reconnect starts. */
  onConnectionLost(entry: InternalServerEntry, error: unknown): void;
  /** Stops an automatic reconnect and a background sign-in, so a command or dispose owns the server alone. */
  cancelPending(entry: InternalServerEntry): Promise<void>;
  closeEntryBridge(entry: InternalServerEntry): Promise<void>;
  /** Settles when every automatic reconnect loop has (dispose). */
  settled(): Promise<void>;
}

export function createReconnector(deps: {
  readonly prism: PackageAPI<McpPackageConfig>;
  readonly connector: McpConnector;
  /** Aborted on dispose: ends every reconnect loop and stops new ones. */
  readonly disposal: AbortSignal;
}): McpReconnector {
  const { prism, connector, disposal } = deps;
  const config = prism.config;
  const policy = {
    attempts: config.reconnect?.attempts ?? DEFAULT_RECONNECT.attempts,
    baseDelayMs: config.reconnect?.baseDelayMs ?? DEFAULT_RECONNECT.baseDelayMs,
    maxDelayMs: config.reconnect?.maxDelayMs ?? DEFAULT_RECONNECT.maxDelayMs,
  };
  /** Automatic reconnect loops in progress, per server; aborted by dispose or by a command that takes over. */
  const pendingReconnects = new Map<InternalServerEntry, { readonly abort: AbortController; readonly done: Promise<void> }>();

  const closeEntryBridge = async (entry: InternalServerEntry): Promise<void> => {
    const bridge = entry.bridge;
    entry.bridge = undefined;
    if (bridge) await bridge.close().catch(ignore("the replaced bridge may already be closed"));
  };

  const cancelPending = async (entry: InternalServerEntry): Promise<void> => {
    const pending = pendingReconnects.get(entry);
    if (pending) {
      pending.abort.abort();
      await pending.done;
    }
    await connector.cancelBackgroundSignIn(entry);
  };

  const reconnect = async (entry: InternalServerEntry, mode: { readonly automatic: boolean; readonly signIn?: boolean }): Promise<void> => {
    await cancelPending(entry);
    await closeEntryBridge(entry);
    if (!mode.automatic) {
      await connector.connect(entry, { reconnect: true, interactive: "inline", ...(mode.signIn ? { signIn: true } : {}) });
      return;
    }
    if (policy.attempts === 0) {
      entry.state = "failed";
      entry.reason = "connection_lost";
      prism.status.note("warn", `MCP server "${entry.config.id}" disconnected; reconnect is disabled, run mcp:reconnect`);
      prism.events.emit("mcp.status", toServerStatus(entry));
      return;
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, disposal]);
    const done = (async () => {
      for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
        entry.state = "reconnecting";
        entry.attempt = attempt;
        entry.attempts = policy.attempts;
        entry.reason = undefined;
        prism.events.emit("mcp.status", toServerStatus(entry));
        const wait = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
        if (!(await delay(wait, signal))) return;
        await connector.connect(entry, { reconnect: true, interactive: "never", signal, retrying: attempt < policy.attempts });
        if (signal.aborted) return;
        // connect moved the state; only a plain connect failure is retried.
        if (!retryable(entry)) {
          // markConnected and markFailed report themselves; a server that is now disabled (untrusted) does not.
          if (isDisabled(entry)) prism.events.emit("mcp.status", toServerStatus(entry));
          return;
        }
      }
    })().finally(() => {
      entry.attempt = undefined;
      entry.attempts = undefined;
      pendingReconnects.delete(entry);
    });
    pendingReconnects.set(entry, { abort, done });
    await done;
  };

  const onConnectionLost = (entry: InternalServerEntry, error: unknown): void => {
    if (disposal.aborted) return;
    entry.bridge = undefined;
    entry.error = redactMcpError(entry.config, error);
    void reconnect(entry, { automatic: true });
  };

  const settled = async (): Promise<void> => {
    await Promise.all([...pendingReconnects.values()].map((pending) => pending.done));
  };

  return { reconnect, onConnectionLost, cancelPending, closeEntryBridge, settled };
}

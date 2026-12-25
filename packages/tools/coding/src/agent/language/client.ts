/**
 * Minimal JSON-RPC LSP client over child stdio (LSP 3.17 framing).
 * Lazy start; bounded pending requests, message bytes, timeout, restart budget.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ignore } from "@arnilo/prism/util";
import { buildChildEnv, DEFAULT_CHILD_ENV_INHERIT } from "../env.js";
import { encodeLspFrame, LspFrameError, LspFrameReader } from "./framing.js";
import { LanguageIntelligenceError, type ResolvedLanguageIntelligenceLimits } from "./types.js";

export interface LspServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly rootUri: string;
}

/** Servers publish in stages (syntax, then types) and never say which publish is the last. */
const PUBLISH_SETTLED_MS = 1_000;
/** ContentModified and ServerCancelled: the server wants the request again later. */
const RETRY_CODES: ReadonlySet<number | undefined> = new Set([-32801, -32802]);

/** A file URI as `pathToFileURL` writes it. Servers escape more characters (`@`, `(`, `)`). */
function sameUri(uri: string): string {
  try {
    return pathToFileURL(fileURLToPath(uri)).href;
  } catch {
    return uri;
  }
}

type Pending = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly abortHandler?: () => void;
  readonly signal?: AbortSignal;
};

/** Socket-loss codes Node reports when the peer dies between the writable check and the write. */
const SOCKET_LOSS_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);

/**
 * A write to a server that died is a server error, not an unknown transport crash: hosts switch on
 * LanguageIntelligenceError codes, and an unclassified socket error escapes as an uncaught `write
 * EPIPE` (plan 071 Task 13). Typed errors and unrelated failures pass through unchanged.
 */
function classifySocketLoss(error: unknown, serverName: string): Error {
  if (error instanceof LanguageIntelligenceError) return error;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (typeof code === "string" && SOCKET_LOSS_CODES.has(code)) {
    return new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `LSP server ${serverName} stdin write failed (${code})`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export class LspClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private reader: LspFrameReader;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private startPromise: Promise<void> | undefined;
  private disposed = false;
  private capabilities: Record<string, unknown> = {};
  /** file URI → latest diagnostics payload from publishDiagnostics */
  readonly diagnosticsByUri = new Map<string, unknown>();
  /** file URI → document version the published diagnostics describe */
  private readonly publishedVersions = new Map<string, number>();
  private readonly publishedAt = new Map<string, number>();
  private readonly changedAt = new Map<string, number>();
  /** file URI → items of the last pull, apart from what the server pushes. */
  private readonly pulled = new Map<string, readonly unknown[]>();
  /** file URI → monotonic document version (didOpen=1, each didChange += 1) */
  readonly documentVersions = new Map<string, number>();
  /** file URI → last pull-diagnostic resultId (textDocument/diagnostic) */
  readonly pullResultIds = new Map<string, string>();
  private readonly onUnexpectedExit: () => void;
  private readonly onStartFailed: () => void;

  constructor(
    readonly spec: LspServerSpec,
    private readonly limits: ResolvedLanguageIntelligenceLimits,
    hooks?: { onUnexpectedExit?: () => void; onStartFailed?: () => void },
  ) {
    this.reader = new LspFrameReader(limits.maxMessageBytes);
    this.onUnexpectedExit = hooks?.onUnexpectedExit ?? (() => {});
    this.onStartFailed = hooks?.onStartFailed ?? (() => {});
  }

  get started(): boolean {
    return this.child !== undefined && !this.disposed;
  }

  /** Start once, shared by every caller. `signal` stops this caller's wait; the start itself goes on, bounded by the request timeout. */
  async ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `LSP server ${this.spec.name} is disposed`);
    }
    if (signal?.aborted) throw new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP start aborted");
    if (this.child && !this.startPromise) return;
    this.startPromise ??= this.spawnAndInitialize()
      .catch((error) => {
        this.onStartFailed();
        throw error;
      })
      .finally(() => {
        this.startPromise = undefined;
      });
    const start = this.startPromise;
    if (!signal) return start;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP start aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      start.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    await this.ensureStarted(signal);
    if (this.pending.size >= this.limits.maxPendingRequests) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_LIMIT", `LSP pending requests exceed ${this.limits.maxPendingRequests}`);
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanupAbort();
        reject(
          new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", `LSP request ${method} timed out after ${this.limits.requestTimeoutMs}ms`),
        );
      }, this.limits.requestTimeoutMs);

      const abortHandler = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP request aborted"));
      };
      const cleanupAbort = () => {
        if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
      };

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP request aborted"));
          return;
        }
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      this.pending.set(id, { resolve, reject, timer, abortHandler, signal });
      try {
        this.write(payload);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.child) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** textDocument/didOpen at version 1. What was published while the document was closed says nothing about this version. */
  didOpen(uri: string, languageId: string, text: string): void {
    this.documentVersions.set(uri, 1);
    this.publishedVersions.delete(uri);
    this.publishedAt.delete(uri);
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
  }

  /**
   * Full-content textDocument/didChange (LSP 3.17; protocol-valid, no diff
   * engine needed). Monotonic version: didOpen stamps 1, each didChange
   * increments. No-op when the document was never opened.
   */
  didChange(uri: string, text: string): void {
    const version = (this.documentVersions.get(uri) ?? 0) + 1;
    this.documentVersions.set(uri, version);
    this.changedAt.set(uri, performance.now());
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  /** textDocument/didClose, forgetting everything known about the document. */
  didClose(uri: string): void {
    this.documentVersions.delete(uri);
    this.publishedVersions.delete(uri);
    this.publishedAt.delete(uri);
    this.changedAt.delete(uri);
    this.pulled.delete(uri);
    this.diagnosticsByUri.delete(uri);
    this.pullResultIds.delete(uri);
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  /** true when the server advertises textDocument/diagnostic (pull diagnostics). */
  hasPullDiagnostics(): boolean {
    const provider = this.capabilities.diagnosticProvider;
    if (!provider || provider === false) return false;
    return true;
  }

  /**
   * Pull diagnostics for one opened document (textDocument/diagnostic) with
   * resultId reuse: `kind: "full"` replaces the set, `kind: "unchanged"`
   * reuses the previous payload. Returns the version at request time so the
   * caller can drop stale responses; 0 when the server asks to be asked again.
   * Falls back to the push cache, with the version it was published for
   * (0 before the first), when the server has no pull support. What a pull
   * server pushes beside its answers for the same version is added to them.
   *
   * `acceptSilence`: servers skip a publish that would repeat an empty set, so
   * the last publish stands for a version that is a second old.
   */
  async pullDiagnostics(
    uri: string,
    signal?: AbortSignal,
    acceptSilence = false,
  ): Promise<{
    kind: "full" | "unchanged";
    diagnostics: readonly unknown[];
    resultId?: string;
    version: number;
    /** More may follow: a push server published a moment ago, or a pull server's pushed set is for an earlier version. */
    provisional?: boolean;
  }> {
    const version = this.documentVersions.get(uri) ?? 1;
    const pushed = () => {
      const now = performance.now();
      const published = this.publishedVersions.get(uri) ?? 0;
      const stands = acceptSilence && published > 0 && now - (this.changedAt.get(uri) ?? now) >= PUBLISH_SETTLED_MS;
      return {
        kind: "full" as const,
        diagnostics: asList(this.diagnosticsByUri.get(uri)),
        version: stands ? version : published,
        provisional: now - (this.publishedAt.get(uri) ?? 0) < PUBLISH_SETTLED_MS,
      };
    };
    if (!this.hasPullDiagnostics()) return pushed();
    const previousResultId = this.pullResultIds.get(uri);
    let result: { kind?: string; items?: unknown; resultId?: string } | undefined;
    try {
      result = (await this.request(
        "textDocument/diagnostic",
        { textDocument: { uri }, ...(previousResultId === undefined ? {} : { previousResultId }) },
        signal,
      )) as typeof result;
    } catch (error) {
      if (error instanceof LanguageIntelligenceError && RETRY_CODES.has(error.serverCode)) {
        return { kind: "full", diagnostics: [], version: 0 };
      }
      throw error;
    }
    if (!result || typeof result !== "object") return pushed();
    if (typeof result.resultId === "string") this.pullResultIds.set(uri, result.resultId);
    const kind = result.kind === "unchanged" ? "unchanged" : "full";
    if (kind === "full") this.pulled.set(uri, asList(result.items));
    const beside = pushed();
    const current = beside.version >= version;
    return {
      kind,
      diagnostics: [...(this.pulled.get(uri) ?? []), ...(current ? beside.diagnostics : [])],
      resultId: result.resultId,
      version,
      provisional: !current && beside.diagnostics.length > 0,
    };
  }

  /** The last known set of one document, pulled and pushed, a diagnostic reported both ways once. */
  reported(uri: string): readonly unknown[] {
    const pushed = asList(this.diagnosticsByUri.get(uri));
    const pulled = this.pulled.get(uri) ?? [];
    if (pushed.length === 0 || pulled.length === 0) return [...pulled, ...pushed];
    return [...new Map([...pulled, ...pushed].map((item) => [JSON.stringify(item), item])).values()];
  }

  reportedUris(): Iterable<string> {
    return new Set([...this.diagnosticsByUri.keys(), ...this.pulled.keys()]);
  }

  hasCapability(key: string): boolean {
    return this.capabilities[key] !== undefined && this.capabilities[key] !== false;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.rejectAll(new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `LSP server ${this.spec.name} disposed`));
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try {
      child.stdin.end();
    } catch (error) {
      ignore("the language server stdin may already be closed")(error);
    }
    if (!child.killed) {
      child.kill("SIGTERM");
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2_000);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private write(message: unknown): void {
    if (!this.child?.stdin.writable) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `LSP server ${this.spec.name} stdin closed`);
    }
    const frame = encodeLspFrame(message);
    if (frame.length > this.limits.maxMessageBytes + 64) {
      // header overhead small; body already sized by JSON
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_LIMIT", "Outgoing LSP frame exceeds message byte cap");
    }
    try {
      this.child.stdin.write(frame);
    } catch (error) {
      // Some platforms throw the socket loss synchronously instead of emitting it; both shapes are
      // the same server error to a host.
      throw classifySocketLoss(error, this.spec.name);
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    this.reader = new LspFrameReader(this.limits.maxMessageBytes);
    const child = spawn(this.spec.command, [...this.spec.args], {
      cwd: this.spec.cwd,
      env: buildChildEnv({ inherit: DEFAULT_CHILD_ENV_INHERIT, set: this.spec.env }), // allow-list; never pass process.env through
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const msg of this.reader.push(chunk)) this.onMessage(msg);
      } catch (error) {
        this.failTransport(error);
      }
    });
    child.stdin.on("error", (error) => {
      // The peer's death lands here, not in the write's call stack: Node reports the failed pipe
      // write asynchronously on the socket (which still reads as `writable`). Reject pending
      // requests with the typed server error and let the exit handler do the restart accounting —
      // disposing here would skip onUnexpectedExit and the restart budget would never trip.
      this.rejectAll(classifySocketLoss(error, this.spec.name));
    });
    child.stderr.on("data", () => {
      /* discard; hosts can redirect via env if needed */
    });
    child.on("error", (error) => {
      this.failTransport(new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `LSP spawn failed: ${error.message}`));
    });
    child.on("exit", (code, signalName) => {
      if (this.disposed) return;
      // A client is one server process: the owner makes a new client, so a late request cannot respawn an untracked server.
      const starting = this.startPromise !== undefined;
      this.disposed = true;
      this.child = undefined;
      this.rejectAll(
        new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `LSP server ${this.spec.name} exited (code=${code}, signal=${signalName})`),
      );
      // An exit during the start is counted once, by `onStartFailed`.
      if (!starting) this.onUnexpectedExit();
    });

    try {
      const initResult = (await this.requestUnlocked("initialize", {
        processId: process.pid,
        rootUri: this.spec.rootUri,
        capabilities: {
          workspace: { applyEdit: true },
          textDocument: {
            hover: { contentFormat: ["plaintext", "markdown"] },
            publishDiagnostics: {},
            diagnostic: { dynamicRegistration: false },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
        },
        workspaceFolders: [{ uri: this.spec.rootUri, name: "workspace" }],
      })) as { capabilities?: Record<string, unknown> };

      this.capabilities = initResult?.capabilities ?? {};
      this.notify("initialized", {});
    } catch (error) {
      this.disposed = true;
      this.child = undefined;
      try {
        child.kill("SIGKILL");
      } catch (error) {
        ignore("the language server may already have exited")(error);
      }
      throw error;
    }
  }

  /** Internal request used during initialize before ensureStarted recursion. */
  private requestUnlocked(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.pending.size >= this.limits.maxPendingRequests) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_LIMIT", `LSP pending requests exceed ${this.limits.maxPendingRequests}`);
    }
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanupAbort();
        reject(
          new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", `LSP request ${method} timed out after ${this.limits.requestTimeoutMs}ms`),
        );
      }, this.limits.requestTimeoutMs);

      const abortHandler = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP request aborted"));
      };
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", abortHandler);
      };

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP request aborted"));
          return;
        }
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      this.pending.set(id, { resolve, reject, timer, abortHandler, signal });
      try {
        this.write(payload);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onMessage(msg: unknown): void {
    if (!msg || typeof msg !== "object") {
      throw new LspFrameError("ERR_PRISM_LSP_FRAMING", "LSP message is not an object");
    }
    const m = msg as {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message?: string; code?: number };
    };

    if (m.method && m.id === undefined) {
      if (m.method === "textDocument/publishDiagnostics" && m.params && typeof m.params === "object") {
        const p = m.params as { uri?: string; diagnostics?: unknown; version?: number };
        if (typeof p.uri === "string") {
          const uri = sameUri(p.uri);
          const current = this.documentVersions.get(uri);
          const version = typeof p.version === "number" ? p.version : (current ?? 0);
          // Diagnostics of a superseded version must not replace, or pass for, the current ones.
          if (version >= (current ?? 0)) this.diagnosticsByUri.set(uri, p.diagnostics ?? []);
          if (current !== undefined && version >= current) {
            this.publishedVersions.set(uri, version);
            this.publishedAt.set(uri, performance.now());
          }
        }
      }
      return;
    }

    if (m.id === undefined) return;
    if (m.method) {
      // A request from the server. Its ids are its own, so it must not settle one of ours.
      this.write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `${m.method} is not supported` } });
      return;
    }
    const id = typeof m.id === "number" ? m.id : Number(m.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortHandler) {
      pending.signal.removeEventListener("abort", pending.abortHandler);
    }
    if (m.error) {
      // Some servers append a stack trace to the message.
      const message = m.error.message?.split("\n", 1)[0] || `LSP error code ${m.error.code}`;
      pending.reject(new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", message, m.error.code));
      return;
    }
    pending.resolve(m.result);
  }

  private failTransport(error: unknown): void {
    const err =
      error instanceof LanguageIntelligenceError
        ? error
        : error instanceof LspFrameError
          ? new LanguageIntelligenceError(error.code, error.message)
          : new LanguageIntelligenceError("ERR_PRISM_LSP_FRAMING", error instanceof Error ? error.message : String(error));
    this.rejectAll(err);
    void this.dispose();
  }

  private rejectAll(error: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      if (p.signal && p.abortHandler) p.signal.removeEventListener("abort", p.abortHandler);
      p.reject(error);
    }
    this.pending.clear();
  }
}

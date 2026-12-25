/**
 * Host-selected language intelligence over one bounded in-package LSP client.
 * Servers spawn only on first use; URIs confined to workspaceRoot; renames gated by ExecutionPolicy.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ToolExecutionContext } from "@arnilo/prism";
import { containCodingPath } from "../../paths.js";
import { diagnosticDelta, type NormalizedDiagnostic } from "../diagnostics.js";
import { stripBom } from "../edit-diff.js";
import { assertExecutionAllowed, ExecutionDeniedError } from "../execution-policy.js";
import { queueMutations } from "../file-mutation-queue.js";
import { DEFAULT_MAX_EDIT_FILE_BYTES } from "../limits.js";
import { type FileChange, hostMultiFileOperations, writeFilesAllOrNothing } from "../multi-file-write.js";
import { changedSince, type FileStat, type ReadPathSet } from "../read-path-set.js";
import { isBinaryBuffer } from "../repository/path.js";
import { LspClient } from "./client.js";
import {
  type CreateLanguageIntelligenceOptions,
  type LanguageDiagnostic,
  type LanguageIntelligence,
  LanguageIntelligenceError,
  type LanguageLocation,
  type LanguageQueryOptions,
  type LanguageServerSpec,
  type LanguageSymbol,
  type LanguageTextEdit,
  type LanguageWorkspaceEdit,
  resolveLanguageIntelligenceLimits,
} from "./types.js";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Longest `newName` a rename accepts, in characters. */
const MAX_RENAME_CHARS = 256;

const EXT_LANGUAGE: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".json": "json",
  ".md": "markdown",
  ".css": "css",
  ".html": "html",
};

export function createLanguageIntelligence(options: CreateLanguageIntelligenceOptions): LanguageIntelligence {
  const workspaceRoot = resolve(options.workspaceRoot);
  const limits = resolveLanguageIntelligenceLimits(options.limits);
  const serverEntries = Object.entries(options.servers);
  if (serverEntries.length === 0) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "servers map must not be empty");
  }
  if (serverEntries.length > limits.maxServers) {
    throw new LanguageIntelligenceError(
      "ERR_PRISM_LSP_LIMIT",
      `servers map has ${serverEntries.length} entries; maxServers is ${limits.maxServers}`,
    );
  }
  for (const [name, spec] of serverEntries) {
    assertHostServerSpec(name, spec);
  }

  const rootUri = pathToFileURL(workspaceRoot).href;
  const clients = new Map<string, LspClient>();
  const opened = new Map<string, Map<string, string>>(); // serverName → opened URI → hash of the text last sent
  /** URIs open only for a running `documentSymbols`; any other use of the document takes it out. */
  const borrowed = new Set<string>();
  const crashCounts = new Map<string, number>();
  let disposed = false;

  function getOrCreateClient(serverName: string, spec: LanguageServerSpec): LspClient {
    assertNotDisposed();
    const existing = clients.get(serverName);
    if (existing) return existing;
    const crashes = crashCounts.get(serverName) ?? 0;
    if (crashes > limits.maxRestartsPerServer) {
      throw new LanguageIntelligenceError(
        "ERR_PRISM_LSP_SERVER",
        `LSP server ${serverName} exceeded restart budget (${limits.maxRestartsPerServer})`,
      );
    }
    const stopped = () => {
      if (clients.get(serverName) === client) {
        clients.delete(serverName);
        opened.delete(serverName);
      }
      crashCounts.set(serverName, (crashCounts.get(serverName) ?? 0) + 1);
    };
    const client: LspClient = new LspClient(
      {
        name: serverName,
        command: spec.command,
        args: spec.args ?? [],
        env: spec.env,
        cwd: workspaceRoot,
        rootUri,
      },
      limits,
      { onUnexpectedExit: stopped, onStartFailed: stopped },
    );
    clients.set(serverName, client);
    return client;
  }

  function findServerForLanguage(languageId: string): { name: string; spec: LanguageServerSpec } | undefined {
    for (const [name, spec] of serverEntries) {
      if (spec.languages.includes(languageId)) return { name, spec };
    }
    return undefined;
  }

  async function clientForFile(
    file: string,
    signal?: AbortSignal,
    borrow = false,
  ): Promise<{ client: LspClient; name: string; abs: string; uri: string; languageId: string }> {
    assertNotDisposed();
    const candidate = resolveWorkspacePathLoose(workspaceRoot, file);
    const languageId = languageIdForPath(candidate);
    const match = findServerForLanguage(languageId);
    if (!match) {
      throw new LanguageIntelligenceError(
        "ERR_PRISM_LSP_UNSUPPORTED",
        `No host server registered for language ${languageId} (file ${file})`,
      );
    }
    const abs = await resolveWorkspaceFile(workspaceRoot, file);
    const client = getOrCreateClient(match.name, match.spec);
    try {
      await client.ensureStarted(signal);
    } catch (error) {
      // The caller stopped waiting; the start goes on for the next one.
      if (signal?.aborted) throw mapError(error);
      // A transport failure after the start leaves a client nothing else removes.
      if (clients.get(match.name) === client) {
        clients.delete(match.name);
        opened.delete(match.name);
      }
      try {
        const retry = getOrCreateClient(match.name, match.spec);
        await retry.ensureStarted(signal);
        const uri = fileUriFor(workspaceRoot, abs);
        await ensureOpen(retry, match.name, uri, abs, languageId, signal, borrow);
        return { client: retry, name: match.name, abs, uri, languageId };
      } catch {
        throw mapError(error);
      }
    }
    const uri = fileUriFor(workspaceRoot, abs);
    await ensureOpen(client, match.name, uri, abs, languageId, signal, borrow);
    return { client, name: match.name, abs, uri, languageId };
  }

  /** Open the document, or send its text again when the file changed since the server last got it. */
  async function ensureOpen(
    client: LspClient,
    serverName: string,
    uri: string,
    abs: string,
    languageId: string,
    signal?: AbortSignal,
    borrow = false,
  ): Promise<void> {
    let documents = opened.get(serverName);
    if (!documents) {
      documents = new Map();
      opened.set(serverName, documents);
    }
    const text = await readDocument(abs);
    if (signal?.aborted) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "LSP open aborted");
    }
    const sent = documents.get(uri);
    if (!borrow) borrowed.delete(uri);
    else if (sent === undefined) borrowed.add(uri);
    const hash = textHash(text);
    if (sent === hash) return;
    if (sent !== undefined) client.didChange(uri, text);
    else client.didOpen(uri, languageId, text);
    documents.set(uri, hash);
  }

  /**
   * Bring every open document up to date: a server answers from its open texts, not from the disk. A file that
   * cannot be read or sent fails a `strict` caller; for the others it stays as the server has it.
   */
  async function refreshOpened(client: LspClient, serverName: string, signal?: AbortSignal, strict = false): Promise<void> {
    for (const uri of [...(opened.get(serverName)?.keys() ?? [])]) {
      const abs = fileURLToPath(uri);
      try {
        await ensureOpen(client, serverName, uri, abs, languageIdForPath(abs), signal, borrowed.has(uri));
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          if (strict || signal?.aborted) throw error;
          continue;
        }
        opened.get(serverName)?.delete(uri);
        client.didClose(uri);
      }
    }
  }

  async function ensureAllStarted(signal?: AbortSignal): Promise<LspClient[]> {
    assertNotDisposed();
    const out: LspClient[] = [];
    for (const [name, spec] of serverEntries) {
      const client = getOrCreateClient(name, spec);
      await client.ensureStarted(signal);
      out.push(client);
    }
    return out;
  }

  function assertNotDisposed(): void {
    if (disposed) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", "LanguageIntelligence is disposed");
    }
  }

  const api: LanguageIntelligence = {
    async workspaceSymbols(query, opts) {
      assertNotDisposed();
      const signal = opts?.signal;
      if (opts?.file !== undefined) {
        await clientForFile(opts.file, signal).catch((error) => {
          // No server for the file, or one that does not start: the loop below reports the latter.
          if (error.code !== "ERR_PRISM_LSP_UNSUPPORTED" && error.code !== "ERR_PRISM_LSP_SERVER") throw error;
        });
      }
      const symbols: LanguageSymbol[] = [];
      const failures: [server: string, error: LanguageIntelligenceError][] = [];
      let answered = 0;
      for (const [name, spec] of serverEntries) {
        let result: unknown;
        try {
          const client = getOrCreateClient(name, spec);
          await client.ensureStarted(signal);
          if (!client.hasCapability("workspaceSymbolProvider")) continue;
          await refreshOpened(client, name, signal);
          const cold = !opened.get(name)?.size;
          result = await client.request("workspace/symbol", { query }, signal).catch((error) => {
            if (!cold || error.serverCode === undefined) throw error;
            const hint = `(no file is open in language server ${name} yet; pass path to open one)`;
            throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `${error.message} ${hint}`, error.serverCode);
          });
          answered++;
        } catch (error) {
          if (signal?.aborted || !(error instanceof LanguageIntelligenceError)) throw error;
          failures.push([name, error]);
          continue;
        }
        for (const item of asArray(result)) {
          const sym = normalizeSymbol(workspaceRoot, item, opts?.onOutsideWorkspace);
          if (sym) symbols.push(sym);
          if (symbols.length >= limits.maxResultsPerQuery) {
            return symbols.slice(0, limits.maxResultsPerQuery);
          }
        }
      }
      if (answered === 0 && failures[0]) throw failures[0][1];
      for (const [name, error] of failures) opts?.onServerFailure?.(name, error.message);
      return symbols;
    },

    async definitions(loc, opts) {
      const { client, name, uri } = await clientForFile(loc.file, opts?.signal);
      if (!client.hasCapability("definitionProvider")) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "Server does not advertise definitionProvider");
      }
      await refreshOpened(client, name, opts?.signal);
      const result = await client.request(
        "textDocument/definition",
        { textDocument: { uri }, position: { line: loc.line, character: loc.character } },
        opts?.signal,
      );
      return takeLocations(workspaceRoot, result, limits.maxResultsPerQuery, opts?.onOutsideWorkspace);
    },

    async references(loc, opts) {
      const { client, name, uri } = await clientForFile(loc.file, opts?.signal);
      if (!client.hasCapability("referencesProvider")) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "Server does not advertise referencesProvider");
      }
      await refreshOpened(client, name, opts?.signal);
      const result = await client.request(
        "textDocument/references",
        {
          textDocument: { uri },
          position: { line: loc.line, character: loc.character },
          context: { includeDeclaration: true },
        },
        opts?.signal,
      );
      return takeLocations(workspaceRoot, result, limits.maxResultsPerQuery, opts?.onOutsideWorkspace);
    },

    async diagnostics(file, opts) {
      assertNotDisposed();
      if (file) {
        const { client, uri } = await clientForFile(file, opts?.signal);
        return normalizeDiagnostics(workspaceRoot, uri, client.reported(uri), limits.maxDiagnosticsPerFile);
      }
      await ensureAllStarted(opts?.signal);
      const out: LanguageDiagnostic[] = [];
      for (const client of clients.values()) {
        for (const uri of client.reportedUris()) {
          out.push(...normalizeDiagnostics(workspaceRoot, uri, client.reported(uri), limits.maxDiagnosticsPerFile));
          if (out.length >= limits.maxResultsPerQuery) {
            return out.slice(0, limits.maxResultsPerQuery);
          }
        }
      }
      return out;
    },

    async hover(loc, opts) {
      const { client, name, uri } = await clientForFile(loc.file, opts?.signal);
      if (!client.hasCapability("hoverProvider")) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "Server does not advertise hoverProvider");
      }
      await refreshOpened(client, name, opts?.signal);
      const result = await client.request(
        "textDocument/hover",
        { textDocument: { uri }, position: { line: loc.line, character: loc.character } },
        opts?.signal,
      );
      if (!result || typeof result !== "object") return undefined;
      const contents = (result as { contents?: unknown }).contents;
      const text = hoverToText(contents);
      return text === undefined ? undefined : { text };
    },

    async syncDocument(file, opts) {
      assertNotDisposed();
      const { client, name, uri, abs } = await clientForFile(file, opts?.signal);
      await refreshOpened(client, name, opts?.signal);
      const text = await readDocument(abs);
      if (opts?.signal?.aborted) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_TIMEOUT", "syncDocument aborted");
      }
      client.didChange(uri, text);
      opened.get(name)?.set(uri, textHash(text));
      const version = client.documentVersions.get(uri) ?? 1;
      return { version };
    },

    async diagnosticDelta(request, opts) {
      assertNotDisposed();
      if (!Array.isArray(request.files) || request.files.length === 0) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "diagnosticDelta requires a non-empty files list");
      }
      if (request.files.length > limits.maxResultsPerQuery) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_LIMIT", `diagnosticDelta files exceed ${limits.maxResultsPerQuery}`);
      }
      const previous = request.previous ?? {};
      const files: Record<string, import("../diagnostics.js").DiagnosticDelta> = {};
      const provisional: string[] = [];
      let latestGeneration = 0;
      for (const file of request.files) {
        const { client, uri } = await clientForFile(file, opts?.signal);
        const pulled = await client.pullDiagnostics(uri, opts?.signal, request.acceptSilence);
        // Stale-version guard: the pull result carries the version at request
        // time; if the document advanced meanwhile, drop the response.
        const generation = client.documentVersions.get(uri) ?? 1;
        latestGeneration = Math.max(latestGeneration, generation);
        if (pulled.version < generation) continue;
        if (pulled.provisional) provisional.push(file);
        const prior = previous[file];
        if (prior && prior.generation > generation) continue; // stale previous view
        const raw = normalizeDiagnostics(workspaceRoot, uri, pulled.diagnostics, limits.maxDiagnosticsPerFile);
        const stamped: NormalizedDiagnostic[] = raw.map((diagnostic) => ({
          file: diagnostic.file,
          line: diagnostic.line,
          character: diagnostic.character,
          endLine: diagnostic.endLine,
          endCharacter: diagnostic.endCharacter,
          severity: diagnostic.severity,
          message: diagnostic.message,
          source: diagnostic.source ?? "lsp",
          code: diagnostic.code,
          generation,
        }));
        const delta = diagnosticDelta({
          next: stamped,
          previous: prior?.diagnostics,
        });
        files[file] = delta;
      }
      return { files, provisional, generation: latestGeneration };
    },

    async documentSymbols(file, opts) {
      const { client, name, uri } = await clientForFile(file, opts?.signal, true);
      try {
        if (!client.hasCapability("documentSymbolProvider")) {
          throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "Server does not advertise documentSymbolProvider");
        }
        const result = await client.request("textDocument/documentSymbol", { textDocument: { uri } }, opts?.signal);
        return topLevelSymbols(uriToWorkspaceFile(workspaceRoot, uri), result).slice(0, limits.maxResultsPerQuery);
      } finally {
        if (borrowed.delete(uri) && clients.get(name) === client) {
          opened.get(name)?.delete(uri);
          client.didClose(uri);
        }
      }
    },

    async prepareRename(loc, opts) {
      const { newName } = loc;
      if (typeof newName !== "string" || newName.trim() === "" || newName.length > MAX_RENAME_CHARS || /[\r\n\u2028\u2029]/.test(newName)) {
        throw new LanguageIntelligenceError(
          "ERR_PRISM_LSP_UNSUPPORTED",
          `newName must be a non-empty single line of at most ${MAX_RENAME_CHARS} characters`,
        );
      }
      const { client, name, uri } = await clientForFile(loc.file, opts?.signal);
      if (!client.hasCapability("renameProvider")) {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", "Server does not advertise renameProvider");
      }
      await refreshOpened(client, name, opts?.signal, true);
      const result = await client.request(
        "textDocument/rename",
        {
          textDocument: { uri },
          position: { line: loc.line, character: loc.character },
          newName,
        },
        opts?.signal,
      );
      return normalizeWorkspaceEdit(workspaceRoot, result, limits.maxResultsPerQuery);
    },

    async rename(loc, opts) {
      const edit = await api.prepareRename(loc, opts);
      await applyWorkspaceEdit(workspaceRoot, edit, options.policy, opts?.signal);
      return edit;
    },

    async dispose() {
      disposed = true;
      const all = [...clients.values()];
      clients.clear();
      opened.clear();
      await Promise.all(all.map((c) => c.dispose()));
    },
  };

  return api;
}

function assertHostServerSpec(name: string, spec: LanguageServerSpec): void {
  if (!spec || typeof spec.command !== "string" || spec.command.length === 0) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", `Server ${name}: command is required`);
  }
  if (!Array.isArray(spec.languages) || spec.languages.length === 0) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", `Server ${name}: languages must be non-empty`);
  }
  if (spec.args !== undefined && !Array.isArray(spec.args)) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", `Server ${name}: args must be an array`);
  }
}

/** A document's text as the protocol has it: no byte order mark, so columns match the file's first line. */
async function readDocument(abs: string): Promise<string> {
  return stripBom(await readFile(abs, "utf8")).text;
}

function textHash(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

export function languageIdForPath(absPath: string): string {
  const ext = extname(absPath).toLowerCase();
  return EXT_LANGUAGE[ext] ?? "plaintext";
}

function resolveWorkspacePathLoose(workspaceRoot: string, file: string): string {
  const root = resolve(workspaceRoot);
  const candidate = resolve(root, file);
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `path escapes workspace root: ${file}`);
  }
  return candidate;
}

/** The workspace file to open or rewrite: realpathed (`final: "follow"`), contained, and existing. */
async function resolveWorkspaceFile(workspaceRoot: string, file: string): Promise<string> {
  const root = resolve(workspaceRoot);
  // Not expanded: `file` is a real name here, and one like `@types/a.ts` must stay itself.
  const result = await containCodingPath(resolve(root, file), [root], "follow", { mustExist: true });
  if (result.ok) return result.path;
  const message =
    result.reason === "not_found"
      ? `ENOENT: no such file or directory: ${file}`
      : result.reason === "root_unresolvable"
        ? `workspace root is missing or unreadable: ${root}`
        : `path escapes workspace root: ${file}`;
  throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", message);
}

function fileUriFor(workspaceRoot: string, absPath: string): string {
  const rootReal = resolve(workspaceRoot);
  const abs = resolve(absPath);
  const rel = relative(rootReal, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `URI escapes workspace: ${absPath}`);
  }
  return pathToFileURL(abs).href;
}

function uriToWorkspaceFile(workspaceRoot: string, uri: string): string {
  let abs: string;
  try {
    abs = resolve(fileUrlToPathSafe(uri));
  } catch {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `Invalid file URI: ${uri}`);
  }
  const root = resolve(workspaceRoot);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `URI outside workspace: ${uri}`);
  }
  return rel.split("\\").join("/");
}

function fileUrlToPathSafe(uri: string): string {
  if (!uri.startsWith("file:")) {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `Non-file URI rejected: ${uri}`);
  }
  try {
    return fileURLToPath(uri);
  } catch {
    throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `Invalid file URI: ${uri}`);
  }
}

function asArray(value: unknown): unknown[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

type OnOutside = LanguageQueryOptions["onOutsideWorkspace"];

/** A result's file. Outside the workspace: `undefined` once reported, or a throw when nobody counts it. */
function resultFile(workspaceRoot: string, uri: string, onOutside: OnOutside): string | undefined {
  try {
    return uriToWorkspaceFile(workspaceRoot, uri);
  } catch (error) {
    if (!onOutside) throw error;
    onOutside(uri);
    return undefined;
  }
}

function takeLocations(workspaceRoot: string, result: unknown, max: number, onOutside: OnOutside): LanguageLocation[] {
  const out: LanguageLocation[] = [];
  for (const item of asArray(result)) {
    const loc = normalizeLocation(workspaceRoot, item, onOutside);
    if (loc) out.push(loc);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeLocation(workspaceRoot: string, item: unknown, onOutside: OnOutside): LanguageLocation | undefined {
  if (!item || typeof item !== "object") return undefined;
  const obj = item as {
    uri?: string;
    targetUri?: string;
    range?: { start?: { line?: number; character?: number } };
    targetRange?: { start?: { line?: number; character?: number } };
    targetSelectionRange?: { start?: { line?: number; character?: number } };
  };
  const uri = obj.uri ?? obj.targetUri;
  if (typeof uri !== "string") return undefined;
  const file = resultFile(workspaceRoot, uri, onOutside);
  if (file === undefined) return undefined;
  const start = obj.range?.start ?? obj.targetSelectionRange?.start ?? obj.targetRange?.start ?? { line: 0, character: 0 };
  return {
    file,
    line: Number(start.line ?? 0),
    character: Number(start.character ?? 0),
  };
}

function normalizeSymbol(workspaceRoot: string, item: unknown, onOutside: OnOutside): LanguageSymbol | undefined {
  if (!item || typeof item !== "object") return undefined;
  const obj = item as {
    name?: string;
    kind?: number;
    containerName?: string;
    location?: { uri?: string; range?: { start?: { line?: number; character?: number } } };
  };
  if (typeof obj.name !== "string" || typeof obj.location?.uri !== "string") return undefined;
  const file = resultFile(workspaceRoot, obj.location.uri, onOutside);
  if (file === undefined) return undefined;
  const start = obj.location.range?.start ?? { line: 0, character: 0 };
  return {
    name: obj.name,
    kind: typeof obj.kind === "number" ? obj.kind : 0,
    file,
    line: Number(start.line ?? 0),
    character: Number(start.character ?? 0),
    containerName: typeof obj.containerName === "string" ? obj.containerName : undefined,
  };
}

/** A `documentSymbol` answer: a tree of `DocumentSymbol`, or a flat `SymbolInformation` list whose nested entries name a container. */
function topLevelSymbols(file: string, result: unknown): LanguageSymbol[] {
  const symbols = asArray(result).flatMap((item) => {
    const { name, kind, containerName, selectionRange, range, location } = (item ?? {}) as {
      name?: unknown;
      kind?: unknown;
      containerName?: unknown;
      selectionRange?: Partial<LanguageTextEdit["range"]>;
      range?: Partial<LanguageTextEdit["range"]>;
      location?: { range?: Partial<LanguageTextEdit["range"]> };
    };
    const start = (selectionRange ?? range ?? location?.range)?.start;
    if (typeof name !== "string" || containerName || !start || !isPosition(start)) return [];
    return [{ name, kind: typeof kind === "number" ? kind : 0, file, line: start.line, character: start.character }];
  });
  // typescript-language-server answers in name order.
  return symbols.sort((a, b) => a.line - b.line || a.character - b.character);
}

function normalizeDiagnostics(workspaceRoot: string, uri: string, raw: unknown, maxPerFile: number): LanguageDiagnostic[] {
  let file: string;
  try {
    file = uriToWorkspaceFile(workspaceRoot, uri);
  } catch {
    return [];
  }
  const list = Array.isArray(raw) ? raw : [];
  const out: LanguageDiagnostic[] = [];
  for (const d of list) {
    if (!d || typeof d !== "object") continue;
    const diag = d as {
      range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
      severity?: number;
      message?: string;
      source?: string;
      code?: string | number;
    };
    if (typeof diag.message !== "string") continue;
    const start = diag.range?.start ?? { line: 0, character: 0 };
    const end = diag.range?.end ?? start;
    out.push({
      file,
      line: Number(start.line ?? 0),
      character: Number(start.character ?? 0),
      endLine: Number(end.line ?? 0),
      endCharacter: Number(end.character ?? 0),
      severity: severityName(diag.severity),
      message: diag.message,
      source: typeof diag.source === "string" ? diag.source : undefined,
      code: typeof diag.code === "string" || typeof diag.code === "number" ? diag.code : undefined,
    });
    if (out.length >= maxPerFile) break;
  }
  return out;
}

function severityName(severity: number | undefined): LanguageDiagnostic["severity"] {
  switch (severity) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "error";
  }
}

function hoverToText(contents: unknown): string | undefined {
  if (contents == null) return undefined;
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return (
      contents
        .map((c) => hoverToText(c) ?? "")
        .filter(Boolean)
        .join("\n") || undefined
    );
  }
  if (typeof contents === "object") {
    const o = contents as { value?: string; language?: string };
    if (typeof o.value === "string") return o.value;
  }
  return undefined;
}

/** The server's edit, whole or refused: a part that cannot be applied would leave a half-done rename. */
function normalizeWorkspaceEdit(workspaceRoot: string, result: unknown, maxEdits: number): LanguageWorkspaceEdit {
  if (!result || typeof result !== "object") return { edits: [] };
  const { changes, documentChanges } = result as { changes?: Record<string, unknown>; documentChanges?: unknown[] };
  // A server that sends both means the same edit twice.
  const documents: [uri: unknown, edits: unknown][] =
    Array.isArray(documentChanges) && documentChanges.length > 0
      ? documentChanges.map((change) => {
          const { kind, textDocument, edits } = (change ?? {}) as { kind?: unknown; textDocument?: { uri?: unknown }; edits?: unknown };
          if (kind !== undefined) {
            throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", `the server's edit wants to ${String(kind)} a file`);
          }
          return [textDocument?.uri, edits];
        })
      : Object.entries(changes ?? {});
  const edits: LanguageTextEdit[] = [];
  for (const [uri, list] of documents) {
    if (typeof uri !== "string" || !Array.isArray(list)) throw malformedEdit();
    if (list.length === 0) continue;
    const file = uriToWorkspaceFile(workspaceRoot, uri);
    for (const edit of list as (Partial<LanguageTextEdit> | null)[]) {
      const { range, newText } = edit ?? {};
      if (!range || !isPosition(range.start) || !isPosition(range.end) || typeof newText !== "string") throw malformedEdit();
      edits.push({ file, range, newText });
    }
    if (edits.length > maxEdits) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_LIMIT", `the server's edit has more than ${maxEdits} changes`);
    }
  }
  return { edits };
}

function malformedEdit(): LanguageIntelligenceError {
  return new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", "the server's edit is malformed");
}

function isPosition(value: unknown): boolean {
  const { line, character } = (value ?? {}) as { line?: unknown; character?: unknown };
  return Number.isSafeInteger(line) && Number.isSafeInteger(character) && (line as number) >= 0 && (character as number) >= 0;
}

async function applyWorkspaceEdit(
  workspaceRoot: string,
  edit: LanguageWorkspaceEdit,
  policy: CreateLanguageIntelligenceOptions["policy"],
  signal?: AbortSignal,
): Promise<void> {
  if (edit.edits.length === 0) return;
  const byFile = editsByFile(edit);
  try {
    await assertExecutionAllowed(policy, {
      kind: "edit",
      operation: "rename",
      paths: [...byFile.keys()].map((file) => resolve(workspaceRoot, file)),
      risk: "high",
      metadata: { editCount: edit.edits.length, signal },
    });
  } catch (error) {
    if (error instanceof ExecutionDeniedError) {
      throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", error.message);
    }
    throw error;
  }
  const targets: TextEditTarget[] = [];
  for (const [file, edits] of byFile) targets.push({ path: await resolveWorkspaceFile(workspaceRoot, file), edits });
  await writeTextEdits({ signal }, targets);
}

export function editsByFile(edit: LanguageWorkspaceEdit): Map<string, LanguageTextEdit[]> {
  const byFile = new Map<string, LanguageTextEdit[]>();
  for (const e of edit.edits) {
    const list = byFile.get(e.file);
    if (list) list.push(e);
    else byFile.set(e.file, [e]);
  }
  return byFile;
}

export interface TextEditTarget {
  /** Absolute path, resolved and contained by the caller. */
  readonly path: string;
  readonly edits: readonly LanguageTextEdit[];
}

/**
 * Apply text edits to several files, all or none, on the bytes read under the files' locks. `record` takes each
 * file as written, except one that was already stale: the session has still not seen that change.
 */
export async function writeTextEdits(
  context: Pick<ToolExecutionContext, "signal">,
  targets: readonly TextEditTarget[],
  record?: ReadPathSet,
): Promise<void> {
  const paths = targets.map(({ path }) => path);
  const twice = paths.find((path, i) => paths.indexOf(path) !== i);
  if (twice !== undefined) throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `the edit names one file twice: ${twice}`);
  await queueMutations(paths, async () => {
    const ids = new Set<string>();
    const changes: FileChange[] = [];
    const stale = new Set<string>();
    for (const { path, edits } of targets) {
      const { id, bytes, mode, mtimeMs } = await hostMultiFileOperations.snapshot(path, {
        maxBytes: DEFAULT_MAX_EDIT_FILE_BYTES,
        signal: context.signal,
        writable: true,
      });
      if (bytes === undefined) throw new LanguageIntelligenceError("ERR_PRISM_LSP_WORKSPACE", `not a regular file: ${path}`);
      if (ids.has(id)) throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", `the edit names one file twice: ${path}`);
      ids.add(id);
      if (changedSince(record?.stat(path), { size: bytes.byteLength, mtimeMs })) stale.add(path);
      if (isBinaryBuffer(bytes)) throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", `binary file: ${path}`);
      let raw: string;
      try {
        raw = STRICT_UTF8.decode(bytes);
      } catch {
        throw new LanguageIntelligenceError("ERR_PRISM_LSP_UNSUPPORTED", `not valid UTF-8: ${path}`);
      }
      const { bom, text } = stripBom(raw);
      changes.push({ path, before: { bytes, mode: mode ?? 0o644 }, content: bom + applyTextEdits(text, edits) });
    }
    const written = record && new Map<string, FileStat | undefined>();
    try {
      await writeFilesAllOrNothing(context, changes, hostMultiFileOperations, written);
    } catch (error) {
      // `written` holds the files put back, which have a new modification time.
      for (const [path, stat] of written ?? []) if (record?.stat(path) && !stale.has(path)) record.add(path, stat);
      throw error;
    }
    for (const [path, stat] of written ?? []) if (!stale.has(path)) record?.add(path, stat);
  });
}

/**
 * Apply LSP text edits (0-based lines, UTF-16 columns). Every range refers to `content` as given; a column past the
 * end of its line means the end of the line. Overlapping or inverted ranges throw.
 */
export function applyTextEdits(content: string, edits: readonly LanguageTextEdit[]): string {
  const starts = [0];
  const ends: number[] = [];
  for (const { index, 0: eol } of content.matchAll(/\r\n|\n|\r/g)) {
    ends.push(index);
    starts.push(index + eol.length);
  }
  ends.push(content.length);
  const offsetAt = ({ line, character }: { line: number; character: number }) =>
    line < starts.length ? Math.min((starts[line] as number) + character, ends[line] as number) : content.length;

  const spans = edits.map(({ range, newText }) => ({ start: offsetAt(range.start), end: offsetAt(range.end), newText }));
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let at = 0;
  for (const { start, end, newText } of spans) {
    if (start < at || end < start) throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", "the text edits overlap");
    out += content.slice(at, start) + newText;
    at = end;
  }
  return out + content.slice(at);
}

function mapError(error: unknown): never {
  if (error instanceof LanguageIntelligenceError) throw error;
  throw new LanguageIntelligenceError("ERR_PRISM_LSP_SERVER", error instanceof Error ? error.message : String(error));
}

export type {
  CreateLanguageIntelligenceOptions,
  LanguageDiagnostic,
  LanguageIntelligence,
  LanguageIntelligenceLimits,
  LanguageLocation,
  LanguageServerSpec,
  LanguageSymbol,
  LanguageTextEdit,
  LanguageWorkspaceEdit,
} from "./types.js";
export { LanguageIntelligenceError, resolveLanguageIntelligenceLimits } from "./types.js";

import { isAbsolute, relative, resolve, sep } from "node:path";
import { createRealpathCache } from "../../paths.js";
import type { ExecutionPolicy } from "../execution-policy.js";
import { createLanguageIntelligence } from "./intelligence.js";
import type { LanguageIntelligence, LanguageServerSpec } from "./types.js";

/** One directory's language servers, shared by every tool that uses them. */
export interface LanguageHandle {
  /** The live workspace, made on first use and again after a dispose. */
  get(): LanguageIntelligence;
  /** A resolved absolute path as the servers name it; `undefined` outside the workspace. */
  file(absolutePath: string): string | undefined;
  /** The reverse of {@link file}. */
  absolute(file: string): string;
  /** Stops every server; the next use starts them again. Idempotent. */
  dispose(): Promise<void>;
}

export function createLanguageHandle(
  cwd: string,
  options: { readonly servers: Readonly<Record<string, LanguageServerSpec>>; readonly policy?: ExecutionPolicy },
): LanguageHandle {
  let language: LanguageIntelligence | undefined;
  // The tools resolve links in their paths, so the workspace root must be the real one too.
  const realOf = createRealpathCache();
  const root = () => realOf(cwd);
  return {
    get() {
      language ??= createLanguageIntelligence({
        workspaceRoot: root(),
        servers: options.servers,
        ...(options.policy !== undefined ? { policy: options.policy } : {}),
      });
      return language;
    },
    file(absolutePath) {
      const rel = relative(root(), absolutePath);
      return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? undefined : rel.split(sep).join("/");
    },
    absolute: (file) => resolve(root(), file),
    async dispose() {
      const current = language;
      language = undefined;
      await current?.dispose();
    },
  };
}

/** The handles of one agent, by directory. They stay in the map, so a disposed one can start its servers again. */
export function createLanguagePool(servers: Readonly<Record<string, LanguageServerSpec>>) {
  const handles = new Map<string, LanguageHandle>();
  const sessions = new Set<string>();
  return {
    /** The open sessions. */
    sessions,
    for(cwd: string): LanguageHandle {
      let handle = handles.get(cwd);
      if (handle === undefined) {
        handle = createLanguageHandle(cwd, { servers });
        handles.set(cwd, handle);
      }
      return handle;
    },
    /** Stops the servers of each worktree no open session is bound to. Those of `root` serve every unbound session. */
    stopUnused(root: string, boundTo: (sessionId: string) => string | undefined): void {
      const used = new Set([...sessions].map(boundTo));
      for (const [cwd, handle] of handles) {
        if (sessions.size === 0 || (cwd !== root && !used.has(cwd))) void handle.dispose();
      }
    },
  };
}

/** One result line, 1-based like every tool in this package (LSP counts from 0). */
export function formatLocation(location: { readonly file: string; readonly line: number; readonly character: number }): string {
  return `${location.file}:${location.line + 1}:${location.character + 1}`;
}

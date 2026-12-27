/**
 * `@arnilo/prism-tools/coding` — the first-party coding tools as a package.
 *
 * The default export registers the file, search, and shell tools (`read`, `write`, `edit`, `apply_patch`,
 * `notebook_edit`, `grep`, `glob`, `repo_map`, `shell` with `shell_output`, plus `delete`/`move` when the shell is unavailable, or the
 * read subset with `readOnly: true`), the
 * structured git tools, `coding_check` when checks are configured, `diagnostics`, `code_nav` and
 * `rename_symbol` when language servers are, `todo_write` with its `run.end`
 * continuation, and `ask_user_decision` over `host.ui`.
 *
 * Root escapes, read-only violations, and configured `commandRules` denies are hard-denied through
 * one `tool.call` decide handler, so they hold under any approval mode or host `allow` hook. A
 * durable-effect tool fails closed without a host principal. The `coding.targets` service reports the
 * paths and roots of each own-tool call for approval.
 *
 * ```ts
 * import toolsCoding from "@arnilo/prism-tools/coding";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({ model, packages: [toolsCoding({ root: process.cwd() })] });
 * ```
 */

import { resolve } from "node:path";
import { definePackage, type PackageInstance, type ToolDefinition } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import manifest from "../../package.json" with { type: "json" };
import { createAskUserDecisionTool } from "./agent/ask-user-decision.js";
import { junitReportsAvailable } from "./agent/check-reports/index.js";
import { createCodingCheckTool } from "./agent/checks.js";
import { createCodeNavTool, createRenameSymbolTool } from "./agent/code-nav-tool.js";
import { DIAGNOSTIC_DELTA_TOOLS, type DiagnosticViews, withDiagnosticDelta } from "./agent/diagnostic-delta.js";
import { createDiagnosticsTool, serverNameForFile } from "./agent/diagnostics-tool.js";
import { createPdfDocumentReader, hasPdfParsePeer } from "./agent/document-readers/pdf.js";
import type { ForgeCredentialResolverSource } from "./agent/forge/index.js";
import { createGitAwareRepositoryOperations } from "./agent/git-aware-repository.js";
import { type CommitIdentity, resolveCommitIdentity } from "./agent/git-identity.js";
import { createGitTools } from "./agent/git-tools.js";
import { createCodingTools, createReadOnlyTools, type ProcessSandboxBackend, type ToolsOptions } from "./agent/index.js";
import { createLanguagePool } from "./agent/language/handle.js";
import type { DocumentReader } from "./agent/read.js";
import { createReadPathSet, type ReadPathSet } from "./agent/read-path-set.js";
import { languageDocumentSymbols, type RepoMapToolOptions } from "./agent/repo-map-tool.js";
import { findRipgrep } from "./agent/repository/ripgrep.js";
import { getShellConfig, type ShellConfig } from "./agent/shell.js";
import { createBackgroundProcesses } from "./agent/shell-background.js";
import { createSessionSpillStore, type SessionSpillStore } from "./agent/shell-spill.js";
import { createTodoContinuationDecision, createTodoWriteTool } from "./agent/todo.js";
import { createAskUserHostHook } from "./ask-user-host.js";
import { installCheckpoints } from "./checkpoints.js";
import { type ToolsCodingConfig, toolsCodingConfigSchema } from "./config.js";
import { createHardDenyHook, createPathCheck } from "./hard-deny.js";
import { createCodingEventListener } from "./package-events.js";
import { toolRoots } from "./paths.js";
import { withDurablePrincipal } from "./principal-guard.js";
import { compileProtectedPaths } from "./protected-paths.js";
import { type CodingSandboxKind, selectPackageSandbox } from "./sandbox.js";
import { compileCommandRules } from "./security/command-rules.js";
import { createEgressPolicy } from "./security/egress/index.js";
import { createCodingTargets, createSkillRoots } from "./targets.js";
import { createWorkspaceService, createWorktreeRouting, type WorkspaceService, WorkspaceServiceError } from "./workspace/index.js";

// The moved agent and security surfaces keep their names, now behind one entry point.
export * from "./agent/index.js";
export { type AskUserHostHookOptions, createAskUserHostHook } from "./ask-user-host.js";
export type { CheckpointSummary, CodingCheckpointService } from "./checkpoints.js";
export type {
  ToolsCodingCommandRule,
  ToolsCodingConfig,
  ToolsCodingE2BConfig,
  ToolsCodingEgressConfig,
  ToolsCodingEgressRule,
  ToolsCodingForgeConfig,
  ToolsCodingGitConfig,
  ToolsCodingLanguageConfig,
  ToolsCodingLanguageServerConfig,
  ToolsCodingLimitsConfig,
  ToolsCodingPrincipalConfig,
  ToolsCodingReadConfig,
  ToolsCodingRepositoryConfig,
  ToolsCodingSandboxLimitsConfig,
  ToolsCodingShellConfig,
  ToolsCodingTodoConfig,
  ToolsCodingWorkspaceConfig,
} from "./config.js";
export { toolsCodingConfigSchema } from "./config.js";
export { createHardDenyHook, type HardDenyOptions, UNGUARDED_SHELL_ASK } from "./hard-deny.js";
export { CODING_FILE_CHANGED_EVENT, CODING_PERMISSION_DENIED_EVENT } from "./package-events.js";
export type { CodingToolRootsOptions, ReadRootsFn } from "./paths.js";
export {
  compileProtectedPaths,
  DEFAULT_PROTECTED_READ,
  DEFAULT_PROTECTED_WRITE,
  type ProtectedPathDecision,
  type ProtectedPathEntry,
  type ProtectedPathList,
  type ProtectedPathMatch,
  type ProtectedPaths,
  type ProtectedPathsConfig,
} from "./protected-paths.js";

/**
 * The service a policy package (`approval`, `governance`) provides to say it decides tool calls, so
 * the host filesystem `shell` guard stands down. Its value is a marker `{ package: <name> }`.
 */
export const TOOL_POLICY_SERVICE = "tool-policy";
export {
  durablePrincipalError,
  ERR_PRISM_CODING_PRINCIPAL_MISMATCH,
  ERR_PRISM_CODING_PRINCIPAL_REQUIRED,
  isDurableCall,
  withDurablePrincipal,
} from "./principal-guard.js";
export { type CodingSandboxKind, type SelectedCodingSandbox, selectCodingSandbox } from "./sandbox.js";
export * from "./security/index.js";
export {
  CODING_TOOL_NAMES,
  type CodingTargets,
  type CodingTargetsFn,
  type CodingTargetsOptions,
  createCodingTargets,
} from "./targets.js";
export * from "./workspace/index.js";

/** The `coding.forge` service: a ref-only credential source a forge adapter resolves per call. */
export interface CodingForgeService {
  readonly name: string;
  readonly resolver: ForgeCredentialResolverSource["resolver"];
}

/** The PDF reader `read.documents.pdf` asks for, or a note naming the missing peer. */
async function pdfReader(config: ToolsCodingConfig["read"], note: (message: string) => void): Promise<DocumentReader | undefined> {
  const { pdf, maxInputBytes } = config?.documents ?? {};
  if (pdf !== true) return undefined;
  if (await hasPdfParsePeer()) return createPdfDocumentReader(maxInputBytes !== undefined ? { maxInputBytes } : {});
  note("read.documents.pdf needs the optional pdf-parse peer");
  return undefined;
}

function languageSandboxNote(sandbox: CodingSandboxKind, containment: "host" | "sandbox"): string {
  return containment === "sandbox"
    ? `diagnostics, code_nav and rename_symbol are not registered: language servers run on the host and cannot see the files of sandbox "${sandbox}"`
    : "language servers run on the host, outside the sandbox";
}

async function noteMissingJunitPeer(checks: ToolsCodingConfig["checks"], note: (message: string) => void): Promise<void> {
  const names = Object.entries(checks ?? {}).flatMap(([name, check]) => (check.report?.format === "junit" ? [name] : []));
  if (names.length === 0 || (await junitReportsAvailable())) return;
  note(
    `checks ${names.join(", ")}: junit reports need the optional fast-xml-parser peer; without it results carry reportError "report_unavailable"`,
  );
}

const definition = definePackage<ToolsCodingConfig>({
  name: "@arnilo/prism-tools/coding",
  version: manifest.version,
  description:
    "File, search, shell, git, check, todo, and ask-user coding tools with declared effects, in-tool containment, and tool.call hard denies.",
  requires: { api: 4 },
  capabilities: ["host-ui", "credentials"],
  config: toolsCodingConfigSchema,
  setup: async (prism) => {
    const root = prism.config.root;
    if (typeof root !== "string" || root.length === 0) {
      throw new Error("prism-tools-coding: config needs root (the workspace root the file tools operate in)");
    }
    const readOnly = prism.config.readOnly === true;
    const commandRules = compileCommandRules(prism.config.commandRules);
    const sandbox: CodingSandboxKind = prism.config.sandbox ?? "none";
    const principalId = prism.config.principal?.id;

    if (prism.config.egress !== undefined) {
      try {
        createEgressPolicy({
          allow: prism.config.egress.allow?.map((rule) => ({
            host: rule.host,
            port: rule.port,
            protocol: rule.protocol ?? "https",
            ...(rule.allowPrivate !== undefined ? { allowPrivate: rule.allowPrivate } : {}),
          })),
          presets: prism.config.egress.presets,
        });
      } catch (error) {
        throw new Error(`prism-tools-coding: invalid egress config: ${errorMessage(error)}`);
      }
      if (sandbox === "none") {
        prism.status.note("warn", "egress config has no effect without a sandbox backend");
      }
    }

    // Compiled once; an invalid host entry fails the load naming it.
    const protectedPaths = compileProtectedPaths(prism.config.protectedPaths);
    const options: ToolsOptions = {};
    // `grep`/`glob` walking a directory skip read-protected files (a named file is the hook's call).
    const { ripgrep: ripgrepMode, ...repositoryLimits } = prism.config.repository ?? {};
    options.repository = {
      ...repositoryLimits,
      skipPath: (relativePath) => protectedPaths.read.match(relativePath) !== undefined,
    };
    if (prism.config.ceilings !== undefined) options.ceilings = prism.config.ceilings;
    if (prism.config.shell?.timeoutMs !== undefined) options.shell = { timeout: prism.config.shell.timeoutMs / 1000 };

    // Resolved once, never from the model; host tools only (a sandbox searches inside its backend).
    const ripgrepPath = ripgrepMode === "off" ? undefined : findRipgrep();

    let toolRoot = resolve(root);
    let shellAvailable = prism.config.shell?.enabled !== false;

    // One shell resolution at setup; every local shell, background process, and the native sandbox use it.
    let hostShell: ShellConfig | undefined;
    if (shellAvailable && !readOnly) {
      try {
        hostShell = getShellConfig(prism.config.shell?.path);
      } catch (error) {
        throw new Error(`prism-tools-coding: invalid shell.path: ${errorMessage(error)}`);
      }
      options.shell = { ...(options.shell ?? {}), shell: hostShell };
    }
    // Spilled shell output (plan 258 Task 2): one directory per agent, one per session, made on the
    // first spill, readable by that session's `read`/`grep`, removed with the session and the agent.
    let spill: SessionSpillStore | undefined;
    if (shellAvailable && !readOnly) {
      const store = createSessionSpillStore({
        ...(prism.config.limits?.maxSpillBytesPerSession !== undefined
          ? { maxBytesPerSession: prism.config.limits.maxSpillBytesPerSession }
          : {}),
      });
      spill = store;
      options.shell = { ...(options.shell ?? {}), spillDir: store };
      prism.onDispose(() => store.dispose());
      prism.hooks.on("session.closed", (event) => store.removeSession(event.sessionId), { id: "shell-spill" });
    }
    // The file tools' lifecycle events become package events with root-relative paths, and
    // `requireReadBeforeWrite` and `staleWrites` share one read record per session, dropped with it (plan 258 Task 4, plan 275 Task 6).
    const requireReadBeforeWrite = prism.config.requireReadBeforeWrite === true;
    const staleWrites = prism.config.staleWrites ?? "off";
    let readPathSet: ((sessionId: string) => ReadPathSet) | undefined;
    if (requireReadBeforeWrite || staleWrites === "refuse") {
      const readPaths = new Map<string, ReadPathSet>();
      readPathSet = (sessionId) => {
        let set = readPaths.get(sessionId);
        if (set === undefined) {
          set = createReadPathSet();
          readPaths.set(sessionId, set);
        }
        return set;
      };
      prism.hooks.on("session.closed", (event) => void readPaths.delete(event.sessionId), { id: "read-before-write" });
    }
    const note = (message: string) => prism.status.note("info", message);
    const documentReader = await pdfReader(prism.config.read, note);
    const fileToolOptions = (
      cwd: () => string,
    ): Pick<ToolsOptions, "read" | "write" | "edit" | "applyPatch" | "notebookEdit" | "delete" | "move"> => {
      const onEvent = createCodingEventListener(
        (name, data) => prism.events.emit(name, data),
        () => [cwd(), ...(options.roots ?? [])],
      );
      const recorded = readPathSet !== undefined ? { readPathSet } : {};
      const guarded = readPathSet !== undefined ? { requireReadBeforeWrite, staleWrites, readPathSet } : {};
      return {
        read: {
          ...(readPathSet !== undefined ? { readPathSet, staleWrites } : {}),
          ...(documentReader !== undefined ? { documentReader } : {}),
        },
        write: { onEvent, ...guarded },
        edit: { onEvent, ...guarded },
        applyPatch: { onEvent, ...guarded, ...(options.ceilings !== undefined ? { ceilings: options.ceilings } : {}) },
        notebookEdit: { onEvent, ...guarded },
        delete: { onEvent, ...recorded },
        move: { onEvent, ...recorded },
      };
    };

    // The language tools (plan 189 Task 10, plan 275 Task 5): opt-in, one language workspace per cwd,
    // servers start on the first use.
    const languageServers = prism.config.language?.servers ?? {};
    const diagnosticsEnabled = Object.keys(languageServers).length > 0;
    const languages = createLanguagePool(languageServers);
    /** `repo_map` asks the servers only where the tools run on the host tree they see. */
    const documentSymbolsOf = (cwd: string): Pick<RepoMapToolOptions, "documentSymbols"> =>
      diagnosticsEnabled ? { documentSymbols: languageDocumentSymbols(languages.for(cwd), languageServers) } : {};

    let filesystemIsolated = false;
    let container: import("./security/sandbox.js").DisposableSandbox | undefined;
    let sandboxTools: readonly ToolDefinition[] | undefined;
    let processBackend: ProcessSandboxBackend | undefined;
    // A container backend's root exists only inside it, so the hook checks paths lexically (plan 242 Task 5).
    let containment: "host" | "sandbox" = "host";

    const skillRoots = createSkillRoots(() => prism.skills.list());
    if (sandbox !== "none") {
      let e2bApiKey: string | undefined;
      if (sandbox === "e2b" && prism.config.e2b !== undefined) {
        // A failed resolve is the same as no key: the backend fails closed with a note naming the field.
        e2bApiKey = await prism.credentials.resolve(prism.config.e2b.apiKey).then(
          (secret) => (secret?.value ? secret.value : undefined),
          () => undefined,
        );
        if (e2bApiKey === undefined) prism.status.note("warn", "e2b.apiKey did not resolve to a value");
      }
      const selected = await selectPackageSandbox(
        sandbox,
        {
          root,
          ...(sandbox === "docker" && prism.config.docker ? { docker: prism.config.docker, roots: prism.config.roots ?? [] } : {}),
          ...(sandbox === "local" ? { local: prism.config.local ?? {}, roots: prism.config.roots ?? [], skillRoots } : {}),
          repository: options.repository,
          readOnly,
          ...(hostShell !== undefined ? { shell: hostShell } : {}),
          ...(prism.config.sandboxLimits !== undefined ? { limits: prism.config.sandboxLimits } : {}),
          ...(spill !== undefined ? { spillDir: spill } : {}),
          fileTools: {
            ...fileToolOptions(() => toolRoot),
            repoMap: {
              ...(options.ceilings !== undefined ? { ceilings: options.ceilings } : {}),
              ...(sandbox === "native" ? documentSymbolsOf(toolRoot) : {}),
            },
          },
          ...(sandbox === "e2b"
            ? {
                e2b: {
                  ...(e2bApiKey !== undefined ? { apiKey: e2bApiKey } : {}),
                  ...(prism.config.e2b?.template !== undefined ? { template: prism.config.e2b.template } : {}),
                },
              }
            : {}),
        },
        (adapter) => {
          container = adapter;
        },
      );
      for (const warning of selected.warnings) prism.status.note("warn", warning);
      if (selected.close !== undefined) prism.onDispose(selected.close);
      if (selected.shellOperations !== undefined || selected.tools !== undefined) {
        if (selected.shellOperations) {
          options.shell = {
            ...options.shell,
            operations: selected.shellOperations,
            envAllowlist: [],
            shellFamily: hostShell?.family ?? "sh",
          };
        } else sandboxTools = selected.tools;
        filesystemIsolated = selected.capabilities?.filesystemIsolated === true;
        toolRoot = selected.toolRoot;
        processBackend = selected.processes;
        containment = selected.containment;
      } else {
        shellAvailable = false;
      }
    }

    // `delete`/`move` are the no-shell substitutes (plan 189 Task 8), so the set depends on this.
    options.shellAvailable = shellAvailable;
    // Each host tool contains its own paths against the same roots the hook checks (plan 253 Task 4):
    // the extra roots for every tool, and each skill's directory for `read`. A container sees only
    // its own root, so neither is offered there.
    if (containment === "host" && sandboxTools === undefined) {
      if (prism.config.roots !== undefined && prism.config.roots.length > 0)
        options.roots = prism.config.roots.map((extra) => resolve(extra));
      const store = spill;
      options.readRoots =
        store === undefined
          ? skillRoots
          : (context) => {
              const dir = store.sessionDir(context?.sessionId);
              return dir === undefined ? skillRoots() : [...skillRoots(), dir];
            };
    }
    // The hook lets `read`/`grep` into the calling session's spill directory, only where the host tools run.
    const spillStore = containment === "host" && sandboxTools === undefined ? spill : undefined;
    const sessionReadRoots =
      spillStore === undefined
        ? undefined
        : (sessionId: string | undefined) => {
            const dir = spillStore.sessionDir(sessionId);
            return dir === undefined ? [] : [dir];
          };

    // Background processes (plan 189 Task 9): one lazy runtime shared by every worktree's tool set.
    // Nothing is constructed in the process library until the first background call.
    const background =
      shellAvailable && !readOnly && (sandbox === "none" || processBackend !== undefined)
        ? createBackgroundProcesses({
            maxProcesses: prism.config.shell?.background?.maxProcesses,
            ...(prism.config.ceilings !== undefined ? { ceilings: prism.config.ceilings } : {}),
            // A container backend runs its own image's `/bin/sh`, not the host's shell.
            shell:
              (processBackend !== undefined && sandbox !== "local") || hostShell === undefined
                ? { shell: "/bin/sh", args: ["-c"], family: "sh" }
                : hostShell,
            ...(processBackend !== undefined ? { sandbox: processBackend } : {}),
            ...(spill !== undefined ? { spillDir: spill } : {}),
          })
        : undefined;
    if (background !== undefined) {
      options.shell = { ...(options.shell ?? {}), background };
      const runtime = background;
      prism.onDispose(() => runtime.dispose());
    }

    if (diagnosticsEnabled && sandbox !== "none") {
      prism.status.note("warn", languageSandboxNote(sandbox, containment));
    }
    // One commit identity at setup (plan 242 Task 4): `git_commit` and worktree commits agree, and
    // with none `git_commit` is not offered rather than failing on every call.
    const gitToolsEnabled = !readOnly && sandboxTools === undefined && prism.config.git?.enabled !== false;
    // Worktrees are host git checkouts; a container backend's `/workspace` is not on the host, so
    // the workspace service is not served there (plan 242 Task 5).
    const workspaceEnabled = prism.config.workspace?.enabled !== false && containment === "host";
    if (prism.config.workspace?.enabled !== false && containment === "sandbox") {
      prism.status.note("info", `workspace service unavailable: worktrees are host checkouts and sandbox "${sandbox}" runs in a container`);
    }
    let commitIdentity: CommitIdentity | undefined;
    if (gitToolsEnabled || workspaceEnabled) {
      const configured = prism.config.git?.commitIdentity;
      commitIdentity = await resolveCommitIdentity({ cwd: toolRoot, ...(configured !== undefined ? { configured } : {}) });
      if (gitToolsEnabled && commitIdentity === undefined) {
        prism.status.note(
          "info",
          "git_commit is not registered: no commit identity (set git.commitIdentity or git config user.name/user.email)",
        );
      }
    }
    const diagnosticViews: DiagnosticViews = new Map();
    const failedServers = new Set<string>();
    const onServerFailure = (server: string, message: string) => {
      if (failedServers.has(server)) return;
      failedServers.add(server);
      prism.status.note("warn", `language server ${server}: ${message}`);
    };
    const checkPath = createPathCheck();
    /** `set` with the language tools of `cwd`. The servers see the host tree, so a container gets none. */
    const withLanguage = (cwd: string, set: readonly ToolDefinition[]): readonly ToolDefinition[] => {
      if (!diagnosticsEnabled || containment === "sandbox") return set;
      const language = languages.for(cwd);
      const shared = { language, ...(options.roots !== undefined ? { roots: options.roots } : {}) };
      const reads = [
        createDiagnosticsTool(cwd, { servers: languageServers, language, onServerFailure }).tool,
        createCodeNavTool(cwd, {
          ...shared,
          checkRead: (path) => checkPath(path, toolRoots(cwd, options.roots), protectedPaths.read),
        }),
      ];
      if (readOnly) return [...set, ...reads];
      const rename = createRenameSymbolTool(cwd, {
        ...shared,
        checkWrite: (path) => checkPath(path, toolRoots(cwd, options.roots), protectedPaths.write),
        onEvent: fileToolOptions(() => cwd).edit?.onEvent,
        ...(readPathSet !== undefined ? { readPathSet } : {}),
      });
      const all = [...set, ...reads, rename];
      if (prism.config.language?.diagnosticsOnEdit === false) return all;
      const delta = {
        ...shared,
        serves: (file: string) => serverNameForFile(languageServers, file) !== undefined,
        settleMs: prism.config.language?.deltaSettleMs ?? 500,
        views: diagnosticViews,
        onFailure: (file: string, message: string) => onServerFailure(serverNameForFile(languageServers, file) ?? file, message),
      };
      return all.map((tool) => (DIAGNOSTIC_DELTA_TOOLS.has(tool.name) ? withDiagnosticDelta(tool, cwd, delta) : tool));
    };

    /**
     * The cwd-taking tools for one directory: `toolRoot` at setup, and once per worktree for a
     * session bound to one (plan 165 Task 7). A sandbox backend's own set is not per-cwd.
     */
    const cwdTools = (cwd: string): readonly ToolDefinition[] => {
      if (sandboxTools !== undefined) return withLanguage(cwd, sandboxTools);
      // Host `grep` (plan 258 Task 9): `rg` when found at setup; otherwise, and for a search `rg`
      // cannot run, the JS scan, which enumerates through `git ls-files` in a git work tree.
      const operations = createGitAwareRepositoryOperations(cwd, { limits: repositoryLimits });
      const grep = { operations, ...(ripgrepPath !== undefined ? { ripgrepPath } : {}) };
      const repoMap = { operations, ...documentSymbolsOf(cwd) };
      const cwdOptions: ToolsOptions = { ...options, ...fileToolOptions(() => cwd), grep, repoMap };
      let set = readOnly ? createReadOnlyTools(cwd, cwdOptions) : createCodingTools(cwd, cwdOptions);
      // Git and checks can mutate, so read-only mode keeps only the read tools.
      if (!readOnly) {
        if (gitToolsEnabled) {
          const git = createGitTools(cwd, {
            ...options,
            allowStash: prism.config.checkpoints?.enabled === false,
            ...(commitIdentity !== undefined ? { commitIdentity } : {}),
          });
          set = [...set, ...(commitIdentity !== undefined ? git : git.filter((tool) => tool.name !== "git_commit"))];
        }
        if (prism.config.checks !== undefined && Object.keys(prism.config.checks).length > 0) {
          set = [...set, createCodingCheckTool(cwd, { checks: prism.config.checks })];
        }
      }
      if (!shellAvailable) set = set.filter((tool) => tool.name !== "shell");
      return withLanguage(cwd, set);
    };

    let tools = cwdTools(toolRoot);
    if (!readOnly && sandboxTools === undefined) await noteMissingJunitPeer(prism.config.checks, note);

    // Todo and ask_user take no cwd, so they are registered once rather than once per worktree.
    if (!readOnly) {
      const todoEnabled = prism.config.todo?.enabled !== false;
      if (todoEnabled) tools = [...tools, createTodoWriteTool()];
      if (todoEnabled && prism.config.todo?.continueOnOpen !== false) {
        prism.hooks.on(
          "run.end",
          createTodoContinuationDecision({
            onNoProgressStop: (info) =>
              prism.events.emit("todo.no-progress-stop", { open: info.openTodos.length, noProgress: info.noProgress }),
          }),
          { id: "todo" },
        );
      }
      const ui = prism.host.ui;
      tools = [...tools, createAskUserDecisionTool({ ui })];
      prism.hooks.on("tool.call", createAskUserHostHook({ ui }), { id: "ask-user" });
    }

    let workspaceService: WorkspaceService | undefined;
    const stopUnusedLanguage = () => languages.stopUnused(toolRoot, (id) => workspaceService?.worktree.bound(id)?.path);
    if (workspaceEnabled) {
      try {
        const workspace = await createWorkspaceService({
          root: toolRoot,
          sandboxed: sandbox !== "none",
          onEvent: stopUnusedLanguage,
          ...(commitIdentity !== undefined ? { commitIdentity } : {}),
          ...(prism.config.workspace?.worktreeRoot !== undefined ? { worktreeRoot: prism.config.workspace.worktreeRoot } : {}),
          ...(prism.config.workspace?.maxWorktrees !== undefined ? { maxWorktrees: prism.config.workspace.maxWorktrees } : {}),
          ...(prism.config.workspace?.diff !== undefined ? { diff: prism.config.workspace.diff } : {}),
        });
        workspaceService = workspace;
        prism.services.provide("workspace", workspace);
      } catch (error) {
        // Outside a git repository there is no worktree to hand out; say so and serve no service.
        if (error instanceof WorkspaceServiceError && error.code === "workspace_not_git") {
          prism.status.note("info", `workspace service unavailable: ${error.message}`);
        } else {
          throw error;
        }
      }
    }

    // Approval and the hard-deny hook follow the session's worktree, when it has one. A container
    // cannot see host roots or skill directories, so neither is offered as a root there.
    const extraRoots = prism.config.roots ?? [];
    if (containment === "sandbox" && extraRoots.length > 0) {
      prism.status.note("warn", `roots are not offered with sandbox "${sandbox}": the container sees only ${toolRoot}`);
    }
    const targets = createCodingTargets(
      toolRoot,
      containment === "sandbox" ? [] : extraRoots,
      workspaceService,
      containment === "sandbox" ? undefined : () => prism.skills.list(),
      {
        // Host `read` (no sandbox operations) tries the tool's variant fallbacks; the check must too.
        hostReads: sandboxTools === undefined,
        containment,
      },
    );
    prism.services.provide("coding.targets", targets);
    // A shell with host filesystem access asks unless a policy package decides (plan 233 Task 3). The service is
    // read per call, so a policy package listed after this one still takes over.
    // A `shell` the host removed (`disable.tools`) never runs, so it is never asked about: the effective
    // tool list is fixed after setup and read once, on the first gated call.
    const guard = prism.config.guard ?? "auto";
    let shellActive: boolean | undefined;
    const shouldAsk =
      guard === "auto" && !filesystemIsolated
        ? () => {
            shellActive ??= prism.tools.list().some((tool) => tool.name === "shell" && tool.package === "@arnilo/prism-tools/coding");
            return shellActive && prism.services.consume<unknown>(TOOL_POLICY_SERVICE) === undefined;
          }
        : undefined;
    prism.hooks.on(
      "tool.call",
      createHardDenyHook({
        targets,
        readOnly,
        commandRules,
        protectedPaths,
        containment,
        ...(shouldAsk ? { shouldAsk } : {}),
        ...(sessionReadRoots ? { sessionReadRoots } : {}),
        ...(options.ceilings?.patchFiles !== undefined ? { maxPatchFiles: options.ceilings.patchFiles } : {}),
      }),
      {
        id: "hard-deny",
      },
    );

    // One routing wrapper at registration: a bound session's tools run in its worktree.
    const routing =
      workspaceService !== undefined && sandboxTools === undefined
        ? createWorktreeRouting({ base: tools, create: cwdTools, workspace: workspaceService })
        : undefined;
    if (routing !== undefined) {
      prism.hooks.on("session.closed", (event) => routing.forget(event.sessionId), { id: "workspace-routing" });
    }

    if (prism.config.forge !== undefined) {
      const ref = prism.config.forge.token;
      const service: CodingForgeService = {
        name: "github",
        resolver: {
          resolve: async () => await prism.credentials.resolve(ref),
        },
      };
      prism.services.provide("coding.forge", service);
    }

    if (diagnosticsEnabled) {
      prism.hooks.on(
        "session.opened",
        (event) => {
          languages.sessions.add(event.sessionId);
        },
        { id: "language-open" },
      );
      prism.hooks.on(
        "session.closed",
        (event) => {
          languages.sessions.delete(event.sessionId);
          diagnosticViews.delete(event.sessionId);
          stopUnusedLanguage();
        },
        { id: "language-servers" },
      );
    }

    const checkpointTool = await installCheckpoints(
      prism,
      (sessionId) => [workspaceService?.worktree.bound(sessionId)?.path ?? toolRoot, ...(options.roots ?? [])],
      protectedPaths,
      container,
    );
    let shellRegistered = false;
    for (const tool of routing?.tools ?? tools) {
      if (!shellAvailable && tool.name === "shell") continue;
      if (tool.name === "shell") shellRegistered = true;
      prism.tools.register(withDurablePrincipal(checkpointTool?.(tool) ?? tool, principalId));
    }
    if (background !== undefined && shellRegistered) {
      // `shell_output` itself is part of the shell tool set; this is only the kill switch.
      prism.hooks.on("session.closed", (event) => background.killSession(event.sessionId), { id: "shell-background" });
    }
    if (shellRegistered && hostShell !== undefined && sandbox !== "e2b" && sandbox !== "docker") {
      prism.status.note("info", `shell runs commands in ${hostShell.shell} (POSIX shell, ${hostShell.family ?? "sh"})`);
    }
    if (shellRegistered && !filesystemIsolated && sandbox !== "none") {
      prism.status.note(
        "warn",
        guard === "off"
          ? "shell runs with network isolation only and guard is off; no ask unless a policy package decides"
          : "shell runs with network isolation only; it asks before each command unless a policy package decides",
      );
    } else if (sandbox === "none" && shellRegistered) {
      prism.status.note(
        "warn",
        guard === "off"
          ? "shell runs on the host without a sandbox and guard is off; no ask unless a policy package decides"
          : "shell asks before each command; add @arnilo/prism-extensions/approval or a filesystem-isolating sandbox to change that",
      );
    }
  },
});

/** The package definition. Pass config through `packageConfig` or use {@link toolsCoding}. */
export default definition;

/** The package with config baked in, for `packages: [toolsCoding({ root })]`. */
export function toolsCoding(config: ToolsCodingConfig): PackageInstance {
  return definition(config);
}

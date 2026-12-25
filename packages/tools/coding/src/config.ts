import type { JsonSchema } from "@arnilo/prism";
import type { NamedCheckDefinition } from "./agent/checks.js";
import type { CodingArgCeilings } from "./agent/limits.js";
import type { RepositoryLimitOptions } from "./agent/repository/types.js";
import type { ProtectedPathsConfig } from "./protected-paths.js";
import type { CodingSandboxKind } from "./sandbox.js";
import type { LocalSandboxConfig } from "./security/local-sandbox.js";

/** Shell tool settings. `enabled: false` registers every other tool but not `shell`. */
export interface ToolsCodingShellConfig {
  /** Default `true`. When `false`, `shell` is not registered. */
  readonly enabled?: boolean;
  /** Default wall timeout in milliseconds. Converted to the tool's seconds option. */
  readonly timeoutMs?: number;
  /**
   * The shell commands run in. Must be an executable file, or the load fails. Default:
   * `/bin/bash`, else `bash` on `PATH`, else `$SHELL` when it is bash/zsh/sh/dash/ksh, else `sh`.
   */
  readonly path?: string;
  /** Background processes from `shell({ background: true })` (plan 189 Task 9). */
  readonly background?: ToolsCodingShellBackgroundConfig;
}

/** Background-process settings. `shell_output` reads, waits on, and kills these. */
export interface ToolsCodingShellBackgroundConfig {
  /** Live background processes per session. Default 4, hard 16. */
  readonly maxProcesses?: number;
}

/**
 * One JSON command rule. `match` written as `/pattern/` or `/pattern/i` is compiled as a regular
 * expression at setup (max 512 characters, no nested quantifiers; an invalid one fails the load);
 * any other string is a substring match. Every matching rule is considered and the strictest
 * decision wins (`deny` > `requireApproval` > `allow`); the built-in denies run first and no rule
 * overrides them.
 */
export interface ToolsCodingCommandRule {
  readonly match: string;
  readonly decision: "allow" | "deny" | "requireApproval";
  readonly reason?: string;
}

/** One egress allow entry, as `createEgressPolicy` accepts it. */
export interface ToolsCodingEgressRule {
  readonly host: string;
  readonly port: number;
  readonly protocol?: "http" | "https";
  readonly allowPrivate?: boolean;
}

/** Egress allow-list for sandboxed shells. Validated with `createEgressPolicy`. */
export interface ToolsCodingEgressConfig {
  readonly allow?: readonly ToolsCodingEgressRule[];
  readonly presets?: readonly ("npm-registry" | "github")[];
}

/** One language server. Mirrors `LanguageServerSpec`; the model never supplies `command`. */
export interface ToolsCodingLanguageServerConfig {
  readonly command: string;
  readonly args?: readonly string[];
  /** LSP language ids the server handles (`typescript`, `typescriptreact`, `python`, …). */
  readonly languages: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** Language servers behind the opt-in `diagnostics`, `code_nav` and `rename_symbol` tools. No servers means none of them. */
export interface ToolsCodingLanguageConfig {
  readonly servers?: Readonly<Record<string, ToolsCodingLanguageServerConfig>>;
  /** End `write`, `edit`, `apply_patch` and `rename_symbol` results with the diagnostics the change added and resolved. Default `true`. */
  readonly diagnosticsOnEdit?: boolean;
  /** Longest wait for diagnostics, per mutating call on a file a server handles. Default 500 ms, 1 to 5,000. */
  readonly deltaSettleMs?: number;
}

/** Structured git tools. `enabled: false` registers no `git_*` tool. Default `{ enabled: true }`. */
export interface ToolsCodingGitConfig {
  readonly enabled?: boolean;
  /**
   * The author `git_commit` and workspace worktree commits use. Default: the repository's
   * `user.name`/`user.email`, else the user's global ones. With none, `git_commit` is not registered.
   */
  readonly commitIdentity?: { readonly name: string; readonly email: string };
}

/** `todo_write` and its `run.end` continuation. `continueOnOpen: false` keeps the tool, drops the hook. */
export interface ToolsCodingTodoConfig {
  readonly enabled?: boolean;
  readonly continueOnOpen?: boolean;
}

/** The `workspace` service: disposable git worktrees for delegated coding work (plan 165 Task 6). */
export interface ToolsCodingWorkspaceConfig {
  /** Default `true`. When `false`, no `workspace` service is provided. */
  readonly enabled?: boolean;
  /** Where worktrees are created. Default: a per-repository directory under the OS temp dir. */
  readonly worktreeRoot?: string;
  /** Maximum active worktrees. Default 4, hard cap 16. */
  readonly maxWorktrees?: number;
  /** `diff` bounds. Defaults 200 files and 1 MiB per file. */
  readonly diff?: {
    readonly maxFiles?: number;
    readonly maxBytes?: number;
  };
}

/** The principal durable-effect tools require. Opaque; governance verifies it in Phase 9. */
export interface ToolsCodingPrincipalConfig {
  readonly id: string;
}

/** Forge credential ref (never a literal). Resolved through `prism.credentials.resolve`. */
export interface ToolsCodingForgeConfig {
  /** `env:NAME` or `keyring:NAME`; a literal fails config validation. */
  readonly token: string;
}

/** The `e2b` backend's credential (plan 242 Task 5). Resolved through `prism.credentials.resolve`. */
export interface ToolsCodingE2BConfig {
  /** `env:NAME` or `keyring:NAME`; a literal fails config validation. */
  readonly apiKey: string;
  /** E2B template id. Default: E2B's base template. */
  readonly template?: string;
}

/** Limits for the sandbox the package builds (plan 242 Task 7). */
export interface ToolsCodingSandboxLimitsConfig {
  /** Lifetime exec cap (integer, at least 1). Default: uncapped. */
  readonly maxCommands?: number;
}

/** Shared repository limits for `grep`, `glob` and `repo_map`, and the host `grep` engine. */
export type ToolsCodingRepositoryConfig = RepositoryLimitOptions & {
  /**
   * `"auto"` (default): host `grep` runs `rg --json` when `rg` is on an absolute `PATH` entry at
   * setup, honouring `.gitignore`, `.ignore` and `.rgignore`. `"off"`: the JS scan only, which in a
   * git work tree enumerates through `git ls-files` (plan 258 Task 9).
   */
  readonly ripgrep?: "auto" | "off";
};

/** Documents `read` returns as text. */
export interface ToolsCodingReadConfig {
  readonly documents?: {
    /** Extract PDF text with the optional `pdf-parse` peer. Default `false`. */
    readonly pdf?: boolean;
    /** Largest document read, in bytes. Default 33,554,432 (32 MiB). */
    readonly maxInputBytes?: number;
  };
}

/** Validated `packageConfig` for `@arnilo/prism-tools/coding`. */
export interface ToolsCodingConfig {
  /** The workspace root the file tools operate in. Required; checked in `setup` with a naming error. */
  readonly root: string;
  /** Extra roots that the `coding.targets` service (Task 4) reports alongside `root`. */
  readonly roots?: readonly string[];
  /** Registers only the read tools: `read`, `grep`, `glob`, `repo_map`, and the reading language tools. Default `false`. */
  readonly readOnly?: boolean;
  /**
   * `write`, `edit`, `apply_patch` and `notebook_edit` refuse a path the session has not `read` first, unless the call passes
   * `force: true` (a new file needs it too; plan 258 Task 4). Default `false`.
   */
  readonly requireReadBeforeWrite?: boolean;
  /**
   * `"refuse"`: `write`, `edit`, `apply_patch` and `notebook_edit` refuse a file whose size or modification
   * time differs from when the session last read or wrote it, unless the call passes `force: true`. Default `"off"`.
   */
  readonly staleWrites?: "refuse" | "off";
  /** What `read` extracts beyond text and images. Default: nothing. */
  readonly read?: ToolsCodingReadConfig;
  readonly checkpoints?: {
    readonly enabled?: boolean;
    readonly dir?: string;
    readonly maxBytes?: number;
    readonly keep?: "session" | "none";
  };
  readonly shell?: ToolsCodingShellConfig;
  readonly repository?: ToolsCodingRepositoryConfig;
  /** Structured git tools. Default `{ enabled: true }`. */
  readonly git?: ToolsCodingGitConfig;
  /** Language servers for `diagnostics`, `code_nav`, `rename_symbol` and the diagnostics on edits. Default: none. */
  readonly language?: ToolsCodingLanguageConfig;
  /** Named check commands for `coding_check`. No checks means no tool. */
  readonly checks?: Readonly<Record<string, NamedCheckDefinition>>;
  /** `todo_write` plus the `run.end` continuation. Default `{ enabled: true, continueOnOpen: true }`. */
  readonly todo?: ToolsCodingTodoConfig;
  /** Principal durable-effect tools require; when absent they fail closed. */
  readonly principal?: ToolsCodingPrincipalConfig;
  /** Forge credential ref; resolved only through `prism.credentials.resolve`. */
  readonly forge?: ToolsCodingForgeConfig;
  /** Shell/file backend. Default `"none"` (local). */
  readonly sandbox?: CodingSandboxKind;
  readonly local?: LocalSandboxConfig;
  readonly docker?: {
    readonly image: string;
    readonly executable?: string;
    readonly user?: string;
    readonly network?: "none";
    readonly onClose?: "discard" | "export";
    readonly exportDir?: string;
  };
  /** The API key ref (and template) for `sandbox: "e2b"`; without it that backend fails closed. */
  readonly e2b?: ToolsCodingE2BConfig;
  /**
   * Resource limits for the sandbox the package builds (plan 242 Task 7). `maxCommands` caps every
   * exec (file tools and `shell`) over the agent's lifetime. Default: no cap; the host's value is the cap.
   */
  readonly sandboxLimits?: ToolsCodingSandboxLimitsConfig;
  /**
   * With `"auto"` (default), no filesystem isolation and no package providing
   * the `tool-policy` service, `shell` asks through `tool.call` before each command. `"off"` adds no ask.
   */
  readonly guard?: "auto" | "off";
  /**
   * Command rules for `shell`, matched on the raw line and on each simple command's lexed words
   * (quotes and backslashes removed, `env`/`git -C` prefixes skipped). `deny` wins over any approval;
   * `requireApproval` asks (also under `approval` `auto`); `allow` removes the guard's ask only when
   * every simple command matched an `allow` rule. They are a policy for prompts and asks: without a
   * sandbox they are advisory (a determined command can still be spelled another way), and the
   * sandbox is the control.
   */
  readonly commandRules?: readonly ToolsCodingCommandRule[];
  /** Egress allow-list for sandboxed shells. */
  readonly egress?: ToolsCodingEgressConfig;
  /** Disposable git worktrees for delegated coding work. Default `{ enabled: true }`. */
  readonly workspace?: ToolsCodingWorkspaceConfig;
  /**
   * Host-only ceilings on values the model passes as tool arguments (plan 239 Task 5): `searchMatches`,
   * `searchContextLines`, `repoResults`, `repoDepth`, `shellTimeoutSeconds`, `backgroundWaitSeconds`,
   * `recursiveDeleteEntries`, `patchFiles`, `repoMapFiles`, `repoMapBytes`. Each defaults to the shipped value; the model never raises one.
   */
  readonly ceilings?: CodingArgCeilings;
  /**
   * Protected paths inside the roots (plan 242 Task 3): entries added to the shipped read and write
   * lists (`DEFAULT_PROTECTED_READ`, `DEFAULT_PROTECTED_WRITE`). A match asks (or denies, per entry);
   * the defaults can not be removed, and `guard: "off"` or a policy package does not turn them off.
   */
  readonly protectedPaths?: ProtectedPathsConfig;
  /** Host limits on what the package keeps (plan 258 Task 2). */
  readonly limits?: ToolsCodingLimitsConfig;
}

/** Host limits on what the package keeps. */
export interface ToolsCodingLimitsConfig {
  /**
   * Bytes of spilled shell output kept per session; past it the session's oldest spill files are
   * deleted after each new one (one command still stops at its own 64 MiB). Default 268,435,456 (256 MiB).
   */
  readonly maxSpillBytesPerSession?: number;
}

const protectedPathEntrySchema: JsonSchema = {
  anyOf: [
    { type: "string", minLength: 1, maxLength: 256 },
    {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, maxLength: 256 },
        decision: { type: "string", enum: ["ask", "deny"], default: "ask" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  ],
};

const repositoryProperties: Readonly<Record<string, JsonSchema>> = {
  maxDepth: { type: "number", minimum: 1 },
  maxEntries: { type: "number", minimum: 1 },
  maxFiles: { type: "number", minimum: 1 },
  maxResults: { type: "number", minimum: 1 },
  maxConcurrency: { type: "number", minimum: 1 },
  maxScanBytes: { type: "number", minimum: 1 },
  maxFileBytes: { type: "number", minimum: 1 },
  maxMatches: { type: "number", minimum: 1 },
  maxPatternBytes: { type: "number", minimum: 1 },
  maxLineBytes: { type: "number", minimum: 1 },
  maxContextLines: { type: "number", minimum: 0 },
  maxTimeMs: { type: "number", minimum: 1 },
  exclude: { type: "array", items: { type: "string", minLength: 1 } },
  ripgrep: { type: "string", enum: ["auto", "off"], default: "auto" },
};

/**
 * The config schema. `root` is deliberately not declared `required`: a required field with no
 * default would fail package conformance, so `setup` checks it and names the field instead
 * (plan 152 Task 6's config rule).
 */
export const toolsCodingConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    root: { "x-prism-authority": true, examples: ["/srv/repo"], type: "string", minLength: 1, maxLength: 4096 },
    roots: {
      "x-prism-authority": true,
      examples: [["/srv/repo"]],
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 4096 },
      maxItems: 64,
    },
    readOnly: { "x-prism-authority": true, type: "boolean", default: false },
    checkpoints: {
      "x-prism-authority": true,
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: true },
        dir: { type: "string", minLength: 1 },
        maxBytes: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 268435456 },
        keep: { type: "string", enum: ["session", "none"], default: "none" },
      },
    },
    requireReadBeforeWrite: { type: "boolean", default: false },
    staleWrites: { type: "string", enum: ["refuse", "off"], default: "off" },
    read: {
      examples: [{}],
      type: "object",
      additionalProperties: false,
      properties: {
        documents: {
          type: "object",
          additionalProperties: false,
          properties: {
            pdf: { type: "boolean", default: false },
            maxInputBytes: { type: "integer", minimum: 1, default: 33554432 },
          },
        },
      },
    },
    shell: {
      "x-prism-authority": true,
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        timeoutMs: { type: "number", minimum: 1 },
        path: { type: "string", minLength: 1, maxLength: 4096 },
        background: {
          type: "object",
          properties: {
            maxProcesses: { type: "number", minimum: 1, default: 4 },
          },
        },
      },
    },
    language: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: {
        servers: {
          type: "object",
          additionalProperties: {
            type: "object",
            properties: {
              command: { type: "string", minLength: 1, maxLength: 4096 },
              args: { type: "array", maxItems: 64, items: { type: "string", maxLength: 4096 } },
              languages: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 64 } },
              env: { type: "object", additionalProperties: { type: "string", maxLength: 4096 } },
            },
            required: ["command", "languages"],
          },
        },
        diagnosticsOnEdit: { type: "boolean", default: true },
        deltaSettleMs: { type: "integer", minimum: 1, maximum: 5000, default: 500 },
      },
    },
    repository: { type: "object", properties: repositoryProperties },
    git: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        commitIdentity: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 256, pattern: "^[^\\n\\r\\u0000]+$" },
            email: { type: "string", minLength: 1, maxLength: 256, pattern: "^[^\\n\\r\\u0000]+$" },
          },
          required: ["name", "email"],
        },
      },
    },
    checks: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          file: { type: "string", minLength: 1, maxLength: 4096 },
          args: { type: "array", maxItems: 256, items: { type: "string", maxLength: 4096 } },
          cwd: { type: "string", minLength: 1, maxLength: 4096 },
          env: { type: "object", additionalProperties: { type: "string", maxLength: 4096 } },
          timeoutMs: { type: "number", minimum: 1 },
          report: {
            type: "object",
            additionalProperties: false,
            required: ["format"],
            properties: {
              format: { type: "string", enum: ["junit", "tap", "jest-json"] },
              path: { type: "string", minLength: 1, maxLength: 4096 },
            },
          },
        },
        required: ["file", "args"],
      },
    },
    todo: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        continueOnOpen: { type: "boolean", default: true },
      },
    },
    principal: {
      type: "object",
      properties: { id: { type: "string", minLength: 1, maxLength: 256 } },
    },
    forge: {
      type: "object",
      properties: {
        token: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          "x-prism-secret": true,
          description: "An `env:` or `keyring:` ref the credentials slot resolves. A literal token is rejected.",
        },
      },
    },
    sandbox: { "x-prism-authority": true, type: "string", enum: ["none", "local", "native", "docker", "e2b"], default: "none" },
    local: {
      "x-prism-authority": true,
      type: "object",
      additionalProperties: false,
      properties: {
        engine: { type: "string", enum: ["auto", "bubblewrap", "seatbelt", "landlock"], default: "auto" },
        network: { type: "string", enum: ["none", "host"], default: "none" },
        executable: { type: "string", minLength: 1, maxLength: 4096 },
        readPaths: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 4096 } },
        writePaths: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 4096 } },
      },
    },
    docker: {
      examples: [{ image: `example/dev@sha256:${"a".repeat(64)}` }],
      "x-prism-authority": true,
      type: "object",
      required: ["image"],
      additionalProperties: false,
      properties: {
        image: { type: "string", minLength: 1, maxLength: 4096 },
        executable: { type: "string", minLength: 1, maxLength: 4096 },
        user: { type: "string", minLength: 1, maxLength: 21 },
        network: { type: "string", enum: ["none"] },
        onClose: { type: "string", enum: ["discard", "export"] },
        exportDir: { type: "string", minLength: 1, maxLength: 4096 },
      },
    },
    e2b: {
      "x-prism-authority": true,
      examples: [{ apiKey: "env:E2B_API_KEY" }],
      type: "object",
      required: ["apiKey"],
      additionalProperties: false,
      properties: {
        apiKey: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          "x-prism-secret": true,
          description: "An `env:` or `keyring:` ref the credentials slot resolves. A literal key is rejected.",
        },
        template: { type: "string", minLength: 1, maxLength: 256, pattern: "^\\S+$" },
      },
    },
    sandboxLimits: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      additionalProperties: false,
      properties: { maxCommands: { type: "integer", minimum: 1 } },
    },
    guard: { "x-prism-authority": true, type: "string", enum: ["auto", "off"], default: "auto" },
    limits: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      additionalProperties: false,
      properties: { maxSpillBytesPerSession: { type: "integer", minimum: 1 } },
    },
    ceilings: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: Object.fromEntries(
        [
          "searchMatches",
          "searchContextLines",
          "repoResults",
          "repoDepth",
          "shellTimeoutSeconds",
          "backgroundWaitSeconds",
          "recursiveDeleteEntries",
          "patchFiles",
          "repoMapFiles",
          "repoMapBytes",
        ].map((key) => [key, { type: "integer", minimum: key === "repoMapBytes" ? 256 : 1 }]),
      ),
      additionalProperties: false,
    },
    workspace: {
      "x-prism-authority": true,
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        worktreeRoot: { type: "string", minLength: 1, maxLength: 4096 },
        maxWorktrees: { type: "number", minimum: 1 },
        diff: {
          type: "object",
          properties: {
            maxFiles: { type: "number", minimum: 1 },
            maxBytes: { type: "number", minimum: 1 },
          },
        },
      },
    },
    commandRules: {
      "x-prism-authority": true,
      examples: [[]],
      type: "array",
      maxItems: 256,
      items: {
        type: "object",
        properties: {
          match: { type: "string", minLength: 1, maxLength: 4096 },
          decision: { type: "string", enum: ["allow", "deny", "requireApproval"] },
          reason: { type: "string", maxLength: 512 },
        },
      },
    },
    protectedPaths: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: {
        read: { type: "array", maxItems: 128, items: protectedPathEntrySchema },
        write: { type: "array", maxItems: 128, items: protectedPathEntrySchema },
      },
      additionalProperties: false,
    },
    egress: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: {
        allow: {
          type: "array",
          maxItems: 1024,
          items: {
            type: "object",
            properties: {
              host: { type: "string", minLength: 1, maxLength: 253 },
              port: { type: "number", minimum: 1, maximum: 65_535 },
              protocol: { type: "string", enum: ["http", "https"] },
              allowPrivate: { type: "boolean", default: false },
            },
          },
        },
        presets: { type: "array", maxItems: 8, items: { type: "string", enum: ["npm-registry", "github"] } },
      },
    },
  },
};

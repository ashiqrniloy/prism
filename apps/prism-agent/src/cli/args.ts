import { HARD_MAX_SESSION_LIST_LIMIT, type Decision } from "@arnilo/prism";
import { parseDecisionArgs, UsageError } from "@arnilo/prism-hosts/cli";

export { UsageError };

export type AgentName = "orchestrator" | "coding" | "research";

export type RunArgs = {
  readonly command: "run";
  readonly agent: AgentName;
  readonly config?: string;
  readonly session?: string;
  readonly prompt: string;
};

export type ResumeArgs = {
  readonly command: "resume";
  readonly agent?: AgentName;
  readonly config?: string;
  readonly session: string;
  readonly decisions: readonly Decision[];
};

export type AcpArgs = {
  readonly command: "acp";
  readonly agent: AgentName;
  readonly config?: string;
};

export type ScheduleArgs = {
  readonly command: "schedule";
  readonly config?: string;
};

export type RecoverArgs = {
  readonly command: "recover";
  readonly agent: AgentName;
  readonly config?: string;
};

export type ServeArgs = {
  readonly command: "serve";
  readonly config?: string;
  readonly port?: number;
};

export type SessionsArgs = {
  readonly command: "sessions";
  readonly agent?: AgentName;
  readonly config?: string;
  readonly suspended?: boolean;
  readonly limit?: number;
};

export type PendingArgs = {
  readonly command: "pending";
  readonly config?: string;
  readonly session?: string;
};

export type CliArgs = RunArgs | ResumeArgs | AcpArgs | ScheduleArgs | RecoverArgs | ServeArgs | SessionsArgs | PendingArgs;

const AGENTS = new Set<AgentName>(["orchestrator", "coding", "research"]);

export function formatUsage(): string {
  return `prism-agent — reference host

Usage:
  prism-agent run [--agent orchestrator|coding|research] [--config <file>] [--session <id>] <prompt>
  prism-agent resume --session <id> [--config <file>] [--agent orchestrator|coding|research] [--decision <approvalId>=allow|deny|allow-run|deny-run]...
  prism-agent acp [--agent orchestrator|coding|research] [--config <file>]
  prism-agent schedule [--config <file>]
  prism-agent recover [--agent orchestrator|coding|research] [--config <file>]
  prism-agent sessions [--agent orchestrator|coding|research] [--config <file>] [--suspended] [--limit <n>]
  prism-agent pending [--session <id>] [--config <file>]
  prism-agent serve [--config <file>] [--port <n>]

Exit codes: 0 completed, 1 run failed, 2 usage or config, 3 suspended, 4 research citations failed, 130 SIGINT, 143 SIGTERM.
Precedence: 2 > 3 > 1 > 4 > 0.
`;
}

function agentName(value: string | undefined, fallback: AgentName | undefined): AgentName {
  const name = value ?? fallback;
  if (name === undefined || !AGENTS.has(name as AgentName)) throw new UsageError("unknown --agent");
  return name as AgentName;
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError("--port must be an integer from 0 to 65535");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be an integer from 0 to 65535");
  return port;
}

function parseLimit(value: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`--limit must be an integer from 1 to ${HARD_MAX_SESSION_LIST_LIMIT}`);
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > HARD_MAX_SESSION_LIST_LIMIT) {
    throw new UsageError(`--limit must be an integer from 1 to ${HARD_MAX_SESSION_LIST_LIMIT}`);
  }
  return limit;
}

/** Hand-written flag parser. One positional prompt for `run`. No CLI dependency. */
export function parseArgs(argv: readonly string[]): CliArgs {
  const command = argv[0];
  if (
    command !== "run" &&
    command !== "resume" &&
    command !== "acp" &&
    command !== "schedule" &&
    command !== "recover" &&
    command !== "serve" &&
    command !== "sessions" &&
    command !== "pending"
  ) {
    throw new UsageError();
  }
  let agent: string | undefined;
  let config: string | undefined;
  let session: string | undefined;
  let port: number | undefined;
  let limit: number | undefined;
  let suspended = false;
  const rawDecisions: string[] = [];
  const positionals: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    const take = (flag: string): string => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`missing value for ${flag}`);
      i += 1;
      return value;
    };
    if (token === "--agent") agent = take(token);
    else if (token === "--config") config = take(token);
    else if (token === "--session") session = take(token);
    else if (token === "--decision") rawDecisions.push(take(token));
    else if (token === "--port") port = parsePort(take(token));
    else if (token === "--suspended") suspended = true;
    else if (token === "--limit") limit = parseLimit(take(token));
    else if (token.startsWith("--")) throw new UsageError(`unknown flag ${token}`);
    else positionals.push(token);
  }
  if (command !== "serve" && port !== undefined) throw new UsageError(`${command} does not take --port`);
  if (command === "run") {
    if (rawDecisions.length > 0) throw new UsageError("run does not take --decision");
    if (suspended || limit !== undefined) throw new UsageError("run does not take --suspended or --limit");
    if (positionals.length !== 1 || positionals[0]?.length === 0) throw new UsageError("run needs one prompt");
    return { command, agent: agentName(agent, "orchestrator"), config, session, prompt: positionals[0] };
  }
  if (positionals.length !== 0) throw new UsageError();
  if (command === "resume") {
    if (session === undefined || session.length === 0) throw new UsageError("resume needs --session");
    if (suspended || limit !== undefined) throw new UsageError("resume does not take --suspended or --limit");
    return {
      command,
      agent: agent === undefined ? undefined : agentName(agent, undefined),
      config,
      session,
      decisions: parseDecisionArgs(rawDecisions),
    };
  }
  if (command === "sessions") {
    if (positionals.length !== 0 || session !== undefined || rawDecisions.length > 0) throw new UsageError();
    return {
      command,
      ...(agent === undefined ? {} : { agent: agentName(agent, undefined) }),
      config,
      ...(suspended ? { suspended: true } : {}),
      ...(limit === undefined ? {} : { limit }),
    };
  }
  if (command === "pending") {
    if (
      positionals.length !== 0 ||
      agent !== undefined ||
      suspended ||
      limit !== undefined ||
      rawDecisions.length > 0 ||
      (session !== undefined && session.length === 0)
    ) {
      throw new UsageError("pending takes only --session and --config");
    }
    return { command, config, ...(session === undefined ? {} : { session }) };
  }
  if (command === "schedule") {
    if (agent !== undefined || session !== undefined || rawDecisions.length > 0 || suspended || limit !== undefined) {
      throw new UsageError("schedule takes only --config");
    }
    return { command, config };
  }
  if (command === "serve") {
    if (agent !== undefined || session !== undefined || rawDecisions.length > 0 || suspended || limit !== undefined) {
      throw new UsageError("serve takes only --config and --port");
    }
    return { command, config, port };
  }
  if (session !== undefined || rawDecisions.length > 0 || suspended || limit !== undefined) {
    throw new UsageError(`${command} takes only --agent and --config`);
  }
  return { command, agent: agentName(agent, "orchestrator"), config };
}

import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { runHostCommand } from "@arnilo/prism-hosts/cli";
import { continueInterrupted, findInterruptedRuns } from "@arnilo/prism-hosts/headless";
import type { HostConfig } from "../host/config.js";
import { HostStartError } from "../host/start.js";
import { sessionIndex } from "../host/store.js";
import { configFile, type HostIO, openAgent, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { RecoverArgs } from "./args.js";
import { exitCode, type TerminalStatus } from "./exit-codes.js";

/** Precedence as for `run`: suspended > failed > completed. */
function worst(current: TerminalStatus | undefined, next: TerminalStatus): TerminalStatus {
  const rank = { completed: 0, stopped: 0, aborted: 1, failed: 1, suspended: 2 } as const;
  return current === undefined || rank[next] > rank[current] ? next : current;
}

/**
 * The startup sweep: continue every run the ledger still records as `running` for `--agent`'s
 * sessions. Needs the `recovery` config block (which also turns the run ledger on). One
 * `prism-agent.recovery` line per run, then the exit line. Nothing to continue exits 0.
 */
export async function recoverCommand(args: RecoverArgs, io: HostIO, deps: RunDeps = {}): Promise<number> {
  let config!: HostConfig;
  return runHostCommand({
    out: io.out,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    exitLine: prismAgentExitLine,
    open: async () => {
      config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      if (config.recovery === undefined) throw new HostStartError("prism-agent recover needs a recovery block in the config");
      return openAgent(args.agent, config, deps);
    },
    body: async ({ agent, out, defer }) => {
      const persistence = createSqlitePersistence({ filename: config.storePath });
      defer(() => persistence.close?.());
      const found = await findInterruptedRuns(persistence, {
        ownership: agent.config.ownership ?? {},
        ...(config.recovery?.olderThanMs === undefined ? {} : { olderThanMs: config.recovery.olderThanMs }),
      });
      // The ledger has no agent name; the session's actor says which worker owns it.
      const index = sessionIndex(config.storePath);
      defer(() => index.close());
      const mine = [];
      for (const run of found) {
        if ((await index.get(run.sessionId))?.actor?.agent === args.agent) mine.push(run);
      }
      let terminal: TerminalStatus | undefined;
      for (const outcome of await continueInterrupted(agent, mine, { concurrency: 2 })) {
        if (outcome.status === "continued") {
          const status = outcome.result.status === "aborted" ? "failed" : outcome.result.status;
          terminal = worst(terminal, status);
          await out.write({
            type: "prism-agent.recovery",
            sessionId: outcome.sessionId,
            runId: outcome.runId,
            status: outcome.result.status,
          });
        } else if (outcome.status === "skipped") {
          await out.write({
            type: "prism-agent.recovery",
            sessionId: outcome.sessionId,
            runId: outcome.runId,
            status: "skipped",
            reason: outcome.reason,
          });
        } else {
          terminal = worst(terminal, "failed");
          io.writeError(outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
          await out.write({ type: "prism-agent.recovery", sessionId: outcome.sessionId, runId: outcome.runId, status: "failed" });
        }
      }
      return exitCode(terminal ?? "completed");
    },
  });
}

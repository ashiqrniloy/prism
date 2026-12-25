import { HARD_MAX_SESSION_LIST_LIMIT } from "@arnilo/prism";
import { runHostCommand } from "@arnilo/prism-hosts/cli";
import { DEFAULT_OWNERSHIP, type HostConfig } from "../host/config.js";
import { sessionIndex } from "../host/store.js";
import { configFile, type HostIO, prismAgentExitLine, type RunDeps, readHostConfig } from "./agents.js";
import type { PendingArgs } from "./args.js";

/**
 * `prism-agent pending [--session <id>]`: one `{ sessionId, approvalId, kind, tool?, summary, heldBy? }` line per
 * pending decision. Without `--session`, reads the suspended sessions through `sessions.list({ suspended: true })`.
 */
export async function pendingCommand(args: PendingArgs, io: HostIO, deps: RunDeps = {}): Promise<number> {
  let config!: HostConfig;
  return runHostCommand<{ dispose(): void }>({
    out: io.out,
    err: (text) => io.writeError(text),
    signalSource: deps.signals,
    exit: deps.exit,
    exitLine: prismAgentExitLine,
    open: async () => {
      config = await readHostConfig(configFile(args, deps.cwd ?? process.cwd()));
      return { dispose: () => {} };
    },
    body: async ({ defer, out }) => {
      const index = sessionIndex(config.storePath, { ownership: DEFAULT_OWNERSHIP });
      defer(() => index.close());
      let sessionIds: string[];
      if (args.session !== undefined) {
        sessionIds = [args.session];
      } else {
        sessionIds = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await index.list({
            suspended: true,
            limit: HARD_MAX_SESSION_LIST_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const item of page.items) sessionIds.push(item.sessionId);
          if (page.nextCursor === undefined) break;
          cursor = page.nextCursor;
        }
      }
      for (const sessionId of sessionIds) {
        const decisions = await index.pending(sessionId);
        for (const decision of decisions) {
          await out.write({
            sessionId,
            approvalId: decision.approvalId,
            kind: decision.kind,
            ...(decision.scope.toolName === undefined ? {} : { tool: decision.scope.toolName }),
            summary: decision.reason,
            ...(decision.heldBy === undefined ? {} : { heldBy: decision.heldBy }),
          });
        }
      }
      return 0;
    },
  });
}

import {
  type Agent,
  type AgentEvent,
  type Decision,
  type OwnershipScope,
  resolveCeilings,
  type RunOptions,
  type RunStateBounds,
  runStateBounds,
  type Session,
} from "@arnilo/prism";
import { HeadlessError } from "./errors.js";

/** Share this instance with every router and serveAgent that can resume this agent. */
export interface ResumeAuthority {
  readonly ownership: OwnershipScope;
  /** The agent's run-state bounds (from its ceilings), so a raised `ceilings.runStateBytes` still reads its suspensions. */
  readonly runStateBounds?: RunStateBounds;
  /** Opens a handle on a stored session; the caller owns it and closes it. */
  session(id: string): Promise<Session>;
  /** Resumes on a handle of its own and closes that handle when the event stream ends. */
  resume(id: string, decisions: readonly Decision[], options?: RunOptions): AsyncIterable<AgentEvent>;
}

export function createResumeAuthority(agent: Agent): ResumeAuthority {
  const ownership = Object.freeze({ ...agent.config.ownership });
  const resuming = new Set<string>();
  const session = async (id: string): Promise<Session> => {
    if (!(await agent.sessions.get(id))) throw new HeadlessError("session_not_found");
    return agent.session({ id });
  };
  return {
    ownership,
    runStateBounds: runStateBounds(resolveCeilings(agent.config.ceilings)),
    session,
    async *resume(id, decisions, options) {
      // Claim before any await: the kernel's asynchronous resume preparation cannot arbitrate this race.
      if (resuming.has(id)) throw new HeadlessError("resume_busy");
      resuming.add(id);
      try {
        const opened = await session(id);
        try {
          yield* opened.resume(decisions, options);
        } finally {
          await opened.close();
        }
      } finally {
        resuming.delete(id);
      }
    },
  };
}

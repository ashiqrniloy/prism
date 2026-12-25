/** Plan 255 Task 12: the per-owner `SessionContext` views a session hands to packages and hooks, moved out of `session.ts`. */

import type { AgentEvent, ModelConfig, ProviderRequest } from "../../contracts.js";
import type { PricedUsage } from "../../models/cost-catalog.js";
import { PACKAGE_CALL_SEAM, type PackageCallSeam } from "../../package-call-seam.js";
import { requireCapability } from "../../packages/capabilities.js";
import { bindSessionState } from "../../session/state.js";
import type { SessionContext } from "../../session-context.js";
import type { RuntimeAgentSession } from "../session.js";
import { liveRun } from "./run-scope.js";

/** This session as `owner` sees it. A package without `"background"` gets `capability_missing` from `background(...)`. */
export function sessionContextFor(session: RuntimeAgentSession, owner: string): SessionContext {
  let view = session.sessionViews.get(owner);
  if (!view) {
    view = {
      id: session.id,
      get principal() {
        return session.runScope?.principal ?? session.agent.config.principal;
      },
      get ownership() {
        return session.runScope?.ownership ?? session.scope;
      },
      metadata: session.metadata,
      model: session.agent.config.model,
      get depth() {
        return session.depth;
      },
      get parentSessionId() {
        return session.parentSessionId;
      },
      entries() {
        const declared = session.packageCapabilities.get(owner);
        if (declared) requireCapability(owner, declared, "session-state", "SessionContext.entries");
        return session.entries();
      },
      background(name, task) {
        const declared = session.packageCapabilities.get(owner);
        if (declared) requireCapability(owner, declared, "background", "SessionContext.background");
        session.background.start(declared ? owner : undefined, name, task);
      },
    };
    bindSessionState(view, session.stateStore);
    // Plan 225 Task 5: what a package's `models.client(...).generate(..., { session })` reads. Symbol-keyed, so it is
    // not part of `SessionContext`, and getters, so it follows a reload's re-bound bus and the active run.
    Object.defineProperty(view, PACKAGE_CALL_SEAM, {
      value: {
        get hooks() {
          return session.hooks();
        },
        emit: (event: AgentEvent) => session.emit(event),
        redactRequest: (request: ProviderRequest) => session.redactProviderRequest(request),
        get runId() {
          return liveRun(session)?.id ?? "";
        },
        get recordUsage() {
          return session.runScope?.packageUsage;
        },
        recordSessionUsage: (model: ModelConfig, usage: PricedUsage | undefined) => session.recordSessionUsage(model, usage),
      } satisfies PackageCallSeam,
    });
    session.sessionViews.set(owner, view);
    viewSessions.set(view, session);
  }
  return view;
}

/** Each kernel `SessionContext` view and the session behind it, so `RunOptions.chargeTo` resolves to a session. */
export const viewSessions = new WeakMap<SessionContext, RuntimeAgentSession>();

import type { ModelConfig } from "./contracts.js";
import type { OwnershipScope } from "./contracts-core/persistence.js";
import type { SessionEntry } from "./contracts-core/session.js";

/**
 * The session as a package sees it (roadmap §2.6): carried as `HookContext.session` and handed to
 * `when` predicates and commands. The kernel binds one view per owner, so `background` is checked
 * against the calling package's declared capabilities.
 */
export interface SessionContext {
  readonly id: string;
  /** Opaque host principal; packages own identity enforcement. */
  readonly principal?: import("./contracts-core/principal.js").Principal;
  /** Frozen session ownership, narrowed by the active run when it supplies a scope. */
  readonly ownership?: OwnershipScope;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** The agent's model; absent on a model-less agent. */
  readonly model?: ModelConfig;
  /**
   * Parent links between this session and its root: 0 for a root, 1 for a child opened with `parent.sessionId`, and so
   * on. Synchronous: stamped in the links entry when the session opened, read back when it resumes. Every view the
   * kernel hands out sets it; it is optional only so a hand-built context stays valid (read it as `depth ?? 0`).
   */
  readonly depth?: number;
  /** `SessionOptions.parent.sessionId` this session was opened with; absent on a root. Synchronous. */
  readonly parentSessionId?: string;
  /**
   * The session's current branch as persisted (already redacted). Needs the `"session-state"` capability.
   * One branch read per call and never cached, so read it from a background task or command, not per
   * `context.build`. Called before the session has read its branch, it reads the branch first.
   */
  entries(): Promise<readonly SessionEntry[]>;
  /**
   * Starts a tracked async task. Needs the `"background"` capability. The task receives a signal
   * that aborts when the session closes.
   */
  background(name: string, task: (signal: AbortSignal) => Promise<unknown>): void;
}

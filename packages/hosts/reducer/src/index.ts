/**
 * `@arnilo/prism-hosts/reducer`: a browser-safe, pure fold from Prism agent events to a UI view
 * (messages, tool calls, pending decisions, usage, runs and sequence gaps). It imports only
 * types from `@arnilo/prism` and has no I/O or runtime kernel dependency.
 */
export { initialAgentView, reduceAgentEvent } from "./reduce.js";
export type {
  AgentView,
  ToolCallStatus,
  ViewGap,
  ViewMessage,
  ViewPendingDecision,
  ViewRun,
  ViewRunStatus,
  ViewSession,
  ViewToolCall,
  ViewUsage,
} from "./types.js";

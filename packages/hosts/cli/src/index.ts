/**
 * `@arnilo/prism-hosts/cli`: shared CLI lifecycle helpers for Prism hosts — backpressured JSONL
 * output, standard exit codes, signal-aware command execution, event streaming, and `--decision`
 * argument parsing. Importing it opens no socket, starts no timer and loads no protocol SDK.
 */
export { type DecisionOutcomeFlag, parseDecisionArgs } from "./decisions.js";
export { exitCodeFor, HOST_EXIT_CODES, type HostSignal, type HostTerminalStatus, signalExitCode, UsageError } from "./exit.js";
export { createJsonlWriter, type JsonlWriter } from "./jsonl.js";
export {
  type DisposableAgent,
  type HostCommandContext,
  type HostCommandScope,
  type HostExitLineTarget,
  type HostSignalMode,
  type RunHostCommandOptions,
  runHostCommand,
  type SignalSource,
  streamRun,
} from "./run.js";

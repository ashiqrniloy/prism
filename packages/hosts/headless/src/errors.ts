export type HeadlessErrorCode =
  | "scheduler_config"
  | "firing_interrupted"
  | "invalid_missed_policy"
  | "unknown_target"
  | "duplicate_schedule"
  | "past_one_off"
  | "invalid_cron"
  | "invalid_timezone"
  | "schedule_limit"
  | "invalid_schedule"
  | "invalid_schedule_state"
  | "schedule_not_found"
  | "scheduler_ownership"
  | "unknown_workflow_command"
  | "unknown_command"
  | "invalid_workflow_result"
  | "firing_limit"
  | "scheduler_stopping"
  | "session_not_found"
  | "resume_authority_required"
  | "resume_busy"
  | "stale_decisions"
  | "no_routes"
  | "duplicate_route"
  | "unknown_kind"
  | "invalid_timeout"
  | "invalid_limit"
  | "invalid_route"
  | "invalid_policy"
  | "policy_allow_refused"
  | "ledger_query_unsupported"
  | "invalid_ownership";

export class HeadlessError extends Error {
  constructor(
    readonly code: HeadlessErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "HeadlessError";
  }
}

/** A `createScheduler` option the host must decide on is missing; `option` names it and the message says why. */
export class SchedulerConfigError extends HeadlessError {
  constructor(
    readonly option: string,
    reason: string,
  ) {
    super("scheduler_config", `createScheduler option "${option}": ${reason}`);
    this.name = "SchedulerConfigError";
  }
}

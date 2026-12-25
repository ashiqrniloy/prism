import type { JsonSchema, JsonValue } from "@arnilo/prism";
import type { WorkflowTarget } from "@arnilo/prism-extensions/workflows";

/** One schedule: exactly one of `cron` and `event`, and one target. */
export interface ScheduleConfig {
  /** Unique in this config, and among every schedule that shares the `leases` store. */
  readonly id: string;
  /** Five fields: minute, hour, day of month, month, weekday. */
  readonly cron?: string;
  /** Starts on each matching `package.event`. Without `package`, any package's event of that name matches. */
  readonly event?: { readonly package?: string; readonly name: string };
  /** A name the host registered with the `workflows.targets` service. */
  readonly target: WorkflowTarget;
  /** The target's input. `"event"` on an event schedule passes the event itself. */
  readonly input?: JsonValue;
  /** IANA zone of `cron`. Default `UTC`. */
  readonly timezone?: string;
}

export interface SchedulesConfig {
  readonly schedules?: readonly ScheduleConfig[];
}

const name: JsonSchema = { type: "string", minLength: 1 };

export const schedulesConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    schedules: {
      "x-prism-authority": true,
      type: "array",
      default: [],
      examples: [[{ id: "nightly", cron: "0 2 * * *", target: { workflow: "triage" } }]],
      description: "Cron schedules and package-event triggers. Host or user scope only.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "target"],
        properties: {
          id: { ...name, description: "Unique name of the schedule; its lease key is made from it." },
          cron: { ...name, description: "Five-field cron expression: minute, hour, day of month, month, weekday." },
          event: {
            type: "object",
            additionalProperties: false,
            required: ["name"],
            properties: {
              package: { ...name, description: "Package that emits the event. Any package when omitted." },
              name: { ...name, description: "Name of the package event." },
            },
          },
          target: {
            type: "object",
            additionalProperties: false,
            properties: {
              workflow: { ...name, description: "Name of a workflow registered with workflows.targets." },
              job: { ...name, description: "Name of a job registered with workflows.targets." },
            },
          },
          input: { description: 'JSON input of the target. "event" on an event schedule passes the event.' },
          timezone: { ...name, description: "IANA time zone of cron. Default UTC." },
        },
      },
    },
  },
};

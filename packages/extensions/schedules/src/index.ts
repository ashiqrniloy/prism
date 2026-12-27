/**
 * `@arnilo/prism-extensions/schedules` — starts registered workflows and jobs on a cron expression or a package event.
 *
 * ```ts
 * import schedules from "@arnilo/prism-extensions/schedules";
 * import workflows from "@arnilo/prism-extensions/workflows";
 * const agent = await createAgent({ model, packages: [store, workflows, host, schedules({
 *   schedules: [{ id: "nightly", cron: "0 2 * * *", target: { workflow: "triage" } }],
 * })] });
 * ```
 */
import { definePackage } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };
import { type SchedulesConfig, schedulesConfigSchema } from "./config.js";
import { installSchedules, SCHEDULES_PACKAGE } from "./runner.js";

export type { ScheduleConfig, SchedulesConfig } from "./config.js";

export default definePackage<SchedulesConfig>({
  name: SCHEDULES_PACKAGE,
  version: manifest.version,
  description: "Cron schedules and package-event triggers for workflows and jobs.",
  requires: { api: 4 },
  config: schedulesConfigSchema,
  setup: (prism) => installSchedules(prism),
});

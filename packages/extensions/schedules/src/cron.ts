import { errorMessage } from "@arnilo/prism/util";

/** The first time after `after` (epoch ms) that the expression matches, or `undefined` when there is none. */
export function nextTick(id: string, expression: string, timezone: string | undefined, after: number): number | undefined {
  // Bun also accepts nicknames such as `@daily`; the config promises five fields only.
  if (expression.trim().split(/\s+/).length !== 5) {
    throw new Error(`schedule "${id}": cron needs five fields (minute hour day month weekday)`);
  }
  const { Bun } = globalThis as unknown as {
    Bun: { cron: { parse(expression: string, after: number, options: { tz: string }): Date | null } };
  };
  try {
    // Without `tz` Bun answers in the machine's local time.
    return Bun.cron.parse(expression, after, { tz: timezone ?? "UTC" })?.getTime();
  } catch (error) {
    throw new Error(`schedule "${id}": ${errorMessage(error)}`);
  }
}

/**
 * Test helper (plan 221 Task 2): one Sleep pass with only the `forget` job, answering the retired `maintain()`
 * report's counts. A pass Sleep skipped (nothing changed since its cursor) answers zeros.
 */
import type { MemoryFabric, MemoryFabricScopeBudget } from "../types.js";

export interface ForgetPassCounts {
  readonly archived: number;
  readonly merged: number;
  readonly evicted: number;
  readonly overBudget: readonly MemoryFabricScopeBudget[];
}

export async function forgetPass(fabric: Pick<MemoryFabric, "sleep">, scope?: string): Promise<ForgetPassCounts> {
  const report = await fabric.sleep({ jobs: ["forget"], ...(scope === undefined ? {} : { scopes: [scope] }) });
  return (report.jobs.forget?.detail as ForgetPassCounts | undefined) ?? { archived: 0, merged: 0, evicted: 0, overBudget: [] };
}

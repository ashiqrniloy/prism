import type { ToolDefinition, ToolEffectDeclaration } from "@arnilo/prism";
import { pushGwsTools } from "./gws-tools.js";
import { GWS_WRITE_TOOLS } from "./gws-write-tools.js";
import { pushM365Tools } from "./m365-tools.js";
import { M365_WRITE_TOOLS } from "./m365-write-tools.js";
import type { WorkAdapter } from "./tool-helpers.js";
import type { WorkToolsOptions } from "./types.js";
import { type WriteToolBinding, type WriteToolRuntime, type WriteToolSpec, writeTool } from "./write-tool.js";

const WORK_OBSERVATION_EFFECT = { kind: "none", idempotency: "none" } as const satisfies ToolEffectDeclaration;
const NETWORK_EFFECTS = ["network"] as const;

const WRITE_ROWS: readonly WriteToolSpec[] = [...M365_WRITE_TOOLS, ...GWS_WRITE_TOOLS];

/** Connector writes; the rest of the group only reads. Exported so the package can assert coverage. */
export const WORK_MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set(WRITE_ROWS.map((row) => row.name));

/** A host service a connector write tool needs before the package registers it. */
export type WorkWriteService = "work.idempotency" | "work.approval_or_drafts" | "work.recipients" | "work.outbound";

/** Who approves a connector write: the host's approval services, or the kernel's `tool.call` ask. */
export type WorkApprovalMode = "service" | "kernel";

const WRITE_BASE: Readonly<Record<WorkApprovalMode, readonly WorkWriteService[]>> = {
  service: ["work.idempotency", "work.approval_or_drafts"],
  // The kernel asks and its effect store runs the call once.
  kernel: [],
};
const ROW_BY_NAME: ReadonlyMap<string, WriteToolSpec> = new Map(WRITE_ROWS.map((row) => [row.name, row]));

/**
 * The host services a connector write tool needs to complete, or undefined for a read tool.
 * `work.approval_or_drafts` is met by either `work.approval` or `work.drafts`. A tool that sends to or
 * shares with addresses needs the recipient policy in both modes: without it every address is denied.
 * With `outbound: "required"` a tool that sends content also needs the outbound check.
 */
export function writeToolRequirements(
  name: string,
  mode: WorkApprovalMode = "service",
  outbound: "optional" | "required" = "optional",
): readonly WorkWriteService[] | undefined {
  const row = ROW_BY_NAME.get(name);
  if (!row) return undefined;
  return [
    ...WRITE_BASE[mode],
    ...(row.sendsToRecipients ? (["work.recipients"] as const) : []),
    ...(outbound === "required" && row.outbound !== "none" ? (["work.outbound"] as const) : []),
  ];
}

/** The write tools the configured adapters allow, by tool name. */
export function writeToolBindings(options: WorkToolsOptions): ReadonlyMap<string, WriteToolBinding> {
  const bindings = new Map<string, WriteToolBinding>();
  const bind = <Op extends string>(
    rows: readonly WriteToolSpec<Op>[],
    adapter: (WorkAdapter & { readonly allowedOps: ReadonlySet<Op> }) | undefined,
  ) => {
    for (const spec of rows) {
      if (!adapter?.allowedOps.has(spec.op) || (spec.readsTarget && !adapter.readTarget)) continue;
      bindings.set(spec.name, { spec, adapter });
    }
  };
  bind(M365_WRITE_TOOLS, options.microsoft365);
  bind(GWS_WRITE_TOOLS, options.googleWorkspace);
  return bindings;
}

/** The connector tools with the package entry's approval gate and audit recorder, when given. */
export function connectorTools(
  options: WorkToolsOptions,
  bindings: ReadonlyMap<string, WriteToolBinding>,
  runtime: WriteToolRuntime,
): readonly ToolDefinition[] {
  const reads: ToolDefinition[] = [];
  if (options.microsoft365) pushM365Tools(reads, options, options.microsoft365);
  if (options.googleWorkspace) pushGwsTools(reads, options, options.googleWorkspace);
  return [
    // A download that can write a file says so itself.
    ...reads.map((tool) => ({ effect: WORK_OBSERVATION_EFFECT, effects: NETWORK_EFFECTS, ...tool })),
    ...[...bindings.values()].map((binding) => writeTool(binding, options, runtime)),
  ];
}

/** The connector tools for a host that builds its own tool list; writes wait for `approval` or an approved draft. */
export function createWorkTools(options: WorkToolsOptions): readonly ToolDefinition[] {
  return connectorTools(options, writeToolBindings(options), {});
}

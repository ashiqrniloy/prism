import type { JsonSchema, RunLimits } from "@arnilo/prism";

/** Host-declared desktop device policy; admission stays deny-by-default in the tool. */
export interface ToolsComputerUseDeviceConfig {
  /** Deny-by-default: admission fails unless this is explicitly `true`. */
  readonly enabled?: boolean;
  /** Approval is required unless the host explicitly opts out. Default `true`. */
  readonly requireApproval?: boolean;
  /** Host-owned sandbox identifier; admission fails closed without it. */
  readonly sandbox: string;
  /** Host-owned network/egress policy identifier. */
  readonly network?: string;
  /** Chunk, concurrent-session, and idle-seat bounds. */
  readonly limits?: {
    readonly maxChunkBytes?: number;
    readonly maxConcurrentSessions?: number;
    /** A session frees its seat after this long without a device call. Default 300,000. */
    readonly sessionIdleMs?: number;
  };
}

/** Validated `packageConfig` for `@arnilo/prism-tools/computer-use`. */
export interface ToolsComputerUseConfig {
  /** Host-owned executable. Default `"computer-use-linux"`. */
  readonly command?: string;
  /** Executable arguments. Default `["mcp"]`. */
  readonly args?: readonly string[];
  /** X11 display the child should target; sets `DISPLAY` in the child environment. */
  readonly display?: string;
  /** Expose the host-only `setup_*` tools. Default `false`. */
  readonly includeSetupTools?: boolean;
  /**
   * Host approval for mutating desktop calls. Default `false`. Static: per-call approval comes from the
   * approval package (these tools declare external effects); with it, set this `true`.
   */
  readonly approved?: boolean;
  /** Required; checked in `setup` with a naming error. */
  readonly device?: ToolsComputerUseDeviceConfig;
  /**
   * Required; shared run accounting the device session must consume. `maxToolCalls` and `maxWallTimeMs`
   * also cap device calls per run in the tool; other axes are enforced by the agent run.
   */
  readonly runLimits?: RunLimits;
}

/**
 * The config schema. `device` and `runLimits` are deliberately not declared `required`: a required
 * field with no default would fail package conformance, so `setup` checks them and names the field
 * instead. `runLimits` accepts any JSON object and is passed through to device admission.
 *
 * Every key is `x-prism-authority`: the package controls the user's own desktop, so a project manifest may
 * not enable it, waive its approval, raise its call caps, expose the setup tools or point it at a display.
 */
export const toolsComputerUseConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    command: { "x-prism-authority": true, examples: ["/usr/local/bin/computer-use-server"], type: "string", minLength: 1, maxLength: 4096 },
    args: { "x-prism-authority": true, examples: [[]], type: "array", items: { type: "string" } },
    display: { "x-prism-authority": true, examples: [":0"], type: "string", minLength: 1, maxLength: 256 },
    includeSetupTools: { "x-prism-authority": true, type: "boolean", default: false },
    approved: { "x-prism-authority": true, type: "boolean", default: false },
    device: {
      "x-prism-authority": true,
      examples: [{ enabled: true, sandbox: "linux-desktop" }],
      type: "object",
      properties: {
        enabled: { type: "boolean", default: false },
        requireApproval: { type: "boolean", default: true },
        sandbox: { type: "string", minLength: 1, maxLength: 256 },
        network: { type: "string", minLength: 1, maxLength: 256 },
        limits: {
          type: "object",
          properties: {
            maxChunkBytes: { type: "number", minimum: 1 },
            maxConcurrentSessions: { type: "number", minimum: 1 },
            sessionIdleMs: { type: "number", minimum: 1 },
          },
        },
      },
    },
    runLimits: { "x-prism-authority": true, examples: [{ maxToolCalls: 200 }], type: "object", additionalProperties: true },
  },
};

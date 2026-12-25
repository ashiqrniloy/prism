import {
  type JsonObject,
  type RunLimits,
  type SecretRedactor,
  type ToolCapabilityKind,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
  UNTRUSTED_EXTERNAL_TRUST,
} from "@arnilo/prism";
import type { ConnectMcpToolsOptions, McpStdioTransport, McpToolBridge } from "@arnilo/prism-extensions/mcp";
import { classifyComputerUseLinuxTool, isComputerUseLinuxTool } from "./classify.js";
import { acceptDeviceChunk, assertDeviceAdmit, type DeviceAdapter, DevicePolicyError, resolveDevicePolicy } from "./devices.js";
import { type ComputerUseDownscale, downscaleResult, resultBytes } from "./downscale.js";
import { buildChildEnv, DEFAULT_CHILD_ENV_INHERIT } from "./env.js";

const DEFAULT_COMMAND = "computer-use-linux";
const DEFAULT_SERVER_ID = "computer-use-linux";
const SCREENSHOT_TOOLS = new Set(["screenshot", "get_app_state"]);
/** Every tool reaches a host-owned desktop through a host-owned MCP process. */
const EXTERNAL_EFFECTS: readonly ToolCapabilityKind[] = ["external"];

export type ComputerUseLinuxConnect = (options: ConnectMcpToolsOptions) => Promise<McpToolBridge>;

export interface ComputerUseLinuxToolsOptions {
  /** Host-owned binary command. Defaults to `computer-use-linux`. */
  readonly command?: string;
  /** Binary arguments. Defaults to `["mcp"]`. */
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stderr?: McpStdioTransport["stderr"];
  /** MCP bridge id used only for transport/error metadata. */
  readonly serverId?: string;
  readonly device: DeviceAdapter;
  /** Shared run accounting required by DeviceAdapter admission. */
  readonly runLimits: RunLimits;
  /**
   * Host approval for mutating desktop calls. Defaults to false. A static flag: per-call approval comes from
   * the approval package, which asks for every call because these tools declare external effects.
   */
  readonly approved?: boolean;
  readonly includeSetupTools?: boolean;
  readonly redactor?: SecretRedactor;
  /**
   * Reduces a `screenshot` or `get_app_state` image whose result is over `device.limits.maxChunkBytes`,
   * instead of dropping the result. Called once per oversized result; the reduced result is measured
   * again. Without it, or when it fails or returns an image that is still too big, the
   * `dropped_oversize` marker is returned.
   */
  readonly downscale?: ComputerUseDownscale;
  /** Test/host platform seam; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Test/host seam; production dynamically imports `connectMcpTools` from `@arnilo/prism-extensions/mcp`. */
  readonly connect?: ComputerUseLinuxConnect;
  /** Test/host clock seam for idle release and run wall time; defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface ComputerUseLinuxTools {
  readonly tools: readonly ToolDefinition[];
  /** Whether the MCP bridge to the binary has closed; the package then supplies no tools (plan 234 Task 4). */
  readonly isClosed?: boolean;
  /** Free the session's device seat (the package calls it on `session.closed`). Unknown ids are ignored. */
  release(sessionId: string): void;
  close(): Promise<void>;
}

/** A session holding a device seat, with its current run's device use. */
interface DeviceHolder {
  runId: string;
  calls: number;
  runStartedAt: number;
  lastUsedAt: number;
  inFlight: number;
}

export async function createComputerUseLinuxTools(options: ComputerUseLinuxToolsOptions): Promise<ComputerUseLinuxTools> {
  if ((options.platform ?? process.platform) !== "linux") {
    throw new DevicePolicyError("ERR_PRISM_DEVICE_INPUT", "computer-use-linux requires a Linux host");
  }
  if (options.device?.kind !== "desktop-control") {
    throw new DevicePolicyError("ERR_PRISM_DEVICE_INPUT", "computer-use-linux requires a desktop-control device");
  }

  const policy = resolveDevicePolicy(options.device, { runLimits: options.runLimits });
  // Validate all factory-time admission requirements before spawning/connecting.
  assertDeviceAdmit(policy, { approved: true, activeSessions: 0 });

  const transport: McpStdioTransport = {
    type: "stdio",
    command: options.command ?? DEFAULT_COMMAND,
    args: options.args ?? ["mcp"],
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    // Allow-list default env; never let the SDK inherit the full process.env (P1 hardening).
    env: options.env ?? buildChildEnv({ inherit: DEFAULT_CHILD_ENV_INHERIT }),
    ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
  };
  const bridge = await (options.connect ?? (await import("@arnilo/prism-extensions/mcp")).connectMcpTools)({
    serverId: options.serverId ?? DEFAULT_SERVER_ID,
    transport,
    namePrefix: "",
  });

  const now = options.now ?? Date.now;
  const holders = new Map<string, DeviceHolder>();

  /**
   * Admit one device call against live counts: seats held by other sessions (idle seats are freed first)
   * and this run's device calls and wall time. Admission takes the seat, so the check and the claim are
   * one synchronous step.
   */
  function admit(kind: "read" | "mutating", context: ToolExecutionContext): DeviceHolder {
    const at = now();
    for (const [sessionId, holder] of holders) {
      if (sessionId !== context.sessionId && holder.inFlight === 0 && at - holder.lastUsedAt >= policy.sessionIdleMs) {
        holders.delete(sessionId);
      }
    }
    const held = holders.get(context.sessionId);
    const sameRun = held !== undefined && held.runId === context.runId;
    assertDeviceAdmit(policy, {
      approved: kind === "read" || options.approved === true,
      activeSessions: holders.size - (held === undefined ? 0 : 1),
      run: sameRun ? { calls: held.calls, elapsedMs: at - held.runStartedAt } : { calls: 0, elapsedMs: 0 },
    });
    const holder = held ?? { runId: context.runId, calls: 0, runStartedAt: at, lastUsedAt: at, inFlight: 0 };
    if (!sameRun) {
      // A new run in a holding session starts its own device count and clock.
      holder.runId = context.runId;
      holder.calls = 0;
      holder.runStartedAt = at;
    }
    holder.calls += 1;
    holder.lastUsedAt = at;
    holder.inFlight += 1;
    holders.set(context.sessionId, holder);
    return holder;
  }

  let mutationTail = Promise.resolve();
  const includeSetupTools = options.includeSetupTools === true;
  const tools = bridge.tools
    .filter((tool) => isComputerUseLinuxTool(tool.name, includeSetupTools))
    .map((remote) => {
      const kind = classifyComputerUseLinuxTool(remote.name)!;
      const execute = async (args: JsonObject, context: ToolExecutionContext): Promise<ToolResult> => {
        context.signal?.throwIfAborted();
        const holder = admit(kind, context);
        const operation = () => executeRemote(remote, args, context, policy, options);
        try {
          return await (kind === "read" ? operation() : enqueueMutation(operation));
        } finally {
          holder.inFlight -= 1;
          holder.lastUsedAt = now();
        }
      };
      return {
        ...remote,
        exclusive: kind === "mutating" ? true : remote.exclusive,
        effects: EXTERNAL_EFFECTS,
        effect:
          kind === "read"
            ? { kind: "none", idempotency: "none" as const }
            : { kind: "external_mutation", idempotency: "unsupported" as const },
        execute,
      } satisfies ToolDefinition;
    });

  return {
    tools,
    get isClosed() {
      return bridge.isClosed === true;
    },
    release: (sessionId) => {
      holders.delete(sessionId);
    },
    close: () => bridge.close(),
  };

  async function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = mutationTail;
    let release!: () => void;
    mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

async function executeRemote(
  remote: ToolDefinition,
  args: JsonObject,
  context: ToolExecutionContext,
  policy: ReturnType<typeof resolveDevicePolicy>,
  options: ComputerUseLinuxToolsOptions,
): Promise<ToolResult> {
  context.signal?.throwIfAborted();
  const raw = await remote.execute(args, context);
  if (!raw.error && SCREENSHOT_TOOLS.has(remote.name)) {
    const chunk = acceptDeviceChunk(policy, resultBytes(raw));
    if (!chunk.accepted) {
      const reduced = options.downscale && (await downscaleResult(raw, policy, options.downscale, context.signal));
      if (reduced) return withTrust({ ...reduced, toolCallId: context.toolCallId, name: remote.name }, options.redactor);
      return withTrust(
        {
          toolCallId: context.toolCallId,
          name: remote.name,
          content: [{ type: "text", text: chunk.marker! }],
          value: { marker: chunk.marker, bytes: chunk.bytes },
          metadata: { device: chunk.marker, bytes: chunk.bytes },
        },
        options.redactor,
      );
    }
  }
  return withTrust({ ...raw, toolCallId: context.toolCallId, name: remote.name }, options.redactor);
}

function withTrust(result: ToolResult, redactor: SecretRedactor | undefined): ToolResult {
  const redacted = redactor?.redact(result) ?? result;
  return {
    ...redacted,
    metadata: { ...redacted.metadata, trust: UNTRUSTED_EXTERNAL_TRUST },
  };
}

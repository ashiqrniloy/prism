import type { JsonObject, JsonValue, ToolDefinition, ToolEffectDeclaration, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { createTrace, type MutationRecorder, type MutationTrace, traceFailure } from "./audit.js";
import { errorCode, failureBeforeSend, failureClass } from "./failures.js";
import type { KernelApproval } from "./kernel-approval.js";
import { executeApprovedMutation, renderDraft } from "./mutation.js";
import type { OutboundFields } from "./outbound.js";
import { mergeDraftArgs, requireUnlessDraft, result, type WorkAdapter, writeToolSchema } from "./tool-helpers.js";
import type { WorkToolsOptions } from "./types.js";

/** What a write tool builds its draft payload from. */
export interface WriteToolBuildInput {
  /** The model's arguments without `dryRun`. */
  readonly args: JsonObject;
  readonly options: WorkToolsOptions;
  readonly adapter: WorkAdapter;
  readonly context: ToolExecutionContext;
  /** False for the approval render and a dry run: nothing may be stored. */
  readonly persist: boolean;
}

/**
 * One connector write tool as a row. The tool definition, the approval ask, the dry run and the audit
 * record all come from it, so a new write operation is one more row in `m365-write-tools.ts` or
 * `gws-write-tools.ts`.
 */
export interface WriteToolSpec<Op extends string = string> {
  readonly name: string;
  readonly description: string;
  readonly op: Op;
  /** The tool's own schema properties; `draftId`, `revision` and `dryRun` are added to every row. */
  readonly properties: JsonObject;
  /** It sends to or shares with addresses, so the package registers it only with a recipient policy. */
  readonly sendsToRecipients?: true;
  /**
   * The draft is built from what the provider holds (`adapter.readTarget`): a message to reply to, or an
   * event with its guests. `"recheck"` reads it again just before the send and refuses a changed one.
   */
  readonly readsTarget?: "once" | "recheck";
  /** What the ask names when the payload has no recipients: a list, folder or document, never a title or content. */
  readonly target?: (payload: JsonObject) => string | undefined;
  /**
   * What the host's outbound check sees: the payload keys that hold the subject and the text, `{}` when
   * the row sends only a file or its target, `"none"` when it sends no content at all.
   */
  readonly outbound: OutboundFields | "none";
  /** Check the arguments and return the draft payload (with `draftId` and `revision`, when given). */
  readonly build: (input: WriteToolBuildInput) => Promise<JsonObject> | JsonObject;
}

/** A row and the adapter that runs it. */
export interface WriteToolBinding {
  readonly spec: WriteToolSpec;
  readonly adapter: WorkAdapter;
}

/** What the package entry adds to the write tools; `createWorkTools` runs them without it. */
export interface WriteToolRuntime {
  /** Kernel mode: approval is the kernel's `tool.call` ask instead of the approval service. */
  readonly kernel?: KernelApproval;
  readonly recorder?: MutationRecorder;
}

const NO_EFFECT = { kind: "none", idempotency: "none" } as const satisfies ToolEffectDeclaration;
const SERVICE_EFFECT = { kind: "external_mutation", idempotency: "tool_managed" } as const satisfies ToolEffectDeclaration;
const KERNEL_EFFECT = { kind: "external_mutation", idempotency: "required" } as const satisfies ToolEffectDeclaration;

/**
 * Whether a call is a dry run. The effect declaration, the approval ask and the execution all decide
 * with this one check: only the boolean `true` turns the ask and the send off together.
 */
export function isDryRun(args: JsonObject): boolean {
  return args.dryRun === true;
}

function withoutDryRun(args: JsonObject): JsonObject {
  const { dryRun: _dryRun, ...rest } = args;
  return rest;
}

/** A `build` that merges `fields` over the draft named by `draftId`. */
export function mergedPayload(spec: { readonly fields: readonly string[]; readonly required: readonly string[] }): WriteToolSpec["build"] {
  return ({ args, adapter }) => mergeDraftArgs(args, adapter, spec);
}

/** A `build` that passes the arguments through, with `required` checked unless a draft is named. */
export function argsPayload(required: readonly string[] = []): WriteToolSpec["build"] {
  return ({ args }) => {
    requireUnlessDraft(args, required);
    return args;
  };
}

/** Render a write call for the ask or a dry run, and record on `trace` what it would send; stores and sends nothing. */
export async function renderWrite(
  { spec, adapter }: WriteToolBinding,
  options: WorkToolsOptions,
  args: JsonObject,
  context: ToolExecutionContext,
  trace: MutationTrace,
) {
  const payload = await spec.build({ args: withoutDryRun(args), options, adapter, context, persist: false });
  return renderDraft(options, adapter, spec.op, payload, trace);
}

/** The tool definition of a row. */
export function writeTool(binding: WriteToolBinding, options: WorkToolsOptions, runtime: WriteToolRuntime): ToolDefinition {
  const { spec } = binding;
  const effect = runtime.kernel ? KERNEL_EFFECT : SERVICE_EFFECT;
  return {
    name: spec.name,
    description: spec.description,
    parameters: writeToolSchema(spec.properties),
    effect: (args) => (isDryRun(args) ? NO_EFFECT : effect),
    effects: ["network", "external"],
    execute: (args, context) => (isDryRun(args) ? dryRun : runWrite)(binding, options, runtime, args, context),
  };
}

type WriteCall = (
  binding: WriteToolBinding,
  options: WorkToolsOptions,
  runtime: WriteToolRuntime,
  args: JsonObject,
  context: ToolExecutionContext,
) => Promise<ToolResult>;

const dryRun: WriteCall = async (binding, options, runtime, args, context) => {
  const trace = createTrace(binding, context.toolCallId);
  runtime.recorder?.open(context.sessionId, trace);
  try {
    const { payload, payloadDigest, recipients } = await renderWrite(binding, options, args, context, trace);
    trace.record.status = "dry_run";
    const value = { status: "dry_run", op: binding.spec.op, recipients, payloadDigest, payload: displayPayload(payload), untrusted: true };
    return audited(binding, context, trace, value);
  } catch (error) {
    traceFailure(trace, error);
    throw error;
  }
};

const runWrite: WriteCall = async (binding, options, runtime, args, context) => {
  const { spec, adapter } = binding;
  // In kernel mode the ask already opened the call's record.
  const asked = runtime.kernel && runtime.recorder?.find(context.sessionId, context.toolCallId);
  const trace = asked ?? createTrace(binding, context.toolCallId);
  runtime.recorder?.open(context.sessionId, trace);
  try {
    const kernelAsk = runtime.kernel?.take(args, context);
    const payload = await spec.build({ args: withoutDryRun(args), options, adapter, context, persist: true });
    const recheckTarget = spec.readsTarget === "recheck";
    const run = {
      options,
      adapter,
      op: spec.op,
      outbound: spec.outbound,
      context,
      trace,
      recheckTarget,
      ...(kernelAsk ? { kernelAsk } : {}),
    };
    return audited(binding, context, trace, await executeApprovedMutation(run, payload));
  } catch (error) {
    if (trace.record.status !== "executed") traceFailure(trace, error);
    // The kernel turns any error of a `required` effect into an unknown outcome, so a known one is a value.
    if (!runtime.kernel || trace.record.status === "unknown") throw error;
    return audited(binding, context, trace, refusal(trace, error));
  }
};

function refusal({ record, dispatched }: MutationTrace, error: unknown): JsonObject {
  const classify = dispatched ? failureClass : failureBeforeSend;
  return {
    status: record.status,
    code: errorCode(error),
    message: error instanceof Error ? error.message : String(error),
    retryable: classify(error) === "failed_retryable",
    ...(record.draftId === undefined ? {} : { draftId: record.draftId }),
    ...(record.revision === undefined ? {} : { revision: record.revision }),
    untrusted: true,
  };
}

function audited({ spec, adapter }: WriteToolBinding, context: ToolExecutionContext, trace: MutationTrace, value: unknown): ToolResult {
  const base = result(context, spec.name, adapter.provider, value);
  // The record holds only strings, numbers and arrays of strings; the interface has no index signature.
  return { ...base, metadata: { ...base.metadata, workMutation: { ...trace.record } as unknown as JsonValue } };
}

/** The payload as the model may see it: an upload's resolved host path is dropped and its bytes shown as size and hash. */
function displayPayload(payload: JsonObject): JsonObject {
  const { filePath: _hostPath, byteLength, contentHash, ...rest } = payload;
  if (contentHash === undefined) return rest;
  return { ...rest, file: { byteLength: byteLength ?? null, contentHash } };
}

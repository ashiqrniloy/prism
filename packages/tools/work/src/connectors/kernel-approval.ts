import { createHash } from "node:crypto";
import {
  type HookContext,
  type JsonObject,
  type SessionContext,
  type ToolCallDecision,
  type ToolCallHookPayload,
  type ToolExecutionContext,
  toolEffectArgumentsHash,
} from "@arnilo/prism";
import { createTrace, type MutationRecorder, type MutationTrace, traceFailure } from "./audit.js";
import { callKey, forgetSession, remember } from "./bounded-map.js";
import { WorkToolError } from "./errors.js";
import { isRunning, type RenderedDraft } from "./mutation.js";
import { oneLine, wellFormed } from "./one-line.js";
import type { WorkToolsOptions } from "./types.js";
import { isDryRun, renderWrite, type WriteToolBinding, type WriteToolSpec } from "./write-tool.js";

/** Longest ask reason, in characters. */
export const MAX_ASK_REASON_CHARS = 512;
/** Recipients an ask names; the rest are counted. */
const MAX_ASK_RECIPIENTS = 8;
/** Longest single recipient or target an ask shows; the middle of a longer one is cut, so a domain stays visible. */
const MAX_ASK_NAME_CHARS = 80;
/**
 * Uploads, replies and event changes of one session whose content hash is kept while they wait for approval.
 * Past it the oldest is forgotten, and refused if it is resumed: an ask the user abandoned never settles.
 */
export const MAX_PENDING_UPLOAD_ASKS = 128;

/**
 * The content an ask covered beyond the call's arguments, by call id. For an upload: a hash of the path in
 * the root, and of the bytes. For a write on what the provider holds: a hash of the arguments, and of the payload.
 */
export type UploadAsks = {
  readonly [callId: string]: {
    readonly path: string;
    readonly contentHash: string;
    /** Rises with each ask: a store may not keep the order of the keys. */
    readonly order: number;
  };
};

/** Session state that survives a suspension and a new process. */
export interface UploadAskState {
  get(session: SessionContext): UploadAsks;
  set(session: SessionContext, value: UploadAsks): Promise<void>;
}

export interface KernelApprovalOptions {
  readonly tools: ReadonlyMap<string, WriteToolBinding>;
  readonly connectors: WorkToolsOptions;
  readonly recorder: MutationRecorder;
  readonly uploads: UploadAskState;
}

interface AskRecord {
  readonly argumentsHash: string;
  readonly payloadDigest: string;
}

/**
 * Approval of connector writes by the kernel's own ask. `decide` is the package's `tool.call` handler:
 * it renders the write and asks. `take` is the proof `execute` needs: the ask of this very call, used
 * once. A call that reached `execute` without one (the hook disabled, or a direct dispatch) is refused.
 */
export interface KernelApproval {
  decide(payload: ToolCallHookPayload, context: HookContext): Promise<ToolCallDecision | undefined>;
  take(args: JsonObject, context: ToolExecutionContext): { readonly payloadDigest: string };
  /** The call settled: forget its ask and the file it named. */
  settled(sessionId: string, callId: string, session: SessionContext | undefined): Promise<void> | undefined;
  closeSession(sessionId: string): void;
}

export function createKernelApproval({ tools, connectors, recorder, uploads }: KernelApprovalOptions): KernelApproval {
  const asks = new Map<string, AskRecord>();

  const stage = async (
    binding: WriteToolBinding,
    call: ToolCallHookPayload,
    context: HookContext,
    trace: MutationTrace,
  ): Promise<RenderedDraft> => {
    if (!context.session?.ownership) {
      throw new WorkToolError("ERR_PRISM_WORK_POLICY", "connector writes need agent ownership; nothing was sent");
    }
    if (call.args.draftId && typeof call.args.revision !== "number") {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", "revision is required with draftId: the approval is for one revision of the draft");
    }
    const execution = { sessionId: call.sessionId, runId: call.runId, toolCallId: call.callId, signal: context.signal };
    const rendered = await renderWrite(binding, connectors, call.args, execution, trace);
    assertSendable(rendered);
    const content = boundContent(binding.spec, call.args, rendered);
    if (content) await bindContent(uploads, context.session, call.callId, content, recorder.resumed(call.sessionId, call.callId));
    return rendered;
  };

  return {
    async decide(call, context) {
      const binding = tools.get(call.name);
      if (!binding || isDryRun(call.args)) return undefined;
      const key = callKey(call.sessionId, call.callId);
      // Only the latest round counts: a rewrite by another package fires this handler again.
      asks.delete(key);
      const trace = createTrace(binding, call.callId);
      recorder.open(call.sessionId, trace);
      try {
        const rendered = await stage(binding, call, context, trace);
        trace.asked = true;
        remember(asks, key, { argumentsHash: toolEffectArgumentsHash(call.args), payloadDigest: rendered.payloadDigest });
        return { ask: askReason(binding.spec, rendered) };
      } catch (error) {
        traceFailure(trace, error);
        // Any other error reaches the model as the kernel's fixed text and observers as `hook.error`.
        if (!(error instanceof WorkToolError)) throw error;
        return { deny: error.message };
      }
    },
    take(args, context) {
      const key = callKey(context.sessionId, context.toolCallId);
      const ask = asks.get(key);
      asks.delete(key);
      if (ask?.argumentsHash !== toolEffectArgumentsHash(args)) {
        throw new WorkToolError("ERR_PRISM_WORK_POLICY", "This call was not asked about; nothing was sent. Call the tool again.");
      }
      if (!context.idempotencyKey) {
        throw new WorkToolError("ERR_PRISM_WORK_IDEMPOTENCY", "A kernel-approved write needs the kernel's per-call key; nothing was sent");
      }
      return ask;
    },
    settled(sessionId, callId, session) {
      asks.delete(callKey(sessionId, callId));
      if (!session) return undefined;
      const { [callId]: settledUpload, ...waiting } = uploads.get(session);
      return settledUpload ? uploads.set(session, waiting) : undefined;
    },
    closeSession: (sessionId) => forgetSession(asks, sessionId),
  };
}

/** A draft that already ran, or was rejected and has not changed, cannot be sent: say so instead of asking. */
function assertSendable({ draft, payloadDigest }: RenderedDraft): void {
  if (!draft) return;
  if (isRunning(draft)) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_EXECUTED", `Draft ${draft.draftId} is already ${draft.status}; nothing was sent`);
  }
  if (draft.status === "rejected" && payloadDigest === draft.payloadDigest) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_REJECTED", `Draft ${draft.draftId} was rejected; change it to send it`);
  }
}

interface BoundContent {
  /** What the content was read from; other arguments start over. */
  readonly path: string;
  readonly contentHash: string;
  /** What to say when it changed. */
  readonly subject: string;
}

/** What a call sends that its arguments do not show, or undefined when they show all of it. */
function boundContent(spec: WriteToolSpec, args: JsonObject, { payload, payloadDigest }: RenderedDraft): BoundContent | undefined {
  const { sandboxPath, draftId } = args;
  const { contentHash } = payload;
  if (typeof sandboxPath === "string" && typeof contentHash === "string") {
    const path = createHash("sha256").update(sandboxPath).digest("hex").slice(0, 16);
    return { path, contentHash, subject: "The file" };
  }
  // A named draft holds what was read when it was made, and its revision is in the arguments.
  if (!spec.readsTarget || draftId) return undefined;
  return { path: toolEffectArgumentsHash(args).slice(-16), contentHash: payloadDigest, subject: "The message or event" };
}

/**
 * The kernel binds an approval to the call's arguments, and a file, a message or an event can change while
 * the run is suspended. The first ask keeps the content's hash in session state; a later ask for the same
 * call and source with other content is refused, and so is a resumed call whose hash was forgotten.
 */
async function bindContent(
  uploads: UploadAskState,
  session: SessionContext,
  callId: string,
  { path, contentHash, subject }: BoundContent,
  resumed: boolean,
): Promise<void> {
  const waiting = uploads.get(session);
  const asked = waiting[callId];
  if (asked?.path === path) {
    if (asked.contentHash === contentHash) return;
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_DIGEST", `${subject} changed after approval was asked for; call the tool again`);
  }
  if (!asked && resumed) {
    throw new WorkToolError("ERR_PRISM_WORK_DRAFT_DIGEST", "This approval is too old to compare with the content now; call the tool again");
  }
  const others = Object.entries(waiting)
    .filter(([id]) => id !== callId)
    .sort(([, a], [, b]) => a.order - b.order)
    .slice(-(MAX_PENDING_UPLOAD_ASKS - 1));
  const order = (others.at(-1)?.[1].order ?? 0) + 1;
  await uploads.set(session, { ...Object.fromEntries(others), [callId]: { path, contentHash, order } });
}

/** `<tool>: <op> to <recipients or target>; payload sha256:<12 hex>`, with no subject, body or file name. */
export function askReason(spec: WriteToolSpec, { payload, payloadDigest, recipients }: RenderedDraft): string {
  const digest = `; payload ${payloadDigest.slice(0, "sha256:".length + 12)}`;
  const shown = recipients.slice(0, MAX_ASK_RECIPIENTS).map(plainName).join(", ");
  const more = recipients.length > MAX_ASK_RECIPIENTS ? ` +${recipients.length - MAX_ASK_RECIPIENTS} more` : "";
  const target = plainName(spec.target?.(payload) ?? "the connected account");
  // A change to an event names the event too: its guests alone do not say what changes.
  const event = spec.readsTarget === "recheck" ? `${target}, notifying ` : "";
  const head = `${spec.name}: ${spec.op} to ${recipients.length > 0 ? `${event}${shown}` : target}`;
  const room = MAX_ASK_REASON_CHARS - digest.length - more.length;
  return wellFormed(`${head.length > room ? `${head.slice(0, room - 1)}…` : head}${more}${digest}`);
}

/** A model-supplied name on one line, the middle of a long one cut. */
function plainName(value: string): string {
  const line = oneLine(value);
  if (line.length <= MAX_ASK_NAME_CHARS) return line;
  const tail = Math.floor(MAX_ASK_NAME_CHARS * 0.6);
  return `${line.slice(0, MAX_ASK_NAME_CHARS - tail - 1)}…${line.slice(-tail)}`;
}

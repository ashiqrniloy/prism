import type { Agent, OwnershipScope, SecretRedactor } from "@arnilo/prism";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import type { AdmissionAudit } from "./admission-audit.js";
import type { ChannelDeliveryJournal } from "./delivery.js";
import type { ThreadSessions } from "./shared-thread.js";
import type { ChannelStateStore } from "./state.js";
import type {
  ChannelAuthorization,
  ChannelInboundEvent,
  ChannelOperationRecord,
  ChannelRuntimeOptions,
  ResolvedChannelLimits,
} from "./types.js";

export const MAX_ID_BYTES = 256;
export const MAX_ERROR_BYTES = 512;
export const TRUNCATION_MARKER = "…[truncated]";
/** The only failure text a chat sees; the error itself goes to the host logger under the reference. */
export const FAILURE_NOTICE = "Something went wrong; the request was not completed.";
export const HELP_TEXT =
  "Commands: /help lists commands, /status shows the agent's state, /new starts a new conversation, " +
  "/cancel stops the current request or drops one awaiting a decision.";
export const COMMAND_NAMES: ReadonlySet<string> = new Set(["help", "status", "new", "cancel"]);
export const AWAITING_DECISION_NOTICE = "A previous request is awaiting a decision. Answer it, or send /cancel to drop it.";
export const APPROVAL_REISSUED_NOTICE = "That approval expired; here it is again.";
export const APPROVAL_SENT_NOTICE = "This request needs approval. An approver has been asked; send /cancel to drop it.";
export const APPROVAL_UNSENT_NOTICE = "This request needs approval, but the approvers may not have been reached. Send /cancel to drop it.";
export const REQUESTER_LOST_NOTICE = "The person who asked no longer has access. The request will not continue.";

export type CommandName = "help" | "status" | "new" | "cancel";

/** Outcome of {@link parseCommand}: a known command, `ignored` (addressed to another bot), or `undefined` (ordinary text). */
export type ParsedCommand = { readonly name: CommandName; readonly args: string } | "ignored";

/**
 * A message is a command only when its first token, after stripping one `@<name>` suffix, is a
 * known command name. `@<name>` must equal `botName` when the adapter knows it (case-insensitive,
 * as Telegram usernames are); a command addressed to another bot is `ignored`. Any other text
 * starting with `/` ("/etc/hosts is down") is `undefined`: an ordinary turn.
 */
export function parseCommand(text: string, botName?: string): ParsedCommand | undefined {
  const match = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match === null) return undefined;
  const name = match[1].toLowerCase();
  if (!COMMAND_NAMES.has(name)) return undefined;
  const addressee = match[2];
  if (addressee !== undefined && botName !== undefined && addressee.toLowerCase() !== botName.toLowerCase()) return "ignored";
  return { name: name as CommandName, args: (match[3] ?? "").trim() };
}
export const MAX_ATTACHMENT_REFS = 8;
export const MAX_ATTACHMENT_META_BYTES = 256;
export const UNSUPPORTED_MEDIA_NOTICE = "That attachment cannot be processed by the selected agent.";

export interface Turn {
  /** Replaced once by the admitted event with its prepared attachment text (`ChannelAdmitOptions.prepare`). */
  event: ChannelInboundEvent;
  readonly authorization: ChannelAuthorization;
  readonly ownership: OwnershipScope;
  readonly alias?: string;
  readonly operationId: string;
  cancelled: boolean;
  controller?: AbortController;
  opVersion?: number;
  opRecord?: ChannelOperationRecord;
  lease?: RouteLease;
}

export interface RouteLease {
  readonly key: string;
  token: string;
  fencingToken: number;
  expiresAt: number;
}

export interface RouteState {
  readonly connectionId: string;
  readonly externalConversationId: string;
  /** The sender, or `SHARED_THREAD_ACTOR` (`shared-thread.ts`). */
  readonly externalActorId: string;
  readonly threadId?: string;
  readonly alias?: string;
  generation: number;
  sessionId?: string;
  leafId?: string;
  suspended: boolean;
  suspendedRun?: { readonly operationId: string; readonly runId: string; readonly sessionId: string; readonly approvalId?: string };
  resuming: boolean;
  pumping: boolean;
  hydrated: boolean;
  bindingVersion?: number;
  ownershipHint?: OwnershipScope;
  lease?: RouteLease;
  readonly queue: Turn[];
  active?: Turn;
}

export interface Counters {
  admitted: number;
  denied: number;
  unsupported: number;
  duplicates: number;
  completed: number;
  failed: number;
  cancelled: number;
  suspended: number;
  deliveries: number;
  deliveryFailures: number;
  renderFallbacks: number;
  truncated: number;
  storageFailures: number;
  leaseLosses: number;
}

export interface RuntimeContext {
  readonly agent: Agent;
  readonly options: ChannelRuntimeOptions;
  readonly threads: ThreadSessions;
  /** Set only with `onAdmission`. */
  readonly audit: AdmissionAudit | undefined;
  readonly lifecycle?: HostLifecycle;
  /** Aborts active/queued work when the shared lifecycle's drain bound expires. */
  abortForDrain: () => void;
  readonly limits: ResolvedChannelLimits;
  readonly redactor: SecretRedactor | undefined;
  readonly journal: ChannelStateStore | undefined;
  readonly replies: ChannelDeliveryJournal | undefined;
  readonly approvals: ReturnType<typeof import("./approvals.js").createChannelApprovalStore> | undefined;
  readonly leaseOwnerId: string;
  readonly counters: Counters;
  readonly routes: Map<string, RouteState>;
  readonly seenEvents: Map<string, { ids: Set<string>; order: string[] }>;
  readonly inflight: Set<Promise<void>>;
  readonly slotWaiters: (() => void)[];
  activeRuns: number;
  stopped: boolean;
}

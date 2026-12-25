// Plan 079 Task 7 (split by plan 263 Task 10): the signal-cli v0.14.8 JSON-RPC wire. Framing, the
// errors, reply chunks with command-text controls, and `receive` notifications parsed into events.
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import type { OwnershipScope } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { assertConnectionId, chunkText } from "./adapter-kit.js";
import type { CheckpointStore, LeaseStore } from "./checkpoint-contract.js";
import { type ChannelTextFormat, type RenderedPiece, renderCard, renderPieces } from "./render.js";
import { ChannelPolicyRequiredError } from "./secret-ref.js";
import type { ChannelInboundEvent, ChannelReceiverReport, ChannelReply, ChannelReplyFile } from "./types.js";

/** Only this externally operated signal-cli release's JSON-RPC shape is supported. */
export const SIGNAL_CLI_VERSION = "0.14.8";
export const SIGNAL_TEXT_CODE_UNITS = 2_000;
/** At least what the `/approve` and `/deny` lines of an approval card add to its text. */
export const SIGNAL_COMMANDS_CODE_UNITS = 200;
const RECEIVER_KEY_PREFIX = "r1:";
const SERVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SignalRpcError extends Error {
  constructor(readonly detail: string) {
    super("Signal RPC request failed");
    this.name = "SignalRpcError";
  }
}

export class SignalTransportError extends Error {
  constructor() {
    super("Signal bridge unavailable");
    this.name = "SignalTransportError";
  }
}

export class SignalDeliveryUnknownError extends Error {
  constructor() {
    super("Signal delivery outcome unknown");
    this.name = "SignalDeliveryUnknownError";
  }
}

export class SignalLineReader {
  private buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes: number) {}

  push(chunk: Buffer): unknown[] {
    if (chunk.byteLength > this.maxFrameBytes || this.buffer.byteLength + chunk.byteLength > this.maxFrameBytes + 1) {
      throw new RangeError("Signal JSON-RPC frame exceeds maxFrameBytes");
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) break;
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      if (line.byteLength === 0) continue;
      if (line.byteLength > this.maxFrameBytes) throw new RangeError("Signal JSON-RPC frame exceeds maxFrameBytes");
      try {
        messages.push(JSON.parse(line.subarray(0, line.byteLength > 0 && line.at(-1) === 0x0d ? -1 : undefined).toString("utf8")));
      } catch {
        throw new TypeError("Signal JSON-RPC frame is malformed");
      }
    }
    return messages;
  }
}

export function receiverKey(connectionId: string): string {
  return `${RECEIVER_KEY_PREFIX}${connectionId}`;
}

export function rpcId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}

export function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function serviceId(value: unknown): string | undefined {
  return typeof value === "string" && SERVICE_ID.test(value) ? value.toLowerCase() : undefined;
}

function signalChunks(text: string): string[] {
  return chunkText(text, { maxChars: SIGNAL_TEXT_CODE_UNITS });
}

function approvalText(controls: ChannelReply["controls"]): string | undefined {
  if (controls === undefined) return undefined;
  if (controls.length === 0 || controls.length > 8) return undefined;
  const commands: string[] = [];
  for (const control of controls) {
    const uiMatch = /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(control.value);
    if (uiMatch) {
      if (typeof control.label !== "string" || !control.label.length || Buffer.byteLength(control.label) > 64) return undefined;
      commands.push(`Reply /answer ${uiMatch[1]} ${uiMatch[2]} (${control.label})`);
      continue;
    }
    const match = /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(control.value);
    if (match === null || match[1] === undefined || match[2] === undefined) return undefined;
    commands.push(match[1] === "a" ? `Reply /approve ${match[2]} to allow once.` : `Reply /deny ${match[2]} to deny.`);
  }
  return commands.join("\n");
}

/** The `send` text parameters of each message: a final reply with `textStyle` ranges, anything else as plain text. */
export function replyMessages(
  reply: ChannelReply,
  format: ChannelTextFormat | undefined,
): ReadonlyArray<{ readonly message: string; readonly textStyle?: readonly string[] }> | undefined {
  if (reply.card === true && format !== "plain") {
    const commands = approvalText(reply.controls);
    if (commands === undefined) return undefined;
    const { text, styles } = renderCard("signal", reply.text);
    return [{ message: `${text}\n\n${commands}`, ...(styles.length === 0 ? {} : { textStyle: styles }) }];
  }
  const pieces: readonly RenderedPiece[] =
    format === "plain" || reply.kind !== "final" || reply.controls !== undefined
      ? []
      : renderPieces("signal", reply.text, SIGNAL_TEXT_CODE_UNITS);
  if (pieces.length === 0) return replyChunks(reply)?.map((message) => ({ message }));
  return pieces.map((piece) => ({ message: piece.text, ...(piece.styles.length === 0 ? {} : { textStyle: piece.styles }) }));
}

/** signal-cli takes an attachment as an RFC 2397 data URI, its file name URL-encoded. */
export function attachmentUri(file: ChannelReplyFile): string {
  return `data:${file.mimeType};filename=${encodeURIComponent(file.fileName)};base64,${Buffer.from(file.bytes).toString("base64")}`;
}

function replyChunks(reply: ChannelReply): string[] | undefined {
  const controls = approvalText(reply.controls);
  if (reply.controls !== undefined && controls === undefined) return undefined;
  const chunks = signalChunks(reply.text);
  if (controls === undefined) return chunks;
  if (chunks.length === 0) return signalChunks(controls);
  const last = chunks.length - 1;
  const combined = `${chunks[last]}\n\n${controls}`;
  if (combined.length <= SIGNAL_TEXT_CODE_UNITS) {
    chunks[last] = combined;
  } else {
    chunks.push(...signalChunks(controls));
  }
  return chunks;
}

export function rpcFailureReason(
  error: SignalRpcError,
): "signal_rate_limited" | "signal_captcha_required" | "signal_relink_required" | "signal_identity_changed" | "signal_rpc_error" {
  const detail = error.detail.toLowerCase();
  if (detail.includes("captcha")) return "signal_captcha_required";
  if (detail.includes("rate") || detail.includes("429")) return "signal_rate_limited";
  if (detail.includes("untrusted identity") || detail.includes("identity key")) return "signal_identity_changed";
  if (detail.includes("relink") || detail.includes("unregistered")) return "signal_relink_required";
  return "signal_rpc_error";
}

export function notificationEvent(
  value: unknown,
  connectionId: string,
  account: string,
  subscription: number | undefined,
): ChannelInboundEvent | "account_mismatch" | undefined {
  const message = asRecord(value);
  if (message?.jsonrpc !== "2.0" || message.method !== "receive") return undefined;
  const params = asRecord(message.params);
  const result = params === undefined ? undefined : asRecord(params.result);
  if (result === undefined || integer(params?.subscription) !== subscription) return undefined;
  if (result.account !== account) return "account_mismatch";
  const envelope = asRecord(result.envelope);
  const actorId = serviceId(envelope?.sourceUuid);
  const timestamp = integer(envelope?.timestamp);
  const sourceDevice = integer(envelope?.sourceDevice);
  const dataMessage = asRecord(envelope?.dataMessage);
  if (
    actorId === undefined ||
    timestamp === undefined ||
    sourceDevice === undefined ||
    dataMessage === undefined ||
    typeof dataMessage.message !== "string" ||
    dataMessage.groupInfo !== undefined ||
    (dataMessage.attachments !== undefined && (!Array.isArray(dataMessage.attachments) || dataMessage.attachments.length > 0))
  ) {
    return undefined;
  }
  const eventId = createHash("sha256")
    .update(
      `${connectionId}\u0000${account}\u0000${actorId}\u0000${sourceDevice}\u0000${timestamp}\u0000${integer(dataMessage.timestamp) ?? timestamp}`,
    )
    .digest("base64url");
  return {
    connectionId,
    externalConversationId: actorId,
    externalActorId: actorId,
    eventId,
    text: dataMessage.message,
    receivedAt: new Date().toISOString(),
    claims: { platform: "signal", messageType: "direct_text" },
  };
}

export interface SignalAdapterOptions {
  /** Stable host-selected connection id; never read from Signal input. */
  readonly connectionId: string;
  /** Absolute, host-selected private Unix socket path; TCP and HTTP bridges are unsupported. */
  readonly socketPath: string;
  /** Account selected by the externally supervised signal-cli daemon. */
  readonly account: string;
  /** Must be the adapter's fixed compatibility target, `SIGNAL_CLI_VERSION`. */
  readonly signalCliVersion: typeof SIGNAL_CLI_VERSION;
  /** Explicit operator policy/license gate; construction rejects a missing or malformed attestation. */
  readonly policy: SignalPolicyGate;
  /** Probed before subscription so unavailable durable storage prevents receipt. */
  readonly checkpoints: CheckpointStore;
  /** Service-owned receiver lease; one subscriber per connection. */
  readonly leases: LeaseStore;
  readonly cursorOwnership: OwnershipScope;
  /** Set only for a signal-cli daemon started without `-a`; RPCs then include the configured account. */
  readonly multiAccount?: boolean;
  /** Test seam. Defaults to Node's `createConnection(socketPath)`. */
  readonly connect?: (socketPath: string) => Socket;
  readonly maxFrameBytes?: number;
  readonly maxPendingRequests?: number;
  readonly maxPendingEvents?: number;
  readonly requestTimeoutMs?: number;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly leaseTtlMs?: number;
  /**
   * How a final reply's Markdown is sent (default `"markdown"`): rendered for Signal's text styles, or with `"plain"` as
   * written. Notices and previews are always plain; an approval card formats only its code blocks.
   */
  readonly format?: ChannelTextFormat;
  /**
   * Receiver state reports: `degraded` while a dropped daemon connection reconnects, `running` when it
   * is back, `stopped` when the receiver lease is lost. `connectSignal` turns them into `health()`.
   */
  readonly onReceiverState?: ChannelReceiverReport;
  /** Shared host lifecycle: ignores new notifications and pauses reconnects while draining. */
  readonly lifecycle?: HostLifecycle;
}

export interface SignalAdapterHealth {
  readonly bridge: "unavailable" | "connected";
  readonly subscription: "inactive" | "active" | "paused";
  readonly account: "unverified" | "ready" | "mismatch" | "identity_changed";
}

/** Explicit host attestation; Prism does not decide Signal acceptable use or GPL obligations. */
export interface SignalPolicyGate {
  readonly acceptableUse: "operator_approved";
  readonly gplDistribution: "operator_approved";
  /** Host's recorded current Signal Terms version/date; revisiting it is an operator obligation. */
  readonly termsVersion: string;
}

/** The operator's attestation, checked before anything else runs; nothing defaults it. */
export function assertSignalPolicy(policy: SignalPolicyGate | undefined): void {
  if (
    policy?.acceptableUse !== "operator_approved" ||
    policy.gplDistribution !== "operator_approved" ||
    typeof policy.termsVersion !== "string" ||
    !/^\S{1,64}$/.test(policy.termsVersion)
  ) {
    throw new ChannelPolicyRequiredError();
  }
}

/** The adapter's construction checks: bounded ids, an absolute socket path, the pinned version and the policy. */
export function validateSignalOptions(options: {
  readonly connectionId: string;
  readonly socketPath: string;
  readonly account: string;
  readonly signalCliVersion: string;
  readonly policy: SignalPolicyGate;
}): void {
  assertConnectionId(options.connectionId, "Signal");
  if (
    typeof options.socketPath !== "string" ||
    !options.socketPath.startsWith("/") ||
    options.socketPath.includes("\0") ||
    Buffer.byteLength(options.socketPath, "utf8") > 1024
  ) {
    throw new TypeError("Signal socketPath must be a bounded absolute Unix socket path");
  }
  if (typeof options.account !== "string" || options.account.length === 0 || Buffer.byteLength(options.account, "utf8") > 128) {
    throw new TypeError("Signal account must be a bounded non-empty string");
  }
  if (options.signalCliVersion !== SIGNAL_CLI_VERSION) throw new TypeError(`Signal adapter supports signal-cli ${SIGNAL_CLI_VERSION} only`);
  assertSignalPolicy(options.policy);
}

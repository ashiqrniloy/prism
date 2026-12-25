// Plan 270 Task 3: the options every `connect*` function takes, and the one place they reach the runtime.
import type { Agent } from "@arnilo/prism";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import type { CheckpointStore, LeaseStore } from "./checkpoint-contract.js";
import type { ChannelTextFormat } from "./render.js";
import { resolveChannelSecretRef } from "./secret-ref.js";
import type { ChannelThreadSessions } from "./shared-thread.js";
import type {
  ChannelAuthorization,
  ChannelAuthorizeInput,
  ChannelConnectionHealth,
  ChannelLimits,
  ChannelRuntimeOptions,
} from "./types.js";

/** Options shared by every `connect*` function. */
export interface ChannelConnectOptions {
  /** Required: maps a sender to a verified grant, or `false`. There is no allow-all default. */
  readonly authorize: (
    input: ChannelAuthorizeInput,
  ) => ChannelAuthorization | false | undefined | Promise<ChannelAuthorization | false | undefined>;
  readonly connectionId?: string;
  /**
   * Durable channel state: bindings, the operation and delivery journals, approvals and HostUi pairings all
   * live here (an in-memory store when omitted). Pass a durable store for approvals that survive a restart.
   */
  readonly checkpoints?: CheckpointStore;
  readonly leases?: LeaseStore;
  readonly limits?: ChannelLimits;
  /**
   * How a final reply's Markdown is sent (default `"markdown"`): rendered for the platform, or with `"plain"` as
   * written. Notices and previews are always plain; an approval card formats only its code blocks. Discord renders Markdown itself, so there the
   * option changes nothing.
   */
  readonly format?: ChannelTextFormat;
  /** Send the final message's `image` and `document` blocks as files (default false; see `ChannelRuntimeOptions.sendFiles`). */
  readonly sendFiles?: boolean;
  /**
   * `"shared"` gives each thread one session for all its authorized senders (default `"per_actor"`); it needs
   * `sharedOwnership`. Messages outside a thread stay per sender. Signal and email have no threads.
   */
  readonly threadSessions?: ChannelThreadSessions;
  /** See `ChannelRuntimeOptions.sharedOwnership`. */
  readonly sharedOwnership?: ChannelRuntimeOptions["sharedOwnership"];
  /** See `ChannelRuntimeOptions.speakerLabel`. */
  readonly speakerLabel?: ChannelRuntimeOptions["speakerLabel"];
  /** See `ChannelRuntimeOptions.approvers`. */
  readonly approvers?: ChannelRuntimeOptions["approvers"];
  /** See `ChannelRuntimeOptions.decisionUrl`. */
  readonly decisionUrl?: ChannelRuntimeOptions["decisionUrl"];
  /** See `ChannelRuntimeOptions.onAdmission`. */
  readonly onAdmission?: ChannelRuntimeOptions["onAdmission"];
  /**
   * Reference (env: or keyring:) to the key that hashes platform ids in admission records. A literal throws
   * `ChannelTokenLiteralError`.
   */
  readonly auditKey?: string;
  /** See `ChannelRuntimeOptions.auditRawIds`. */
  readonly auditRawIds?: boolean;
  /** Every receiver state change (see `ChannelConnectionHandle.health()`); a throwing listener is ignored. */
  readonly onStateChange?: (health: ChannelConnectionHealth) => void;
  /** Shared host lifecycle: new events are refused and the receiver pauses while draining. */
  readonly lifecycle?: HostLifecycle;
}

type SharedRuntimeOption =
  | "limits"
  | "sendFiles"
  | "threadSessions"
  | "sharedOwnership"
  | "speakerLabel"
  | "approvers"
  | "decisionUrl"
  | "onAdmission"
  | "auditKey"
  | "auditRawIds"
  | "lifecycle";

/** The shared options as `createChannelRuntime` takes them: `auditKey` is resolved, the rest pass through. */
export async function sharedRuntimeOptions(
  agent: Agent,
  options: ChannelConnectOptions,
): Promise<Pick<ChannelRuntimeOptions, SharedRuntimeOption>> {
  const auditKey = options.auditKey === undefined ? undefined : await resolveChannelSecretRef(agent, options.auditKey);
  return {
    limits: options.limits,
    sendFiles: options.sendFiles,
    threadSessions: options.threadSessions,
    sharedOwnership: options.sharedOwnership,
    speakerLabel: options.speakerLabel,
    approvers: options.approvers,
    decisionUrl: options.decisionUrl,
    onAdmission: options.onAdmission,
    auditKey: auditKey === undefined ? undefined : async () => auditKey,
    auditRawIds: options.auditRawIds,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
  };
}

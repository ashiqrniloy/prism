// Plan 270 Task 3: shared thread sessions. One opt-in rule decides whether an event belongs to its actor or to
// its thread; the route, binding, session id, lease and `notify` all read it from here.
import type { OwnershipScope } from "@arnilo/prism";
import { type AgentIdentity, assertIdentityMatchesOwnership, ownershipFromIdentity } from "./identity.js";
import { ChannelSharedOwnershipRequiredError } from "./secret-ref.js";
import { scopeOf, scopeTag } from "./state.js";
import type { ChannelDenialReason, ChannelInboundEvent } from "./types.js";

/** `"per_actor"`: every sender has their own session. `"shared"`: all senders of one thread share one. */
export type ChannelThreadSessions = "per_actor" | "shared";

/** What the host sees when it chooses the ownership scope of a shared thread. */
export interface ChannelSharedOwnershipInput {
  readonly connectionId: string;
  readonly externalConversationId: string;
  readonly threadId: string;
  /** The authorized sender of this event (or the caller of `notify`). */
  readonly identity: AgentIdentity;
}

/**
 * The `externalActorId` of a shared thread's binding: what `resolveBinding` receives, and what `authorize`
 * receives for a `notify` to the thread. An inbound event that claims it is refused as malformed.
 */
export const SHARED_THREAD_ACTOR = "*shared*";

const MAX_SPEAKER_LABEL_CHARS = 128;

type RouteEvent = Pick<ChannelInboundEvent, "connectionId" | "externalConversationId" | "threadId">;

export interface ThreadSessionOptions {
  readonly threadSessions?: ChannelThreadSessions;
  readonly sharedOwnership?: (input: ChannelSharedOwnershipInput) => OwnershipScope | Promise<OwnershipScope>;
  readonly speakerLabel?: (identity: AgentIdentity) => string;
}

export type ThreadSessions = ReturnType<typeof createThreadSessions>;

/** One line of host text that cannot close its own brackets. */
function cleanLabel(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/[\p{Cc}\p{Zl}\p{Zp}[\]]+/gu, " ").trim() : "";
  return Array.from(text).slice(0, MAX_SPEAKER_LABEL_CHARS).join("");
}

export function createThreadSessions(options: ThreadSessionOptions) {
  const mode = options.threadSessions ?? "per_actor";
  if (mode !== "per_actor" && mode !== "shared") throw new TypeError('Channel threadSessions must be "per_actor" or "shared"');
  const { sharedOwnership } = options;
  if (mode === "shared" && typeof sharedOwnership !== "function") throw new ChannelSharedOwnershipRequiredError();

  function isShared(event: RouteEvent): boolean {
    return mode === "shared" && event.threadId !== undefined;
  }

  function routeActorOf(event: RouteEvent & Pick<ChannelInboundEvent, "externalActorId">): string {
    return isShared(event) ? SHARED_THREAD_ACTOR : event.externalActorId;
  }

  function labelOf(identity: AgentIdentity): string {
    return cleanLabel(options.speakerLabel?.(identity)) || cleanLabel(identity.principal.id) || "unknown";
  }

  return {
    isShared,
    routeActorOf,

    /**
     * The in-memory route of one event. A shared route also carries its scope: a host whose `sharedOwnership`
     * answers differently for two senders gets two sessions, never one tenant's turn in another's session.
     */
    routeKeyOf(event: RouteEvent & Pick<ChannelInboundEvent, "externalActorId">, ownership: OwnershipScope): string {
      const parts = [event.connectionId, event.externalConversationId, event.threadId ?? "", routeActorOf(event)];
      if (isShared(event)) parts.push(scopeTag(ownership));
      return parts.join("\u0000");
    },

    /**
     * The scope a turn runs and is journaled under: the sender's own, or the host's for a shared thread. A shared
     * scope must cover the sender (same tenant; same account and user when it names them), else the event is refused.
     */
    async ownershipFor(event: RouteEvent, identity: AgentIdentity): Promise<OwnershipScope | ChannelDenialReason> {
      if (!isShared(event) || sharedOwnership === undefined) return ownershipFromIdentity(identity);
      let scope: OwnershipScope;
      try {
        scope = await sharedOwnership({
          connectionId: event.connectionId,
          externalConversationId: event.externalConversationId,
          threadId: event.threadId as string,
          identity,
        });
      } catch {
        return "authorization_failed";
      }
      try {
        assertIdentityMatchesOwnership(identity, scope ?? {});
      } catch {
        return "rejected";
      }
      return scopeOf(scope);
    },

    /** The host's one-line name for a person. */
    labelOf,

    /** The user text the model reads; in a shared thread it starts with the host's label for the speaker. */
    speakerText(event: RouteEvent & Pick<ChannelInboundEvent, "text">, identity: AgentIdentity): string {
      if (!isShared(event)) return event.text;
      return `[${labelOf(identity)}] ${event.text}`.trimEnd();
    },
  };
}

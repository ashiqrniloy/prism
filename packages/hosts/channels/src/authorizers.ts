// Plan 270 Task 4: a default-deny allow-list over the public `authorize` seam. The runtime knows nothing of it.
import { SHARED_THREAD_ACTOR } from "./shared-thread.js";
import type { ChannelAuthorization, ChannelAuthorizeInput } from "./types.js";

/** What `identityFor` returns: the host's grant for one sender, with the roles the `roles` list is checked against. */
export interface AllowListGrant extends ChannelAuthorization {
  readonly roles?: readonly string[];
}

/**
 * The lists of {@link allowListAuthorizer}. At least one is required; a sender must match every list that is set,
 * and an empty list matches nobody.
 */
export interface AllowListAuthorizerOptions {
  /** `externalActorId` values (on Slack `<userTeamId>:<user>`). */
  readonly users?: readonly string[];
  /**
   * The sender's own Slack workspace: `claims.userTeamId`, else `claims.teamId`. A sender of a platform without team
   * claims never matches.
   */
  readonly teams?: readonly string[];
  /** `externalConversationId` values (Slack `<team>:<channel>`). A direct message is its own conversation. */
  readonly channels?: readonly string[];
  /** The sender needs at least one of these among the roles `identityFor` returned. */
  readonly roles?: readonly string[];
  /** The host's identity and grant for a sender that passed the other lists; `undefined` or `false` denies. */
  readonly identityFor: (input: ChannelAuthorizeInput) => AllowListGrant | false | undefined | Promise<AllowListGrant | false | undefined>;
}

/** The sender's team. `notify` carries no claims, so there it is the team in a Slack `<userTeamId>:<user>` actor id. */
function teamOf(input: ChannelAuthorizeInput): unknown {
  const team = input.claims?.userTeamId ?? input.claims?.teamId;
  if (team !== undefined || input.action !== "notify") return team;
  const separator = input.externalActorId.indexOf(":");
  return separator > 0 ? input.externalActorId.slice(0, separator) : undefined;
}

/**
 * Builds an `authorize` function from allow-lists. It never makes up an identity: `identityFor` does that, and is
 * called only for a sender that passed `users`, `teams` and `channels`. The lists are copied when this is called.
 */
export function allowListAuthorizer(
  options: AllowListAuthorizerOptions,
): (input: ChannelAuthorizeInput) => Promise<ChannelAuthorization | false> {
  const { identityFor } = options;
  if (typeof identityFor !== "function") throw new TypeError("allowListAuthorizer requires an identityFor function");
  const setOf = (name: "users" | "teams" | "channels" | "roles"): ReadonlySet<unknown> | undefined => {
    const list = options[name];
    if (list === undefined) return undefined;
    if (!Array.isArray(list)) throw new TypeError(`allowListAuthorizer ${name} must be an array`);
    return new Set(list);
  };
  const users = setOf("users");
  const teams = setOf("teams");
  const channels = setOf("channels");
  const roles = setOf("roles");
  if (users === undefined && teams === undefined && channels === undefined && roles === undefined) {
    throw new TypeError("allowListAuthorizer requires at least one of users, teams, channels or roles");
  }

  return async (input) => {
    if (channels !== undefined && !channels.has(input.externalConversationId)) return false;
    // A notice to a shared thread names no sender: only the channel and role lists apply to it.
    if (input.action !== "notify" || input.externalActorId !== SHARED_THREAD_ACTOR) {
      if (users !== undefined && !users.has(input.externalActorId)) return false;
      if (teams !== undefined && !teams.has(teamOf(input))) return false;
    }
    const grant = await identityFor(input);
    if (!grant) return false;
    const { roles: held, ...authorization } = grant;
    if (roles !== undefined && held?.some((role) => roles.has(role)) !== true) return false;
    return authorization;
  };
}

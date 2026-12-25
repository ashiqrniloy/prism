// What a host gives `connectSlack` (split from `slack.ts` by plan 270 Task 6).
import type { CredentialResolver } from "@arnilo/prism";
import type { ChannelConnectOptions } from "./connect-options.js";
import type { SlackInstallationStore } from "./slack-installations.js";
import type { ChannelAuthorization, ChannelAuthorizeInput } from "./types.js";

/** The subset of the WHATWG `WebSocket` the Socket Mode client uses. */
export interface SlackSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { readonly data?: unknown }) => void): void;
}

export interface SlackConnectOptions extends ChannelConnectOptions {
  /**
   * Bot token reference (`env:` or `keyring:`) for an app in one workspace. A literal fails with
   * `ChannelTokenLiteralError`. Give either this or `installations`.
   */
  readonly token?: string;
  /**
   * Workspaces that installed the app (`createSlackInstaller`), each with its own bot token. An event from a team
   * without an installation is denied `unknown_installation`; `app_uninstalled` and `tokens_revoked` delete it.
   */
  readonly installations?: SlackInstallationStore;
  /** Reads (and on uninstall deletes) the installations' bot tokens; default the agent's assigned `slots.credentials`. */
  readonly credentials?: CredentialResolver;
  /** How long an installation and its token are kept in memory (default 300,000 ms; 0 reads them on every call). */
  readonly installationCacheMs?: number;
  /** Signing secret reference for the Events API over HTTP (`handleRequest(request)`). */
  readonly signingSecret?: string;
  /** App-level token reference for Socket Mode (`start()`). */
  readonly appToken?: string;
  /**
   * Maps a sender to a verified grant. `externalActorId` is `<userTeamId>:<user>`; `claims.teamId` is the
   * installing workspace, `claims.userTeamId` the sender's own team, `claims.enterpriseId` the Enterprise Grid
   * org when there is one, and `claims.isExternalShared` is true in a Slack Connect channel or for a guest from
   * another organization. Authorize on `userTeamId`, not `teamId`. Without it, every event is denied: Slack
   * never falls back to the runtime's open default.
   */
  readonly authorize: (
    input: ChannelAuthorizeInput,
  ) => ChannelAuthorization | false | undefined | Promise<ChannelAuthorization | false | undefined>;
  /**
   * `"thread"` admits a reply in a channel thread that already has a conversation without a mention (default off).
   * The app also needs the `message.channels` / `message.groups` events with their history scopes; connecting
   * reads the bot's user id with `auth.test` (with `installations`, each record has it).
   */
  readonly followUps?: "thread";
  readonly sendDrafts?: boolean;
  readonly draftIntervalMs?: number;
  readonly maxRequestBytes?: number;
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly webSocket?: (url: string) => SlackSocket;
}

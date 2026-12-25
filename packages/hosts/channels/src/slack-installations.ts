// Plan 270 Task 6: one Slack app in many workspaces. The host stores one record per workspace (refs, never
// tokens); `connectSlack` reads the bot token of the team a call is for through this module.
import type { Agent, CredentialResolver, Principal } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import { platformLimit } from "./adapter-kit.js";
import { CHANNELS_PACKAGE, resolveChannelSecretRef } from "./secret-ref.js";
import { asId, destination, parsePayload } from "./slack-wire.js";
import type { ChannelInboundEvent } from "./types.js";

const DEFAULT_INSTALLATION_CACHE_MS = 300_000;

/**
 * The principal the installer writes and `connectSlack` reads bot tokens as. A keyring namespaced by principal
 * therefore keeps them apart from every user's secrets, and both sides find the same entry.
 */
export const SLACK_INSTALL_PRINCIPAL: Principal = { kind: "service", id: "prism-slack-installer" };

/** One workspace's installation. It names the bot token by reference and never holds it. */
export interface SlackInstallation {
  readonly teamId: string;
  /** The Enterprise Grid org the workspace belongs to, when there is one. */
  readonly enterpriseId?: string;
  readonly botUserId: string;
  /** Reference (`keyring:` or `env:`) to the workspace's bot token. */
  readonly botTokenRef: string;
  /** Slack user id of the person who installed the app. */
  readonly installedBy: string;
  readonly scopes: readonly string[];
  /** ISO time of the installation. An uninstall event that is older than this is ignored. */
  readonly installedAt: string;
}

/** Host-implemented installation records, one per workspace. `save` replaces the team's record. */
export interface SlackInstallationStore {
  save(installation: SlackInstallation): Promise<void>;
  find(teamId: string): Promise<SlackInstallation | undefined>;
  delete(teamId: string): Promise<void>;
}

/** Installation records in memory, for tests and local runs: a restart forgets every workspace. */
export function createMemorySlackInstallationStore(): SlackInstallationStore {
  const records = new Map<string, SlackInstallation>();
  return {
    async save(installation) {
      records.set(installation.teamId, installation);
    },
    find: async (teamId) => records.get(teamId),
    async delete(teamId) {
      records.delete(teamId);
    },
  };
}

/** The team whose installation ended, and when; `undefined` for any other payload. */
function endedInstallation(body: unknown): { readonly teamId: string; readonly at: number } | undefined {
  const envelope = asRecord(body);
  const event = asRecord(envelope?.event);
  if (envelope?.type !== "event_callback" || event === undefined) return undefined;
  // `tokens_revoked` also reports user tokens; only the bot's token ends the installation.
  const bots = event.type === "tokens_revoked" ? asRecord(event.tokens)?.bot : undefined;
  if (event.type !== "app_uninstalled" && !(Array.isArray(bots) && bots.length > 0)) return undefined;
  const teamId = asId(envelope.team_id);
  if (teamId === undefined) return undefined;
  return { teamId, at: typeof envelope.event_time === "number" ? envelope.event_time : Number.POSITIVE_INFINITY };
}

interface CachedTeam {
  readonly installation: Promise<SlackInstallation | undefined>;
  readonly expiresAt: number;
  token?: Promise<string>;
}

/** Per-team lookups for one connection: one store read and one credential read per team and cache window. */
export function createSlackInstallations(options: {
  readonly agent: Agent;
  readonly store: SlackInstallationStore;
  readonly credentials?: CredentialResolver;
  readonly cacheMs?: number;
  /** Called with a token before its first use, so the connection's redactor covers it. */
  readonly onToken: (token: string) => void;
}) {
  const { agent, store, credentials } = options;
  const cacheMs = platformLimit("Slack")(options.cacheMs, DEFAULT_INSTALLATION_CACHE_MS, 0, "installationCacheMs");
  const teams = new Map<string, CachedTeam>();

  function lookup(teamId: string): CachedTeam {
    const cached = teams.get(teamId);
    if (cached !== undefined && Date.now() < cached.expiresAt) return cached;
    const drop = () => {
      if (teams.get(teamId) === entry) teams.delete(teamId);
    };
    const entry: CachedTeam = {
      // A record under another team's name must not lend its token to this one.
      installation: Promise.resolve(store.find(teamId)).then((found) => (found?.teamId === teamId ? found : undefined)),
      expiresAt: Date.now() + cacheMs,
    };
    teams.set(teamId, entry);
    // Only a hit is kept: a new installation, or a store that is back, is seen at once.
    entry.installation.then((found) => found === undefined && drop(), drop);
    return entry;
  }

  async function readToken(entry: CachedTeam): Promise<string> {
    const installation = await entry.installation;
    if (installation === undefined) throw new Error("Slack workspace has no installation");
    const token = await resolveChannelSecretRef(agent, installation.botTokenRef, {
      principal: SLACK_INSTALL_PRINCIPAL,
      ...(credentials === undefined ? {} : { resolver: credentials }),
    });
    options.onToken(token);
    return token;
  }

  /** Deletes the workspace's token and record. A failure rejects, so Slack sends the event again. */
  async function end(ended: { readonly teamId: string; readonly at: number }): Promise<void> {
    const { teamId } = ended;
    const installation = await store.find(teamId);
    // Slack does not order these events: one from before a reinstall must not remove the new installation.
    if (installation !== undefined && ended.at >= Math.floor(Date.parse(installation.installedAt) / 1000)) {
      const resolver = credentials ?? agent.config?.slots?.credentials;
      const ref = installation.botTokenRef;
      if (typeof resolver === "object" && resolver.delete !== undefined && ref.startsWith("keyring:")) {
        await resolver.delete(ref, { package: CHANNELS_PACKAGE, principal: SLACK_INSTALL_PRINCIPAL });
      }
      await store.delete(teamId);
    }
    teams.delete(teamId);
  }

  async function token(teamId: string): Promise<string> {
    const entry = lookup(teamId);
    entry.token ??= readToken(entry);
    try {
      return await entry.token;
    } catch (error) {
      entry.token = undefined; // the next call asks again
      throw error;
    }
  }

  return {
    /** The team's bot token; rejects when the team has no installation or its ref does not resolve. */
    token,

    /**
     * Whether the event's team has an installation. It reads the token too: the redactor must know it before the
     * run's first reply is journaled, and a token that cannot be read rejects, so Slack sends the event again.
     */
    async covers(event: ChannelInboundEvent): Promise<boolean> {
      const teamId = destination(event.externalConversationId)?.teamId;
      if (teamId === undefined || (await lookup(teamId).installation) === undefined) return false;
      await token(teamId);
      return true;
    },

    /** The connection's payload parser: ends an installation, or parses with the team's own bot user id. */
    async parse(connectionId: string, body: unknown, followUps: boolean): Promise<ChannelInboundEvent | undefined> {
      const ended = endedInstallation(body);
      if (ended !== undefined) {
        await end(ended);
        return undefined;
      }
      const teamId = followUps ? asId(asRecord(body)?.team_id) : undefined;
      const installation = teamId === undefined ? undefined : await lookup(teamId).installation;
      return parsePayload(connectionId, body, { followUpBotUserId: installation?.botUserId });
    },
  };
}

// Plan 270 Task 6: Slack's OAuth v2 install. Two host-mounted GET routes: the install link redirects to Slack with
// a signed `state`; Slack's redirect back is checked, its code exchanged, and the workspace's bot token written to
// the credentials slot. The installation record keeps only the reference.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { type Agent, type CredentialResolver, CredentialStoreUnavailableError } from "@arnilo/prism";
import { asRecord, ignore } from "@arnilo/prism/util";
import { apiOrigin, constantTimeEqual } from "./adapter-kit.js";
import type { CheckpointStore } from "./checkpoint-contract.js";
import { assertChannelSecretRef, CHANNELS_PACKAGE, isChannelSecretRef, resolveChannelSecretRef } from "./secret-ref.js";
import { SLACK_INSTALL_PRINCIPAL, type SlackInstallation, type SlackInstallationStore } from "./slack-installations.js";
import { asId, DEFAULT_API_ORIGIN, SlackApiError, slackApi } from "./slack-wire.js";
import { CHANNEL_JOURNAL_NAMESPACES } from "./state.js";

const STATE_TTL_MS = 10 * 60_000;
const EXCHANGE_TIMEOUT_MS = 10_000;
const MAX_EXCHANGE_RESPONSE_BYTES = 128 * 1024;
const MIN_STATE_SECRET_BYTES = 32;
const DEFAULT_INSTALL_PATH = "/slack/install";
const STATE_PATTERN = /^([A-Za-z0-9_-]{32})\.(\d{13})\.([A-Za-z0-9_-]{43})$/;
const CODE_PATTERN = /^[A-Za-z0-9._-]{1,512}$/;
const SCOPE_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/;

/** Why an install did not finish. The browser sees only a fixed page. */
export type SlackInstallFailure =
  /** The secrets could not be read, or `stateSecret` is shorter than 32 bytes. */
  | "secret_unavailable"
  /** `state` is missing, forged, expired or already used. */
  | "invalid_state"
  /** The person declined, or Slack sent no usable `code`. */
  | "not_authorized"
  /** Slack refused the code, could not be reached, or answered something unexpected. */
  | "exchange_failed"
  /** An Enterprise Grid org-wide install, which names no workspace. */
  | "org_install_unsupported"
  /** The app has token rotation on: its tokens expire and this library does not refresh them. */
  | "token_rotation_unsupported"
  /** The state store, the credentials slot or the installation store failed. */
  | "storage_failed";

export interface SlackInstallerOptions {
  /** The app's client id, or a reference to it (`env:` or `keyring:`). */
  readonly clientId: string;
  /** Reference to the app's client secret. A literal throws `ChannelTokenLiteralError`. */
  readonly clientSecret: string;
  /** The app's exact HTTPS redirect URL. The handler answers Slack's redirect on its path. */
  readonly redirectUrl: string;
  /** Bot scopes to ask for, for example `["app_mentions:read", "chat:write"]`. */
  readonly scopes: readonly string[];
  /** Reference to the key that signs `state`, at least 32 bytes. A literal throws `ChannelTokenLiteralError`. */
  readonly stateSecret: string;
  readonly installations: SlackInstallationStore;
  /** The agent whose assigned `slots.credentials` holds the bot tokens. Give this or `credentials`. */
  readonly agent?: Agent;
  /** The resolver that reads the secrets above and stores the bot tokens. It needs `store`. */
  readonly credentials?: CredentialResolver;
  /**
   * Remembers used `state` values, so each works once. Pass a durable store when more than one process serves the
   * routes; without one they are remembered in this process only.
   */
  readonly checkpoints?: CheckpointStore;
  /** Path of the install link (default `/slack/install`). */
  readonly installPath?: string;
  /** Told why an install failed, for the host's log: a fixed code, and Slack's own error code when it sent one. */
  readonly onFailure?: (failure: SlackInstallFailure, slackError?: string) => void;
  /** Trusted exact HTTPS origin of Slack; defaults to `https://slack.com`. */
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export interface SlackInstaller {
  /** Answers the install link and Slack's redirect; any other path is 404. */
  handleRequest(request: Request): Promise<Response>;
}

const PAGES: Readonly<Record<SlackInstallFailure, readonly [status: number, text: string]>> = {
  secret_unavailable: [503, "The Slack app cannot be installed right now."],
  invalid_state: [400, "This install link is not valid any more. Start the installation again."],
  not_authorized: [400, "The Slack app was not installed."],
  exchange_failed: [502, "Slack did not complete the installation. Start the installation again."],
  org_install_unsupported: [400, "This app cannot be installed for a whole organization. Install it in one workspace."],
  token_rotation_unsupported: [400, "This app cannot be installed while its token rotation is on."],
  storage_failed: [503, "The installation could not be saved. Start the installation again."],
};

class InstallError extends Error {
  constructor(
    readonly failure: SlackInstallFailure,
    readonly slackError?: string,
  ) {
    super(`Slack install failed: ${failure}`);
    this.name = "InstallError";
  }
}

/** Runs one step; any error it throws becomes `failure` (plus Slack's bounded error code): no message leaves the installer. */
async function step<T>(failure: SlackInstallFailure, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new InstallError(failure, error instanceof SlackApiError ? error.error : undefined);
  }
}

function page(status: number, text: string, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

/** Marks a nonce used; `false` when it was used before. */
function usedStates(checkpoints: CheckpointStore | undefined): (nonce: string, expiresAt: number) => Promise<boolean> {
  if (checkpoints === undefined) {
    const used = new Map<string, number>();
    return async (nonce, expiresAt) => {
      const now = Date.now();
      for (const [key, until] of used) if (until <= now) used.delete(key);
      if (used.has(nonce)) return false;
      used.set(nonce, expiresAt);
      return true;
    };
  }
  return async (nonce, expiresAt) => {
    try {
      // Written only for a state that was really used; the journal's retention sweep removes it.
      await checkpoints.saveCheckpoint({
        namespace: CHANNEL_JOURNAL_NAMESPACES.control,
        key: `s1:${createHash("sha256").update(nonce).digest("hex")}`,
        category: "channel-control",
        expectedVersion: 0,
        version: 1,
        value: { kind: "slack-install-state", expiresAt: new Date(expiresAt).toISOString() },
      });
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "CheckpointConflictError") return false;
      throw error;
    }
  };
}

/** What `oauth.v2.access` granted, checked field by field. */
function grantOf(answer: Record<string, unknown>) {
  if (answer.is_enterprise_install === true) throw new InstallError("org_install_unsupported");
  if (answer.refresh_token !== undefined || answer.expires_in !== undefined) throw new InstallError("token_rotation_unsupported");
  const teamId = asId(asRecord(answer.team)?.id);
  const appId = asId(answer.app_id);
  const botUserId = asId(answer.bot_user_id);
  const installedBy = asId(asRecord(answer.authed_user)?.id);
  const token = answer.access_token;
  const scopes = typeof answer.scope === "string" ? answer.scope.split(",").filter((scope) => SCOPE_PATTERN.test(scope)) : [];
  if (teamId === undefined || appId === undefined || botUserId === undefined || installedBy === undefined) {
    throw new InstallError("exchange_failed");
  }
  if (answer.token_type !== "bot" || typeof token !== "string" || token.length === 0) throw new InstallError("exchange_failed");
  const enterpriseId = asId(asRecord(answer.enterprise)?.id);
  const installation: SlackInstallation = {
    teamId,
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    botUserId,
    // The app id keeps two Slack apps that share one keyring apart.
    botTokenRef: `keyring:slack-bot-${appId}-${teamId}`,
    installedBy,
    scopes,
    installedAt: new Date().toISOString(),
  };
  return { installation, token };
}

/**
 * Lets workspaces install one Slack app. Mount `handleRequest` on the install path and the redirect URL's path, and
 * give the same `installations` to `connectSlack`. Anyone who can open the install link can add a workspace; who may
 * then talk to the agent is still decided by `authorize`.
 */
export function createSlackInstaller(options: SlackInstallerOptions): SlackInstaller {
  assertChannelSecretRef(options.clientSecret);
  assertChannelSecretRef(options.stateSecret);
  const redirect = URL.canParse(options.redirectUrl) ? new URL(options.redirectUrl) : undefined;
  if (redirect?.protocol !== "https:" || redirect.username !== "" || redirect.password !== "" || redirect.hash !== "") {
    throw new TypeError("Slack redirectUrl must be an https URL without credentials or a fragment");
  }
  const installPath = options.installPath ?? DEFAULT_INSTALL_PATH;
  if (!installPath.startsWith("/") || installPath === redirect.pathname) {
    throw new TypeError("Slack installPath must start with / and differ from the redirectUrl path");
  }
  if (options.scopes.length === 0 || !options.scopes.every((scope) => SCOPE_PATTERN.test(scope))) {
    throw new TypeError("Slack scopes must name at least one bot scope");
  }
  const assigned = options.credentials ?? options.agent?.config?.slots?.credentials;
  if (typeof assigned !== "object" || typeof assigned.store !== "function") {
    throw new CredentialStoreUnavailableError("keyring:slack-bot");
  }
  const resolver: CredentialResolver = assigned;
  const origin = apiOrigin(options.apiOrigin, DEFAULT_API_ORIGIN, "Slack");
  const api = slackApi({ apiOrigin: origin, fetch: options.fetch, maxResponseBytes: MAX_EXCHANGE_RESPONSE_BYTES });
  const markUsed = usedStates(options.checkpoints);
  const secret = (ref: string) => step("secret_unavailable", () => resolveChannelSecretRef(options.agent, ref, { resolver }));
  const clientId = async () => (isChannelSecretRef(options.clientId) ? await secret(options.clientId) : options.clientId);

  async function signature(payload: string): Promise<string> {
    const key = await secret(options.stateSecret);
    if (Buffer.byteLength(key, "utf8") < MIN_STATE_SECRET_BYTES) throw new InstallError("secret_unavailable");
    return createHmac("sha256", key).update(`prism-slack-install:v1:${payload}`).digest("base64url");
  }

  async function install(): Promise<Response> {
    const payload = `${randomBytes(24).toString("base64url")}.${Date.now() + STATE_TTL_MS}`;
    const url = new URL("/oauth/v2/authorize", origin);
    url.searchParams.set("client_id", await clientId());
    url.searchParams.set("scope", options.scopes.join(","));
    url.searchParams.set("redirect_uri", options.redirectUrl);
    url.searchParams.set("state", `${payload}.${await signature(payload)}`);
    return page(302, "Continue in Slack.", { location: url.href });
  }

  async function checkState(state: string | null): Promise<void> {
    const [, nonce, expires, mac] = STATE_PATTERN.exec(state ?? "") ?? [];
    if (nonce === undefined || expires === undefined || mac === undefined) throw new InstallError("invalid_state");
    if (!constantTimeEqual(await signature(`${nonce}.${expires}`), mac)) throw new InstallError("invalid_state");
    if (Number(expires) <= Date.now()) throw new InstallError("invalid_state");
    if (!(await step("storage_failed", () => markUsed(nonce, Number(expires))))) throw new InstallError("invalid_state");
  }

  async function exchange(code: string): Promise<Record<string, unknown>> {
    const body = {
      client_id: await clientId(),
      client_secret: await secret(options.clientSecret),
      code,
      redirect_uri: options.redirectUrl,
    };
    return await step("exchange_failed", () => api.form("oauth.v2.access", body, AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)));
  }

  async function save({ installation, token }: ReturnType<typeof grantOf>): Promise<void> {
    const { teamId, botTokenRef } = installation;
    const context = { package: CHANNELS_PACKAGE, principal: SLACK_INSTALL_PRINCIPAL };
    const previous = await options.installations.find(teamId);
    await resolver.store?.(botTokenRef, { type: "bearer", value: token }, context);
    try {
      await options.installations.save(installation);
    } catch (error) {
      // A first install that was not recorded must not leave a token nobody can find; a reinstall still uses it.
      if (previous === undefined) {
        await Promise.resolve(resolver.delete?.(botTokenRef, context)).catch(ignore("the failed save is the error to report"));
      }
      throw error;
    }
  }

  async function finish(query: URLSearchParams): Promise<Response> {
    // The state goes first and is used up even when the exchange then fails: a code is good for one try anyway.
    await checkState(query.get("state"));
    const code = query.get("code");
    if (code === null || !CODE_PATTERN.test(code)) throw new InstallError("not_authorized");
    const grant = grantOf(await exchange(code));
    await step("storage_failed", () => save(grant));
    return page(200, "The Slack app is installed. You can close this page.");
  }

  return {
    async handleRequest(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname !== installPath && pathname !== redirect.pathname) return page(404, "Not found");
      if (request.method !== "GET") return page(405, "Method not allowed", { allow: "GET" });
      try {
        return pathname === installPath ? await install() : await finish(searchParams);
      } catch (error) {
        const { failure, slackError } = error instanceof InstallError ? error : new InstallError("storage_failed");
        try {
          options.onFailure?.(failure, slackError);
        } catch (thrown) {
          ignore("a throwing host log must not change the answer")(thrown);
        }
        return page(...PAGES[failure]);
      }
    },
  };
}

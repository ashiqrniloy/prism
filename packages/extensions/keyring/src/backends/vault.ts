import { readFile } from "node:fs/promises";
import { isLoopbackHostname, raceAbort } from "@arnilo/prism/net";
import { isRecord } from "@arnilo/prism/util";
import { DEFAULT_REMOTE_TIMEOUT_MS, MAX_VAULT_RESPONSE_BYTES, REMOTE_FAILURE_CACHE_MS, VAULT_FRESH_TOKEN_MS } from "../limits.js";
import { requestJson } from "./http.js";
import { pickField, RemoteSecretError, type SecretBackend, type SecretLocation } from "./types.js";

const KUBERNETES_JWT_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";

/** `backends.vault`. Every credential is a ref: `env:NAME`, or `keyring:<name>` in this keyring's local store. */
export interface VaultBackendConfig {
  /** Origin of the Vault server, `https://host:port`. */
  readonly address: string;
  /** Vault Enterprise or HCP namespace, sent as `X-Vault-Namespace`. */
  readonly namespace?: string;
  /** Exactly one login method. */
  readonly auth: {
    /** Ref to a Vault token. */
    readonly token?: string;
    /** AppRole login; `mount` defaults to `approle`. */
    readonly appRole?: { readonly roleId: string; readonly secretId: string; readonly mount?: string };
    /** Kubernetes login with the pod's service-account token; `mount` defaults to `kubernetes`. */
    readonly kubernetes?: { readonly role: string; readonly jwtPath?: string; readonly mount?: string };
  };
  /** Private address ranges the server may resolve to, such as `10.0.0.0/8`. */
  readonly allowedCidrs?: readonly string[];
  /** Allow a server on this machine, over `http:` too. Defaults to false. */
  readonly allowLoopback?: boolean;
  /** Timeout of each login and each read. Defaults to 10,000. */
  readonly timeoutMs?: number;
}

export interface VaultBackendOptions {
  /** Resolves a login ref; `undefined` when it holds nothing. */
  readonly resolveRef: (ref: string) => Promise<string | undefined>;
  /** Milliseconds from a monotonic clock. */
  readonly now?: () => number;
}

interface LoginToken {
  readonly value: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/** Encodes each segment, so a `%2e%2e` in config stays a literal name and cannot climb out of the path. */
function encodePath(path: string): string | undefined {
  if (/[?#\\]/.test(path)) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return segments.map(encodeURIComponent).join("/");
}

/** Why this config cannot work, in fixed text, or `undefined`. */
export function checkVaultConfig(config: VaultBackendConfig): string | undefined {
  const { auth } = config;
  if ([auth.token, auth.appRole, auth.kubernetes].filter((method) => method !== undefined).length !== 1) {
    return "auth needs exactly one of token, appRole or kubernetes";
  }
  const mount = auth.appRole?.mount ?? auth.kubernetes?.mount;
  if (mount !== undefined && encodePath(mount) === undefined) return "the auth mount is not a plain path";
  const url = URL.canParse(config.address) ? new URL(config.address) : undefined;
  if (!url || url.origin === "null" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    return "address must be an origin such as https://vault.example.com:8200";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && config.allowLoopback === true && isLoopbackHostname(url.hostname))) {
    return "address must use https";
  }
  return undefined;
}

/**
 * HashiCorp Vault over its HTTP API: KV version 1 and 2 reads, read only. A login token is kept until its
 * lease ends. A 403 leads to one new login and one retry, but not when the token is new: then the policy
 * denies the path, and another login would not help.
 */
export function createVaultBackend(config: VaultBackendConfig, options: VaultBackendOptions): SecretBackend {
  const now = options.now ?? (() => performance.now());
  const origin = new URL(config.address).origin;
  const namespace: Record<string, string> = config.namespace === undefined ? {} : { "X-Vault-Namespace": config.namespace };
  let current: LoginToken | undefined;
  let login: Promise<LoginToken> | undefined;
  let loginFailure: { readonly error: unknown; readonly until: number } | undefined;

  const request = (path: string, init: Parameters<typeof requestJson>[1], signal: AbortSignal) =>
    requestJson(
      new URL(`${origin}/v1/${path}`),
      { ...init, headers: { ...namespace, ...init.headers } },
      {
        signal,
        timeoutMs: config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
        maxResponseBytes: MAX_VAULT_RESPONSE_BYTES,
        allowLoopback: config.allowLoopback === true,
        ...(config.allowedCidrs !== undefined ? { allowedCidrs: config.allowedCidrs } : {}),
      },
    );

  async function requireRef(ref: string): Promise<string> {
    let value: string | undefined;
    try {
      value = await options.resolveRef(ref);
    } catch {
      throw new RemoteSecretError("a login ref could not be read");
    }
    if (!value) throw new RemoteSecretError("a login ref holds no value");
    return value;
  }

  async function loginRequest(): Promise<{ readonly mount: string; readonly body: Record<string, string> }> {
    const { appRole, kubernetes } = config.auth;
    if (appRole) {
      const [role_id, secret_id] = [await requireRef(appRole.roleId), await requireRef(appRole.secretId)];
      return { mount: appRole.mount ?? "approle", body: { role_id, secret_id } };
    }
    if (!kubernetes) throw new RemoteSecretError("no login method is configured");
    let jwt: string;
    try {
      jwt = (await readFile(kubernetes.jwtPath ?? KUBERNETES_JWT_PATH, "utf8")).trim();
    } catch {
      throw new RemoteSecretError("the Kubernetes service-account token file could not be read");
    }
    return { mount: kubernetes.mount ?? "kubernetes", body: { jwt, role: kubernetes.role } };
  }

  async function performLogin(signal: AbortSignal): Promise<LoginToken> {
    const { mount, body } = await loginRequest();
    const answer = await request(
      `auth/${encodePath(mount)}/login`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      signal,
    );
    if (answer.status !== 200) throw new RemoteSecretError(`login failed with HTTP ${answer.status}`);
    const auth = isRecord(answer.body) ? answer.body.auth : undefined;
    if (!isRecord(auth) || typeof auth.client_token !== "string" || auth.client_token === "") {
      throw new RemoteSecretError("the login answer holds no token");
    }
    const lease = typeof auth.lease_duration === "number" ? auth.lease_duration : 0;
    const issuedAt = now();
    // A lease of 0 means that the token does not expire.
    return { value: auth.client_token, issuedAt, expiresAt: lease > 0 ? issuedAt + lease * 1000 : Number.POSITIVE_INFINITY };
  }

  /** The current login, or a new one that concurrent reads share. */
  async function loginToken(signal: AbortSignal): Promise<LoginToken> {
    if (current && now() < current.expiresAt) return current;
    current = undefined;
    if (loginFailure && now() < loginFailure.until) throw loginFailure.error;
    login ??= performLogin(signal)
      .then(
        (token) => {
          current = token;
          loginFailure = undefined;
          return token;
        },
        (error) => {
          loginFailure = { error, until: now() + REMOTE_FAILURE_CACHE_MS };
          throw error;
        },
      )
      .finally(() => {
        login = undefined;
      });
    return raceAbort(login, signal);
  }

  const get = (path: string, token: string, signal: AbortSignal) => request(path, { headers: { "X-Vault-Token": token } }, signal);

  /** The answer for `path`, with one new login when an older token is refused. */
  async function getSecret(path: string, signal: AbortSignal): ReturnType<typeof requestJson> {
    // A static token is read from its ref each time, so a rotated token is used without a restart.
    if (config.auth.token !== undefined) return get(path, await requireRef(config.auth.token), signal);
    const token = await loginToken(signal);
    const answer = await get(path, token.value, signal);
    if (answer.status !== 403 || now() - token.issuedAt < VAULT_FRESH_TOKEN_MS) return answer;
    // Another read may have replaced the token already; only the refused one is dropped.
    if (current === token) current = undefined;
    return get(path, (await loginToken(signal)).value, signal);
  }

  return {
    check(location: SecretLocation) {
      if (encodePath(location.path) === undefined) return "path must be a plain Vault path without empty, . or .. parts, ? or #";
      if (location.version !== undefined && !/^\d+$/.test(location.version)) return "version must be a KV v2 version number";
      return undefined;
    },
    async read(location, signal) {
      const query = location.version === undefined ? "" : `?version=${encodeURIComponent(location.version)}`;
      const answer = await getSecret(`${encodePath(location.path)}${query}`, signal);
      if (answer.status !== 200) throw new RemoteSecretError(`HTTP ${answer.status}`);
      const data = isRecord(answer.body) ? answer.body.data : undefined;
      if (!isRecord(data)) throw new RemoteSecretError("the answer holds no secret");
      // KV v2 wraps the values in `data.data` beside `data.metadata`; KV v1 answers them directly.
      if (!isRecord(data.metadata)) return pickField(data, location.field);
      if (!isRecord(data.data)) throw new RemoteSecretError("the answer holds no secret");
      return pickField(data.data, location.field);
    },
    dispose() {
      current = undefined;
    },
  };
}

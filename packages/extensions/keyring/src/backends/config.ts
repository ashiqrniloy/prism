import type { JsonSchema } from "@arnilo/prism";
import { DEFAULT_REMOTE_CACHE_MS } from "../limits.js";
import { type AwsBackendConfig, type AwsSecretsManagerLoader, createAwsBackend } from "./aws.js";
import { createRemoteSecrets, type RemoteSecretEntry, type RemoteSecrets } from "./cache.js";
import { createGcpBackend, type GcpBackendConfig, type GoogleAuthLoader } from "./gcp.js";
import type { SecretBackend, SecretLocation } from "./types.js";
import { checkVaultConfig, createVaultBackend, type VaultBackendConfig } from "./vault.js";

/** One `remote` entry: the backend that holds `keyring:<name>`, and where. */
export interface RemoteSecretConfig extends SecretLocation {
  readonly backend: "vault" | "aws" | "gcp";
}

/** The remote secret managers a `remote` entry can name. */
export interface RemoteBackendsConfig {
  readonly vault?: VaultBackendConfig;
  readonly aws?: AwsBackendConfig;
  readonly gcp?: GcpBackendConfig;
}

/** Factory-only loaders for the optional SDK peers; each defaults to a dynamic import on the first read. */
export interface RemoteSdkLoaders {
  readonly loadAwsSecretsManager?: AwsSecretsManagerLoader;
  readonly loadGoogleAuth?: GoogleAuthLoader;
}

const LOGIN_REF: JsonSchema = {
  type: "string",
  "x-prism-secret": true,
  description: "An `env:` ref, or a `keyring:` ref to a name in this keyring's own store. A literal is rejected.",
};
const TIMEOUT: JsonSchema = {
  type: "integer",
  minimum: 1,
  // The longest delay a JavaScript timer takes.
  maximum: 2_147_483_647,
  description: "Timeout of each network step in milliseconds. Defaults to 10,000.",
};
const text = (description: string): JsonSchema => ({ type: "string", minLength: 1, description });

export const remoteConfigProperties: Readonly<Record<string, JsonSchema>> = {
  remote: {
    "x-prism-authority": true,
    type: "object",
    default: {},
    additionalProperties: {
      type: "object",
      properties: {
        backend: { type: "string", enum: ["vault", "aws", "gcp"], description: "Which entry of `backends` holds the secret." },
        path: text("Vault API path below `/v1/` (KV v2: `<mount>/data/<path>`), AWS secret name or ARN, or Google Cloud secret id."),
        field: text("The key to take when the secret holds several values."),
        version: text("Vault KV v2 version, AWS staging label (default `AWSCURRENT`), or Google Cloud version (default `latest`)."),
      },
      required: ["backend", "path"],
      additionalProperties: false,
    },
    description: "Maps a keyring name to a secret in a remote backend. The name becomes read-only and shared by every principal.",
  },
  backends: {
    "x-prism-authority": true,
    type: "object",
    default: {},
    properties: {
      vault: {
        type: "object",
        properties: {
          address: text("Origin of the Vault server, `https://host:port`."),
          namespace: text("Vault namespace, sent as `X-Vault-Namespace`."),
          auth: {
            type: "object",
            properties: {
              token: LOGIN_REF,
              appRole: {
                type: "object",
                properties: { roleId: LOGIN_REF, secretId: LOGIN_REF, mount: text("Mount of the auth method. Defaults to `approle`.") },
                required: ["roleId", "secretId"],
                additionalProperties: false,
              },
              kubernetes: {
                type: "object",
                properties: {
                  role: text("Vault role to log in as."),
                  jwtPath: text("Service-account token file. Defaults to the path Kubernetes mounts it at."),
                  mount: text("Mount of the auth method. Defaults to `kubernetes`."),
                },
                required: ["role"],
                additionalProperties: false,
              },
            },
            additionalProperties: false,
            description: "Exactly one login method; checked in setup.",
          },
          allowedCidrs: {
            type: "array",
            items: { type: "string" },
            description: "Private address ranges the server may resolve to, such as `10.0.0.0/8`.",
          },
          allowLoopback: { type: "boolean", description: "Allow a server on this machine, over `http:` too. Defaults to false." },
          timeoutMs: TIMEOUT,
        },
        required: ["address", "auth"],
        additionalProperties: false,
        description: "HashiCorp Vault, KV version 1 or 2.",
      },
      aws: {
        type: "object",
        properties: { region: text("AWS region."), profile: text("Named profile of the shared AWS config files."), timeoutMs: TIMEOUT },
        required: ["region"],
        additionalProperties: false,
        description: "AWS Secrets Manager. Needs the optional peer `@aws-sdk/client-secrets-manager`.",
      },
      gcp: {
        type: "object",
        properties: { project: text("Project id or number that owns the secrets."), timeoutMs: TIMEOUT },
        required: ["project"],
        additionalProperties: false,
        description: "Google Secret Manager. Needs the optional peer `google-auth-library`.",
      },
    },
    additionalProperties: false,
    description: "Connection settings of the remote secret managers that `remote` names.",
  },
  remoteCacheMs: {
    "x-prism-authority": true,
    type: "integer",
    minimum: 0,
    default: DEFAULT_REMOTE_CACHE_MS,
    description: "How long a remote value is served from memory, in milliseconds. 0 asks the backend on every read.",
  },
};

export interface OpenRemoteSecretsOptions extends RemoteSdkLoaders {
  readonly remote: Readonly<Record<string, RemoteSecretConfig>>;
  readonly backends: RemoteBackendsConfig;
  readonly cacheMs?: number;
  /** Resolves a Vault login ref without going through the remote names. */
  readonly resolveRef: (ref: string) => Promise<string | undefined>;
  readonly note: (message: string) => void;
}

const KEYRING_NAME = /^[A-Za-z0-9_.\-/]+$/;

/** A name another package can ask for and that is not a principal's private name. */
const nameProblem = (name: string): string | undefined => {
  if (!KEYRING_NAME.test(name)) return "the name has a character that a keyring: ref does not allow";
  return name.startsWith("p/") ? "names starting with p/ are reserved" : undefined;
};

/** The login refs go to the local store, so none may be a remote name: that would wait for itself. */
function loginRefProblem(auth: VaultBackendConfig["auth"], remote: ReadonlySet<string>): string | undefined {
  for (const ref of [auth.token, auth.appRole?.roleId, auth.appRole?.secretId]) {
    if (!ref?.startsWith("keyring:")) continue;
    const name = ref.slice("keyring:".length);
    if (remote.has(name)) return "a login ref names a remote secret; it must be an env: ref or a local keyring name";
    if (name.startsWith("p/")) return "a login ref uses the reserved prefix p/";
  }
  return undefined;
}

/**
 * Builds the remote names, or `undefined` when none is configured. Makes no request. A wrong entry gives a
 * `warn` note and keeps its name reserved: it answers `undefined` and never falls back to a local entry.
 */
export function openRemoteSecrets(options: OpenRemoteSecretsOptions): RemoteSecrets | undefined {
  const { remote, backends, note } = options;
  const names = new Set(Object.keys(remote));
  if (names.size === 0) return undefined;

  const sources = new Map<string, SecretBackend>();
  const refused = new Set<string>();
  if (backends.vault) {
    const problem = checkVaultConfig(backends.vault) ?? loginRefProblem(backends.vault.auth, names);
    if (problem === undefined) sources.set("vault", createVaultBackend(backends.vault, { resolveRef: options.resolveRef }));
    else {
      refused.add("vault");
      note(`credentials-keyring: remote backend "vault" is not usable (${problem}); its keyring: refs answer undefined`);
    }
  }
  if (backends.aws) sources.set("aws", createAwsBackend(backends.aws, options.loadAwsSecretsManager));
  if (backends.gcp) sources.set("gcp", createGcpBackend(backends.gcp, { load: options.loadGoogleAuth }));

  const entries = new Map<string, RemoteSecretEntry>();
  for (const [name, { backend, ...location }] of Object.entries(remote)) {
    const source = sources.get(backend);
    const problem =
      nameProblem(name) ?? (source ? source.check(location) : refused.has(backend) ? undefined : `backends.${backend} is not configured`);
    if (problem !== undefined) {
      note(`credentials-keyring: remote secret "${name}" is not usable (${problem}); it answers undefined`);
    }
    entries.set(name, { backend, location, ...(source && problem === undefined ? { source } : {}) });
  }
  return createRemoteSecrets({ entries, cacheMs: options.cacheMs ?? DEFAULT_REMOTE_CACHE_MS, note });
}

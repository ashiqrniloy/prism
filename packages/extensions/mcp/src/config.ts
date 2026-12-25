import type { JsonSchema } from "@arnilo/prism";

export interface McpHeaderSecretRef {
  readonly ref: string;
  readonly prefix?: string;
}

export type McpEnvValue = string | { readonly ref: string };

/** Which of a server's tools the agent is offered, by remote name. `*` matches any run of characters. */
export interface McpToolLists {
  /** Only these tools are offered. An empty list offers none; absent means every tool. */
  readonly allow?: readonly string[];
  /** Never offered; wins over `allow`. */
  readonly deny?: readonly string[];
}

/** Which of a server's resources the model may list and read, by absolute URI prefix. */
export interface McpResourceLists {
  /** Only these. A prefix ends at a path segment: `file:///docs` does not cover `file:///docs-old`. An empty list allows none. */
  readonly allow?: readonly string[];
  /** Never these, whatever follows the prefix; wins over `allow`. */
  readonly deny?: readonly string[];
}

/**
 * Settings of one server, whatever its transport. A project manifest never sets `tools`, `pins`, `pinMode` or
 * `resources` lists.
 */
export interface McpServerPolicy {
  readonly tools?: McpToolLists;
  /** Remote tool name to `sha256:<hex>`, as `mcp:pins` prints it. A pinned tool whose definition differs is not offered. */
  readonly pins?: Readonly<Record<string, string>>;
  /** `"listed"` (default) checks the pinned tools; `"strict"` also withholds every tool without a pin. */
  readonly pinMode?: "listed" | "strict";
  /** The `registry.allow` entry this server claims to be. It must also match that entry's remote or package. */
  readonly registryName?: string;
  /** Lets the model list and read this server's resources (default `false`). An object turns it on within its lists. */
  readonly resources?: boolean | McpResourceLists;
  /** Registers each of the server's prompts as the command `mcp:<id>:<prompt>` (default `false`). */
  readonly prompts?: boolean;
}

/**
 * The per-server fields the trust fingerprint covers. They are also the ones a project manifest may not set, except
 * that it may ask for `resources: true`.
 */
export const HOST_OWNED_SERVER_FIELDS = ["tools", "pins", "pinMode", "resources"] as const;

/** The server's resource lists, or `undefined` when the model gets no resources from it. */
export function resourceListsOf(server: McpServerPolicy): McpResourceLists | undefined {
  if (server.resources === true) return {};
  return server.resources || undefined;
}

export interface McpStdioServerConfig extends McpServerPolicy {
  readonly id: string;
  readonly transport: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, McpEnvValue>>;
  readonly allow?: string | readonly string[];
  readonly namePrefix?: string;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly maxCallTimeMs?: number;
  readonly readOnly?: boolean;
  readonly enabled?: boolean;
}

/**
 * OAuth sign-in for an HTTP server. `tokens` is a writable `keyring:` ref that holds the whole sign-in
 * record (tokens, client registration, discovery, PKCE verifier, authorization state) as one JSON record.
 */
export interface McpOAuthConfig {
  readonly kind: "oauth";
  readonly tokens: string;
  readonly scopes?: readonly string[];
  /** A static client id, or an `https://` client metadata URL (CIMD). Omitted: dynamic registration. */
  readonly clientId?: string;
  /** `listen` (default) binds a loopback listener; `paste` asks `host.ui` for the full callback URL. */
  readonly callback?: "listen" | "paste";
}

export interface McpHttpServerConfig extends McpServerPolicy {
  readonly id: string;
  readonly transport: "http" | "streamable-http" | "sse";
  readonly url: string;
  readonly headers?: Readonly<Record<string, McpHeaderSecretRef>>;
  readonly auth?: McpOAuthConfig;
  readonly allowedOrigins?: readonly string[];
  readonly allow?: string | readonly string[];
  readonly namePrefix?: string;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly maxCallTimeMs?: number;
  readonly readOnly?: boolean;
  readonly enabled?: boolean;
}

export interface McpRawServerConfig extends McpServerPolicy {
  readonly id: string;
  readonly transport: "raw";
  readonly allow?: string | readonly string[];
  readonly namePrefix?: string;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly maxCallTimeMs?: number;
  readonly readOnly?: boolean;
  readonly enabled?: boolean;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpRawServerConfig;

/** Automatic reconnect after a server drops (default 5 attempts, 1 s doubling to 30 s; `attempts: 0` disables). */
export interface McpReconnectConfig {
  readonly attempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

/** One HTTP endpoint of a registry entry (`remotes[]` in `server.json`). */
export interface McpRegistryRemote {
  readonly type: "streamable-http" | "sse";
  readonly url: string;
}

/** An exact command line. This is a Prism field, not part of `server.json`. */
export interface McpRegistryRuntime {
  readonly command: string;
  readonly args?: readonly string[];
}

/** One package of a registry entry (`packages[]` in `server.json`), and the command line it approves. */
export interface McpRegistryPackage {
  readonly registryType: "npm" | "pypi" | "oci";
  /** The package name; for `oci`, the image with its tag or digest. */
  readonly identifier: string;
  /** An exact version. Required for `npm` and `pypi` without `runtime`; not allowed for `oci`. */
  readonly version?: string;
  /** Replaces the derived command line. */
  readonly runtime?: McpRegistryRuntime;
  /** The only `env` keys a matching server may set. */
  readonly environmentVariables?: readonly { readonly name: string }[];
}

/** An approved server: a subset of one MCP Registry `server.json` record. */
export interface McpRegistryEntry {
  readonly name: string;
  readonly version?: string;
  readonly remotes?: readonly McpRegistryRemote[];
  readonly packages?: readonly McpRegistryPackage[];
}

/** The organisation's approved servers. */
export interface McpRegistryConfig {
  readonly allow: readonly McpRegistryEntry[];
}

export interface McpPackageConfig {
  readonly servers?: readonly McpServerConfig[];
  readonly allow?: string | readonly string[];
  readonly trusted?: readonly string[];
  /** With this set, only a server that matches an entry connects. Host or code scope only. */
  readonly registry?: McpRegistryConfig;
  /** `"enforce"` (default) disables a server outside `registry`; `"warn"` connects it with a note. Host or code scope only. */
  readonly registryMode?: "enforce" | "warn";
  /** Bounds connect and the first `tools/list` only (default 15 000). */
  readonly connectTimeoutMs?: number;
  /** Bounds one tool call without progress (default 60 000); each progress notification resets it. */
  readonly callTimeoutMs?: number;
  /** Absolute bound on one tool call, however much progress arrives (default 300 000). */
  readonly maxCallTimeMs?: number;
  readonly reconnect?: McpReconnectConfig;
  /** Bounds on what every server may send: list pages, tools, schema and result bytes, JSON shape, list cache TTL. */
  readonly limits?: McpPackageLimits;
  /** How long a person has to finish an OAuth sign-in, in ms (default 300 000). */
  readonly signInTimeoutMs?: number;
}

/** The host's bounds on server data; each is a positive integer, and the host's value is the cap. */
export interface McpPackageLimits {
  readonly maxListPages?: number;
  readonly maxTools?: number;
  readonly maxCursorBytes?: number;
  readonly maxToolNameBytes?: number;
  readonly maxToolDescriptionBytes?: number;
  readonly maxToolSchemaBytes?: number;
  readonly maxTotalToolSchemaBytes?: number;
  readonly maxJsonDepth?: number;
  readonly maxJsonProperties?: number;
  readonly maxResultBytes?: number;
  /** Items one list of resources, resource templates or prompts may hold, and prompt commands per server (default 500). */
  readonly maxCapabilityItems?: number;
  readonly listCacheTtlMs?: number;
}

/** Over-cap values fail the load, not one server at connect. */
const timeoutSchema: JsonSchema = { type: "integer", minimum: 1 };

const SECRET_REF_PATTERN = "^(env|keyring):[A-Za-z0-9_.\\-/]+$";

const headerSecretRefSchema: JsonSchema = {
  type: "object",
  properties: {
    ref: { type: "string", pattern: SECRET_REF_PATTERN },
    prefix: { type: "string" },
  },
  required: ["ref"],
  additionalProperties: false,
};

/** The sign-in record is written back, so only a writable `keyring:` ref is accepted. */
const oauthSchema: JsonSchema = {
  type: "object",
  properties: {
    kind: { enum: ["oauth"] },
    tokens: { type: "string", pattern: "^keyring:[A-Za-z0-9_.\\-/]+$" },
    scopes: { type: "array", items: { type: "string", minLength: 1 } },
    clientId: { type: "string", minLength: 1 },
    callback: { enum: ["listen", "paste"] },
  },
  required: ["kind", "tokens"],
  additionalProperties: false,
};

const envValueSchema: JsonSchema = {
  oneOf: [
    { type: "string" },
    {
      type: "object",
      properties: {
        ref: { type: "string", pattern: SECRET_REF_PATTERN },
      },
      required: ["ref"],
      additionalProperties: false,
    },
  ],
};

const stringListSchema: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };

/** `tools` and `resources` share the shape. */
const allowDenySchema: JsonSchema = {
  type: "object",
  properties: { allow: stringListSchema, deny: stringListSchema },
  additionalProperties: false,
};

const REGISTRY_NAME_PATTERN = "^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$";

const registryEntrySchema: JsonSchema = {
  type: "object",
  properties: {
    name: { type: "string", pattern: REGISTRY_NAME_PATTERN },
    version: { type: "string", minLength: 1 },
    remotes: {
      type: "array",
      items: {
        type: "object",
        properties: { type: { enum: ["streamable-http", "sse"] }, url: { type: "string", minLength: 1 } },
        required: ["type", "url"],
        additionalProperties: false,
      },
    },
    packages: {
      type: "array",
      items: {
        type: "object",
        properties: {
          registryType: { enum: ["npm", "pypi", "oci"] },
          identifier: { type: "string", minLength: 1 },
          version: { type: "string", minLength: 1 },
          runtime: {
            type: "object",
            properties: { command: { type: "string", minLength: 1 }, args: { type: "array", items: { type: "string" } } },
            required: ["command"],
            additionalProperties: false,
          },
          environmentVariables: {
            type: "array",
            items: {
              type: "object",
              properties: { name: { type: "string", minLength: 1 } },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
        required: ["registryType", "identifier"],
        additionalProperties: false,
      },
    },
  },
  required: ["name"],
  additionalProperties: false,
};

const serverSchema: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64 },
    transport: { enum: ["stdio", "http", "streamable-http", "sse", "raw"] },
    command: { type: "string", minLength: 1 },
    args: { type: "array", items: { type: "string" } },
    cwd: { type: "string" },
    env: { type: "object", additionalProperties: envValueSchema },
    url: { type: "string", minLength: 1 },
    headers: { type: "object", additionalProperties: headerSecretRefSchema },
    auth: oauthSchema,
    allowedOrigins: { type: "array", items: { type: "string" } },
    allow: {
      oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
    },
    namePrefix: { type: "string" },
    connectTimeoutMs: timeoutSchema,
    callTimeoutMs: timeoutSchema,
    maxCallTimeMs: timeoutSchema,
    readOnly: { type: "boolean" },
    enabled: { type: "boolean" },
    tools: allowDenySchema,
    pins: { type: "object", additionalProperties: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" } },
    pinMode: { enum: ["listed", "strict"] },
    registryName: { type: "string", pattern: REGISTRY_NAME_PATTERN },
    resources: { oneOf: [{ type: "boolean" }, allowDenySchema] },
    prompts: { type: "boolean" },
  },
  required: ["id", "transport"],
  additionalProperties: false,
};

export const mcpConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    servers: { type: "array", items: serverSchema },
    allow: {
      oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      examples: ["stdio"],
      "x-prism-authority": true,
    },
    trusted: { type: "array", items: { type: "string" }, examples: [[]], "x-prism-authority": true },
    registry: {
      type: "object",
      properties: { allow: { type: "array", items: registryEntrySchema } },
      required: ["allow"],
      additionalProperties: false,
      examples: [{ allow: [] }],
      "x-prism-authority": true,
    },
    // Its own key, not `registry.mode`: object layers merge, so a user file could turn a host's registry into a warning.
    registryMode: { enum: ["enforce", "warn"], examples: ["enforce"], "x-prism-authority": true },
    connectTimeoutMs: timeoutSchema,
    callTimeoutMs: timeoutSchema,
    maxCallTimeMs: timeoutSchema,
    reconnect: {
      type: "object",
      properties: {
        attempts: { type: "integer", minimum: 0 },
        baseDelayMs: timeoutSchema,
        maxDelayMs: timeoutSchema,
      },
      additionalProperties: false,
    },
    limits: {
      type: "object",
      properties: Object.fromEntries(
        [
          "maxListPages",
          "maxTools",
          "maxCursorBytes",
          "maxToolNameBytes",
          "maxToolDescriptionBytes",
          "maxToolSchemaBytes",
          "maxTotalToolSchemaBytes",
          "maxJsonDepth",
          "maxJsonProperties",
          "maxResultBytes",
          "maxCapabilityItems",
          "listCacheTtlMs",
        ].map((key) => [key, { type: "integer", minimum: 1 }]),
      ),
      additionalProperties: false,
    },
    signInTimeoutMs: timeoutSchema,
  },
  additionalProperties: false,
};

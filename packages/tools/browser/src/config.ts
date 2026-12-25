import type { JsonSchema } from "@arnilo/prism";
import { type EgressPolicyConfig, egressPolicyConfigSchema } from "@arnilo/prism/net";
import { type BrowserLimitOptions, DEFAULT_BROWSER_LIMITS } from "./limits.js";
import type { BrowserScreenshotOptions } from "./types.js";

/** Host attestation that real egress is forced through an isolated proxy/firewall. */
export interface ToolsBrowserProxyConfig {
  readonly proxyEndpoint: string;
  readonly denyDirectEgress: true;
}

/** A secret the model can fill by name. */
export interface ToolsBrowserVaultEntry {
  /** What the model calls it: letters, digits, dots, dashes and underscores. */
  readonly name: string;
  /** The only origin it is filled on, such as `https://crm.corp.example`; `http:` for a loopback host only. */
  readonly origin: string;
  /** An `env:` or `keyring:` ref to the value. */
  readonly ref: string;
}

/** One HAR file per browser context. */
export interface ToolsBrowserHarConfig {
  /** Absolute directory; created with mode 0700 when it is missing. */
  readonly dir: string;
  /** Leave response bodies out (`"omit"`, the default) or put them in the file (`"embed"`). */
  readonly content?: "omit" | "embed";
}

/** A browser that already runs and is reached over CDP. It must serve this package alone. */
export interface ToolsBrowserRemoteConfig {
  /**
   * The CDP endpoint: `ws:`, `wss:`, `http:` or `https:`, without a user name, password or query string. When any part of
   * it is a token, give an `env:` or `keyring:` ref to the whole URL instead; that one may have a query string.
   */
  readonly endpoint: string;
  /** Headers of the connection. `ref` is an `env:` or `keyring:` ref, read again at each reconnect; `prefix` goes before its value. */
  readonly headers?: Readonly<Record<string, { readonly ref: string; readonly prefix?: string }>>;
  /** The time one connection attempt may take (default 30,000). */
  readonly timeoutMs?: number;
  /** Allow an endpoint outside loopback (default `false`). It must then be `wss:` or `https:`. */
  readonly allowRemote?: boolean;
}

/** Validated `packageConfig` for `@arnilo/prism-tools/browser`. */
export interface ToolsBrowserConfig {
  /** Launch a headless Chromium through `playwright-core` (default `true`). Not together with `remote`. */
  readonly headless?: boolean;
  /** Absolute path to a host-pinned browser binary passed to `chromium.launch`. Not together with `remote`. */
  readonly executablePath?: string;
  /** Playwright channel (for example `"chromium"` or `"chrome"`) passed to `chromium.launch`. Not together with `remote`. */
  readonly channel?: string;
  /** Connect to a browser that already runs, over CDP, instead of launching one. */
  readonly remote?: ToolsBrowserRemoteConfig;
  /**
   * The host's egress policy, the same object `@arnilo/prism-tools/web` takes: hosts, address ranges, and a proxy per
   * tenant. It covers navigations, subrequests, redirect hops and WebSockets. The browser resolves names itself, so
   * `denyCidrs` and `allowCidrs` cover IP-literal URLs only.
   */
  readonly egress?: EgressPolicyConfig;
  /**
   * Host contained-proxy attestation. Without it, `egress.proxies` or `directEgress` every external request is denied
   * (fail closed). At most one of the three can be set.
   */
  readonly containedProxy?: ToolsBrowserProxyConfig;
  /**
   * Browse without a contained proxy (default `false`): an explicit opt-out for local development
   * and evals. Every in-browser check (scheme, loopback, private and metadata denies, `egress`,
   * redirect hops, WebSockets) still applies, but a public name that resolves to a private or denied
   * address is not blocked. Setup writes a `warn` status note. Mutually exclusive with `containedProxy`
   * and `egress.proxies`.
   */
  readonly directEgress?: boolean;
  /** Absolute roots uploads may read from (realpath-contained; symlink escapes rejected). */
  readonly uploadRoots?: readonly string[];
  /** Absolute quarantine directory; enables download support when set. */
  readonly quarantine?: string;
  /** CDP capability gating: `"auto"` (default), `"on"`, or `"off"`. */
  readonly cdp?: "auto" | "on" | "off";
  /**
   * Secrets that `browser_act fill` types by name. The model sees the names and never a value. Not together with
   * `audit.har`, whose files would hold the values.
   */
  readonly vault?: readonly ToolsBrowserVaultEntry[];
  /** `har` records every session's traffic to files that hold cookies, form bodies and proxy credentials. Off by default. */
  readonly audit?: { readonly har?: ToolsBrowserHarConfig };
  /** Defaults for `browser_act screenshot`: `format` (`"png"`), JPEG `quality` (80) and `maxWidth` (none). A call's own fields win. */
  readonly screenshot?: BrowserScreenshotOptions;
  /** Browser run limits; each defaults to `DEFAULT_BROWSER_LIMITS` and the host's value is the cap. */
  readonly limits?: BrowserLimitOptions;
}

const pathList: JsonSchema = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 4096 },
  maxItems: 64,
};

/** Branches of the root `anyOf`: the key is left at its off value. */
const NO_DIRECT_EGRESS: JsonSchema = { type: "boolean", enum: [false] };
const UNSET: JsonSchema = { type: "null" };
const NO_TENANT_PROXIES: JsonSchema = { type: "object", additionalProperties: true, properties: { proxies: UNSET } };

/** The config schema. Every undeclared key fails closed. */
export const toolsBrowserConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    // No schema default: `remote` refuses a headless the host set, and a default would look like one.
    headless: { type: "boolean", description: "Launch the browser without a window. Default true." },
    executablePath: { "x-prism-authority": true, examples: ["/usr/bin/chromium"], type: "string", minLength: 1, maxLength: 4096 },
    channel: { type: "string", minLength: 1, maxLength: 128 },
    remote: {
      "x-prism-authority": true,
      examples: [{ endpoint: "ws://127.0.0.1:9222" }],
      type: "object",
      additionalProperties: false,
      required: ["endpoint"],
      properties: {
        endpoint: { type: "string", minLength: 1, maxLength: 4096 },
        headers: {
          type: "object",
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            required: ["ref"],
            properties: { ref: { type: "string", "x-prism-secret": true }, prefix: { type: "string", maxLength: 64 } },
          },
        },
        // The most a timer can wait.
        timeoutMs: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
        allowRemote: { type: "boolean" },
      },
    },
    egress: { ...egressPolicyConfigSchema, "x-prism-authority": true, examples: [{ allow: ["example.com"] }] },
    containedProxy: {
      "x-prism-authority": true,
      examples: [{ proxyEndpoint: "http://127.0.0.1:3128", denyDirectEgress: true }],
      type: "object",
      additionalProperties: false,
      required: ["proxyEndpoint", "denyDirectEgress"],
      properties: {
        proxyEndpoint: { type: "string", minLength: 1, maxLength: 4096 },
        denyDirectEgress: { type: "boolean", enum: [true] },
      },
    },
    directEgress: { "x-prism-authority": true, type: "boolean", default: false },
    uploadRoots: { ...pathList, "x-prism-authority": true, examples: [[]] },
    quarantine: { "x-prism-authority": true, examples: ["/var/tmp/prism-quarantine"], type: "string", minLength: 1, maxLength: 4096 },
    cdp: { "x-prism-authority": true, type: "string", enum: ["auto", "on", "off"], default: "auto" },
    vault: {
      "x-prism-authority": true,
      examples: [[{ name: "crm-login", origin: "https://crm.corp.example", ref: "keyring:crm-password" }]],
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "origin", "ref"],
        properties: {
          name: { type: "string", minLength: 1 },
          origin: { type: "string", minLength: 1 },
          ref: { type: "string", "x-prism-secret": true },
        },
      },
    },
    audit: {
      "x-prism-authority": true,
      examples: [{ har: { dir: "/var/tmp/prism-har" } }],
      type: "object",
      additionalProperties: false,
      properties: {
        har: {
          type: "object",
          additionalProperties: false,
          required: ["dir"],
          properties: { dir: { type: "string", minLength: 1 }, content: { type: "string", enum: ["omit", "embed"] } },
        },
      },
    },
    screenshot: {
      type: "object",
      description: "Screenshot defaults: format, JPEG quality, and the most pixels an image is wide.",
      additionalProperties: false,
      properties: {
        format: { type: "string", enum: ["png", "jpeg"] },
        quality: { type: "integer", minimum: 1, maximum: 100 },
        maxWidth: { type: "integer", minimum: 1 },
      },
    },
    limits: {
      type: "object",
      description: "Browser run limits (pages, actions, snapshots, timeouts, network, uploads, downloads, screenshots).",
      properties: Object.fromEntries(
        Object.keys(DEFAULT_BROWSER_LIMITS).map((key) => [key, { type: "integer", minimum: key === "idleSessionTtlMs" ? 0 : 1 }]),
      ),
      additionalProperties: false,
    },
  },
  // At most one of `directEgress: true`, `containedProxy` and `egress.proxies` (the validator has no `not`).
  anyOf: [
    { additionalProperties: true, properties: { directEgress: NO_DIRECT_EGRESS, containedProxy: UNSET } },
    { additionalProperties: true, properties: { directEgress: NO_DIRECT_EGRESS, egress: NO_TENANT_PROXIES } },
    { additionalProperties: true, properties: { containedProxy: UNSET, egress: NO_TENANT_PROXIES } },
  ],
};

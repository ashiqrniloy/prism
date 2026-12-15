import type { JsonSchema } from "@arnilo/prism";
import { type BrowserLimitOptions, DEFAULT_BROWSER_LIMITS } from "./limits.js";

/** Host attestation that real egress is forced through an isolated proxy/firewall. */
export interface ToolsBrowserProxyConfig {
  readonly proxyEndpoint: string;
  readonly denyDirectEgress: true;
}

/** Validated `packageConfig` for `@arnilo/prism-tools/browser`. */
export interface ToolsBrowserConfig {
  /** Launch a headless Chromium through `playwright-core` (default `true`). */
  readonly headless?: boolean;
  /** Absolute path to a host-pinned browser binary passed to `chromium.launch`. */
  readonly executablePath?: string;
  /** Playwright channel (for example `"chromium"` or `"chrome"`) passed to `chromium.launch`. */
  readonly channel?: string;
  /**
   * Origin allowlist. When set, navigation and subrequests to any other origin are hard-denied.
   * Omit to leave origin decisions to `containedProxy` and the default scheme/host denies.
   */
  readonly allowOrigins?: readonly string[];
  /** Host contained-proxy attestation; without it every external request is denied (fail closed). */
  readonly containedProxy?: ToolsBrowserProxyConfig;
  /**
   * Browse without a contained proxy (default `false`): an explicit opt-out for local development
   * and evals. Every in-browser check (scheme, loopback, private and metadata denies, `allowOrigins`,
   * redirect hops, WebSockets) still applies, but a public name that resolves to a private address
   * is not blocked. Setup writes a `warn` status note. Mutually exclusive with `containedProxy`.
   */
  readonly directEgress?: boolean;
  /** Allow loopback destinations (default `false`). */
  readonly allowLoopback?: boolean;
  /** Allow private/link-local/ULA destinations (default `false`). */
  readonly allowPrivateHosts?: boolean;
  /** Absolute roots uploads may read from (realpath-contained; symlink escapes rejected). */
  readonly uploadRoots?: readonly string[];
  /** Absolute quarantine directory; enables download support when set. */
  readonly quarantine?: string;
  /** CDP capability gating: `"auto"` (default), `"on"`, or `"off"`. */
  readonly cdp?: "auto" | "on" | "off";
  /** Browser run limits; each defaults to `DEFAULT_BROWSER_LIMITS` and the host's value is the cap. */
  readonly limits?: BrowserLimitOptions;
}

const originList: JsonSchema = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 4096 },
  maxItems: 64,
};

const pathList: JsonSchema = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 4096 },
  maxItems: 64,
};

/** The config schema. Every undeclared key fails closed. */
export const toolsBrowserConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    headless: { type: "boolean", default: true },
    executablePath: { "x-prism-authority": true, examples: ["/usr/bin/chromium"], type: "string", minLength: 1, maxLength: 4096 },
    channel: { type: "string", minLength: 1, maxLength: 128 },
    allowOrigins: { ...originList, "x-prism-authority": true, examples: [[]] },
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
    allowLoopback: { "x-prism-authority": true, type: "boolean", default: false },
    allowPrivateHosts: { "x-prism-authority": true, type: "boolean", default: false },
    uploadRoots: { ...pathList, "x-prism-authority": true, examples: [[]] },
    quarantine: { "x-prism-authority": true, examples: ["/var/tmp/prism-quarantine"], type: "string", minLength: 1, maxLength: 4096 },
    cdp: { "x-prism-authority": true, type: "string", enum: ["auto", "on", "off"], default: "auto" },
    limits: {
      type: "object",
      description: "Browser run limits (pages, actions, snapshots, timeouts, network, uploads, downloads, screenshots).",
      properties: Object.fromEntries(
        Object.keys(DEFAULT_BROWSER_LIMITS).map((key) => [key, { type: "integer", minimum: key === "idleSessionTtlMs" ? 0 : 1 }]),
      ),
      additionalProperties: false,
    },
  },
  // `directEgress: true` and `containedProxy` are mutually exclusive (the validator has no `not`).
  anyOf: [
    { additionalProperties: true, properties: { directEgress: { type: "boolean", enum: [false] } } },
    { additionalProperties: true, properties: { containedProxy: { type: "null" } } },
  ],
};

import type { JsonObject, JsonSchema } from "@arnilo/prism";

/** Office tool group settings. `enabled: false` registers no `office_*` tool. */
export interface ToolsWorkOfficeConfig {
  /** Default `true`. */
  readonly enabled?: boolean;
  /** Document byte cap handed to the OOXML stack. */
  readonly maxBytes?: number;
}

/** One connector's settings. `credential` is ref-only; the rest is host-declared adapter config. */
export interface ToolsWorkConnectorConfig {
  /** `env:NAME` or `keyring:NAME`; a literal fails config validation. */
  readonly credential: string;
  /**
   * `"cli"` (default) runs the `m365` / `gws` CLI; `"http"` calls Microsoft Graph / the Google APIs
   * directly with the same credential, and adds `*_file_get`.
   */
  readonly transport?: "cli" | "http";
  /** CLI binary name or absolute path. Default `m365` / `gws`. CLI transport only. */
  readonly binary?: string;
  /** Host config directory for the CLI. Required with the CLI transport. */
  readonly configDir?: string;
  /** `AgentIdentity` fields as JSON; `verified: true` is added by setup. Required. */
  readonly identity?: JsonObject;
  /** Provider operations to allow; default is the adapter's default set. */
  readonly allowedOps?: readonly string[];
}

/** Connector group settings. A provider with no resolvable credential registers nothing. */
export interface ToolsWorkConnectorsConfig {
  readonly microsoft365?: ToolsWorkConnectorConfig;
  readonly google?: ToolsWorkConnectorConfig;
}

/** Reader service settings. The reader is provided as `work.reader`, not registered as a tool. */
export interface ToolsWorkReaderConfig {
  /** Formats to keep. Default all four. A format whose optional peer is missing is dropped with a note. */
  readonly formats?: readonly ("pdf" | "docx" | "xlsx" | "pptx")[];
  readonly maxBytes?: number;
  readonly maxPages?: number;
  readonly maxTextBytes?: number;
  /** Deadline in ms for one PDF/Office extraction on the worker pool (default 30,000); the worker is terminated past it. */
  readonly extractTimeoutMs?: number;
  /** Mistral OCR parser; off by default (one external call per page). */
  readonly ocr?: {
    readonly provider: "mistral";
    /** `env:NAME` or `keyring:NAME`; a literal fails config validation. */
    readonly apiKey: string;
    readonly baseUrl?: string;
    readonly model?: string;
  };
}

/** Validated `packageConfig` for `@arnilo/prism-tools/work`. */
export interface ToolsWorkConfig {
  /** Absolute workspace root the file-touching tools operate in. Required; checked in `setup`. */
  readonly root?: string;
  /** Office document tools. Default `{ enabled: true }`. */
  readonly office?: ToolsWorkOfficeConfig;
  /** `work_exec` inside the host-injected `work.sandbox` service. Default `{ enabled: true }`. */
  readonly work?: {
    readonly enabled?: boolean;
    /** Bytes of combined output `work_exec` returns. Default 65,536. The host value is the cap. */
    readonly maxOutputBytes?: number;
    /** Wall timeout of one `work_exec` call in milliseconds. Default 120,000. */
    readonly timeoutMs?: number;
    /** Absolute path of the vendored skills inside the sandbox image. Default `/opt/prism-work/skills`. */
    readonly skillsRoot?: string;
  };
  /** Connector tools; each provider registers only with a resolvable credential. */
  readonly connectors?: ToolsWorkConnectorsConfig;
  /** The `work.reader` service. */
  readonly reader?: ToolsWorkReaderConfig;
  /** Non-token env entries for the sandbox. `M365_*` / `GOOGLE_*` names are refused. */
  readonly env?: Readonly<Record<string, string>>;
}

const secretString: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  pattern: "^(env|keyring):",
  "x-prism-secret": true,
};

const connectorProperties: Readonly<Record<string, JsonSchema>> = {
  credential: secretString,
  transport: { type: "string", enum: ["cli", "http"] },
  binary: { type: "string", minLength: 1, maxLength: 4096 },
  configDir: { type: "string", minLength: 1, maxLength: 4096 },
  identity: { type: "object", additionalProperties: true },
  allowedOps: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 128 } },
};

const connectorObject: JsonSchema = {
  type: "object",
  required: ["credential"],
  properties: connectorProperties,
};

/**
 * The config schema. `root` is deliberately not declared `required`: a required field with no
 * default would fail package conformance, so `setup` checks it and names the field instead.
 * `connectors.*.credential` and `reader.ocr.apiKey` are ref-only secret fields; a literal fails validation.
 */
export const toolsWorkConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    root: { "x-prism-authority": true, examples: ["/srv/work"], type: "string", minLength: 1, maxLength: 4096 },
    office: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        maxBytes: { type: "number", minimum: 1 },
      },
    },
    work: {
      "x-prism-authority": true,
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        maxOutputBytes: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        timeoutMs: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        skillsRoot: { type: "string", minLength: 1, maxLength: 4096, pattern: "^/" },
      },
    },
    connectors: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: {
        microsoft365: connectorObject,
        google: connectorObject,
      },
    },
    reader: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: {
        formats: {
          type: "array",
          maxItems: 4,
          items: { type: "string", enum: ["pdf", "docx", "xlsx", "pptx"] },
        },
        maxBytes: { type: "number", minimum: 1 },
        maxPages: { type: "number", minimum: 1 },
        maxTextBytes: { type: "number", minimum: 1 },
        extractTimeoutMs: { type: "integer", minimum: 1 },
        ocr: {
          type: "object",
          required: ["provider", "apiKey"],
          properties: {
            provider: { type: "string", enum: ["mistral"] },
            apiKey: secretString,
            baseUrl: { type: "string", minLength: 1, maxLength: 2048 },
            model: { type: "string", minLength: 1, maxLength: 256 },
          },
        },
      },
    },
    env: { "x-prism-authority": true, examples: [{}], type: "object", additionalProperties: { type: "string", maxLength: 4096 } },
  },
};

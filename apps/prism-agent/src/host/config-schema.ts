import type { JsonSchema } from "@arnilo/prism";
import { governanceConfigSchema } from "@arnilo/prism-extensions/governance";
import { mcpConfigSchema } from "@arnilo/prism-extensions/mcp";
import { modelRouterConfigSchema } from "@arnilo/prism-extensions/model-router";
import { defineHostConfig } from "@arnilo/prism-hosts/kit";
import { toolsCodingConfigSchema } from "@arnilo/prism-tools/coding";
import { toolsWebConfigSchema } from "@arnilo/prism-tools/web";
import type { HostConfig } from "./config.js";

/**
 * The reference host's `prism-agent.json` as a JSON Schema in the kernel's supported subset, checked by
 * `loadHostConfig` through `@arnilo/prism-hosts/kit`. `prism-agent.schema.json` is written from this module
 * (`bun apps/prism-agent/scripts/write-config-schema.ts`) for editors. Every object node is closed
 * explicitly (`additionalProperties: false`), so the kernel and a standard JSON Schema editor read it alike.
 *
 * No defaults are declared: each consumer applies its own, and the loaded config keeps unset keys absent. Package
 * schemas reused here have their `default` keywords stripped for the same reason.
 */

type Props = Readonly<Record<string, JsonSchema>>;

const webProps = toolsWebConfigSchema.properties as Props;

/** Removes the package-only `x-prism-*` markers and closes every object node. */
function closed(schema: JsonSchema): JsonSchema {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith("x-prism-") || key === "examples" || key === "default") continue;
    out[key] = value;
  }
  if (schema.properties !== undefined) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, child]) => [key, closed(child)]));
    if (schema.additionalProperties === undefined) out.additionalProperties = false;
  }
  if (typeof schema.additionalProperties === "object") out.additionalProperties = closed(schema.additionalProperties);
  if (schema.items !== undefined) out.items = closed(schema.items);
  if (schema.anyOf !== undefined) out.anyOf = schema.anyOf.map(closed);
  if (schema.oneOf !== undefined) out.oneOf = schema.oneOf.map(closed);
  return out as JsonSchema;
}

function object(properties: Props, required: readonly string[] = [], description?: string): JsonSchema {
  return {
    type: "object",
    ...(description === undefined ? {} : { description }),
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  };
}

const codingProps = toolsCodingConfigSchema.properties as Props;

function webSub(key: string): JsonSchema {
  const schema = webProps[key];
  if (schema === undefined) throw new Error(`@arnilo/prism-tools/web config schema has no ${key}`);
  return schema;
}

function codingSub(key: string): JsonSchema {
  const schema = codingProps[key];
  if (schema === undefined) throw new Error(`@arnilo/prism-tools/coding config schema has no ${key}`);
  return schema;
}

// A `title` is the noun a validation error uses: `<field> must be <title>`.
const nonEmpty: JsonSchema = { type: "string", minLength: 1, title: "a non-empty string" };
const text: JsonSchema = { type: "string" };
const stringMap: JsonSchema = { type: "object", title: "an object of strings", additionalProperties: { type: "string" } };
const anyObject: JsonSchema = { type: "object", additionalProperties: true };

/** A `"provider/model"` string or a `ModelSpec` object; `parseModelRef` validates the rest when the agent starts. */
const modelRef: JsonSchema = {
  title: "a model ref",
  anyOf: [
    nonEmpty,
    object(
      {
        provider: text,
        model: text,
        displayName: text,
        capabilities: anyObject,
        limits: anyObject,
        cost: anyObject,
        cache: anyObject,
        compat: anyObject,
        parameters: anyObject,
        metadata: anyObject,
        options: anyObject,
        baseUrl: text,
        credential: text,
      },
      ["provider", "model"],
    ),
  ],
};

/** The tools-web backends, read from the package so a new backend needs no host edit. */
export const WEB_BACKENDS = webSub("backend").enum as readonly string[];

const fetchProps = webSub("fetch").properties as Props;

const enterpriseGovernanceSchema = closed(governanceConfigSchema);
const enterpriseMcpSchema = closed(mcpConfigSchema);
const enterpriseRouterSchema = closed(modelRouterConfigSchema);

const devtoolsSchema: JsonSchema = object(
  {
    agent: {
      type: "string",
      enum: ["orchestrator", "coding", "research"],
      description: "The served agent to inspect. Default coding.",
    },
    hostname: { ...nonEmpty, description: "Bind address. Default 127.0.0.1." },
    port: { type: "integer", minimum: 0, maximum: 65535, description: "Default 4311; 0 picks a free port." },
    token: { ...text, description: "An env:NAME ref for a bearer token; a literal token is refused." },
    allowedHosts: { type: "array", items: text, title: "an array of strings" },
    allowedOrigins: { type: "array", items: text, title: "an array of strings" },
    keepAliveMs: { type: "integer", minimum: 0 },
    maxStalledMs: { type: "integer", minimum: 0 },
    maxPageSize: { type: "integer", minimum: 1 },
  },
  [],
  "Optional developer inspector started under serve.",
);

/** The tools-coding sandbox backends, read from the package; `loadHostConfig` refuses `docker` (no runner wired). */
export const CODING_SANDBOXES = codingSub("sandbox").enum as readonly string[];

export const hostConfigSchema: JsonSchema = closed(
  object(
    {
      $schema: { type: "string", description: "Editor hint; ignored." },
      models: object({ orchestrator: modelRef, coding: modelRef, research: modelRef }, ["orchestrator", "coding", "research"]),
      storePath: { ...nonEmpty, description: "SQLite session store. Relative to this file." },
      workspace: { ...nonEmpty, description: "The workers' workspace. Relative to this file." },
      approval: { type: "string", enum: ["deny", "ask", "edits", "auto"] },
      profile: {
        type: "string",
        enum: ["default", "enterprise"],
        description: 'Opt-in host profile. Default "default"; "enterprise" adds governance, observability and guardrails.',
      },
      governance: {
        ...enterpriseGovernanceSchema,
        description: "Enterprise inline policy (real governance config shape) and audit settings; host config only.",
      },
      mcp: {
        ...enterpriseMcpSchema,
        description: "Optional enterprise MCP package config; off unless present.",
      },
      router: {
        ...enterpriseRouterSchema,
        description: "Optional enterprise model-router package config; off unless present.",
      },
      devtools: devtoolsSchema,
      sandbox: {
        type: "string",
        enum: CODING_SANDBOXES,
        description: 'The coding worker\'s shell and file backend (tools-coding `sandbox`). Default "none".',
      },
      e2b: { ...codingSub("e2b"), description: 'For sandbox "e2b": apiKey is an env: or keyring: ref; template is optional.' },
      allowUnsandboxedAuto: {
        type: "boolean",
        description: 'Accept approval "auto" with sandbox "none": every tool runs on the host without a prompt.',
      },
      web: object(
        {
          backend: { type: "string", enum: WEB_BACKENDS },
          // Not marked secret here: a literal passes through so the package's ref-only check names it.
          apiKey: text,
          obscuraBinary: { ...text, description: "A bare name resolves on PATH; a path is relative to this file." },
          searxngOrigin: { ...text, description: 'Exact origin of the SearXNG instance; required when backend is "searxng".' },
          fetch: object({ backend: { type: "string", enum: fetchProps.backend?.enum ?? [] }, apiKey: text }, ["backend"]),
          egress: {
            ...webSub("egress"),
            description:
              "Egress policy for web search, fetches and the browser: hosts, address ranges, loopback, and proxies (auth is an env: or keyring: ref).",
          },
          cache: webSub("cache"),
        },
        ["backend"],
      ),
      embeddings: object({ model: modelRef }, ["model"]),
      memory: { type: "string", enum: ["conversational", "coding"] },
      compaction: { type: "string", enum: ["llm", "session-memory"] },
      ontology: { type: "boolean" },
      ontologyModel: { ...modelRef, description: "Needs ontology: true." },
      maxRepairs: { type: "integer" },
      gate: object(
        {
          command: {
            type: "array",
            items: nonEmpty,
            minItems: 1,
            title: "a non-empty argv",
            description: "Fixed argv; never a shell string. Runs in workspace.",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1_000,
            maximum: 3_600_000,
            description: "Kill the gate after this many ms. Default 600000.",
          },
        },
        ["command"],
      ),
      external: object(
        {
          binary: { ...nonEmpty, description: "A bare name resolves on PATH; a path is relative to this file." },
          args: { type: "array", items: text, title: "an array of strings" },
          profile: text,
          profilesRoot: { ...text, description: "Default <dirname(storePath)>/profiles. Relative to this file." },
        },
        ["binary"],
        "The external worker's driver binary (a Phase 15 reference adapter). args are argv, never a shell string.",
      ),
      schedule: object(
        {
          tz: text,
          missed: { type: "string", enum: ["skip", "run-once"] },
          brief: object({ cron: text, prompt: nonEmpty }, ["cron", "prompt"]),
          build: object({ cron: text }, ["cron"]),
        },
        [],
        "Scheduled firings. Targets are the fixed research and build agents.",
      ),
      recovery: object({ olderThanMs: { type: "number", minimum: 0 } }),
      // Shape only: `createAgent` validates every axis and fails closed.
      sessionLimits: object({ maxCost: {}, maxTotalTokens: {}, maxRuns: {}, deadline: {} }),
      hooks: object({ allowCommands: stringMap, env: stringMap }),
      serve: object(
        {
          hostname: { ...nonEmpty, description: "Bind address. Default 127.0.0.1." },
          port: {
            type: "integer",
            minimum: 0,
            maximum: 65535,
            description: "Default 8787; --port overrides it.",
          },
          keys: {
            type: "array",
            minItems: 1,
            items: object(
              {
                key: {
                  ...nonEmpty,
                  description: "An env:NAME or keyring:name ref. A literal token is refused.",
                },
                tenantId: nonEmpty,
                userId: nonEmpty,
                agents: {
                  type: "array",
                  items: { type: "string", enum: ["orchestrator", "coding", "research"] },
                  title: "an array of agent names",
                  description: "Agent routes this key may use. Omitted: all three.",
                },
              },
              ["key", "tenantId", "userId"],
            ),
            title: "a non-empty array of keys",
          },
        },
        ["keys"],
        "AG-UI routes: keys resolve to ownership scope and principal per request.",
      ),
      manifest: object(
        {
          project: {
            type: "string",
            enum: ["ask", "skip", "trust"],
            description:
              'Project manifest trust: "ask" asks the host UI and remembers the answer (default), "skip" skips the project scope, "trust" loads it without asking. Host config only.',
          },
        },
        [],
        "How workers treat <workspace>/.prism/packages.json.",
      ),
    },
    ["models", "storePath", "workspace", "approval", "web"],
  ),
);

/** The kit definition for `prism-agent.json`; bare binary names stay outside `paths` so they remain `PATH` lookups. */
export const hostConfigDefinition = defineHostConfig<HostConfig>({
  schema: hostConfigSchema,
  paths: [
    "/storePath",
    "/workspace",
    "/external/profilesRoot",
    "/governance/audit/path",
    "/governance/cedar/policiesPath",
    "/governance/cedar/schemaPath",
    "/governance/cedar/entitiesPath",
  ],
  title: "prism-agent.json",
});

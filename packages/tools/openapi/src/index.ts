/**
 * `@arnilo/prism-tools/openapi` — compile host-selected OpenAPI 3.0 and 3.1 operations into bounded tools.
 *
 * Config lists `specs`; each spec is read once at setup (a local JSON file, or an `https:` URL
 * through the kernel's pinned fetch) and compiled into `<id>_<operationId>` tools. GET/HEAD
 * operations declare `["network"]`; every other method declares `["network", "external"]`. An
 * operation that fails to compile notes why and is skipped, and the rest of its spec registers; a
 * spec that fails to load, or compiles no operation, notes why and is skipped, and the other specs
 * still register.
 *
 * Header and security-scheme values are ref-only (`env:`/`keyring:`) and resolved per request through
 * `prism.credentials.resolve`, so the resolved value joins the agent's secret set and is redacted
 * from events, notes, logs, errors, and tool results.
 *
 * ```ts
 * import toolsOpenapi from "@arnilo/prism-tools/openapi";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model,
 *   packages: [toolsOpenapi({ specs: [{ id: "petstore", source: "./petstore.json" }] })],
 * });
 * ```
 */

import { definePackage, type PackageInstance, type ToolDefinition } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import manifest from "../../package.json" with { type: "json" };
import { type ToolsOpenapiConfig, toolsOpenapiConfigSchema } from "./config.js";
import { OpenApiToolError } from "./errors.js";
import { resolveOpenApiLimits } from "./limits.js";
import { createSpecCredentials, undeclaredSchemes } from "./security.js";
import { firstServerUrl, loadSpecDocument, selectOperations } from "./specs.js";
import { createOpenApiTools } from "./tools.js";

export type { ToolsOpenapiConfig, ToolsOpenapiSpecConfig } from "./config.js";
export { toolsOpenapiConfigSchema } from "./config.js";
export { OpenApiToolError, type OpenApiToolErrorCode } from "./errors.js";
export type { OpenApiLimits, ResolvedOpenApiLimits } from "./limits.js";
export { DEFAULT_OPENAPI_LIMITS, resolveOpenApiLimits } from "./limits.js";
export { firstServerUrl, listOperationIds, loadSpecDocument, selectOperations } from "./specs.js";
export { createOpenApiTools, effectsForMethod } from "./tools.js";
export type {
  OpenApiCredentialInput,
  OpenApiCredentialResolver,
  OpenApiPagination,
  OpenApiPolicyCheck,
  OpenApiSecurityScheme,
  OpenApiToolsOptions,
} from "./types.js";

const definition = definePackage<ToolsOpenapiConfig>({
  name: "@arnilo/prism-tools/openapi",
  version: manifest.version,
  description:
    "OpenAPI 3.0 and 3.1 operation compiler: pinned-origin, allow-listed, schema-bounded tools with per-method effects and ref-only credentials.",
  requires: { api: 2 },
  capabilities: ["credentials"],
  config: toolsOpenapiConfigSchema,
  setup: async (prism) => {
    const specs = prism.config.specs ?? [];
    if (specs.length === 0) {
      prism.status.note("warn", "openapi: config needs specs (at least one { id, source })");
      return;
    }
    const limits = resolveOpenApiLimits(prism.config.limits);
    for (const spec of specs) {
      const credentialField = spec.headers !== undefined ? "headers" : spec.security !== undefined ? "security" : undefined;
      if (credentialField !== undefined && spec.baseUrl === undefined) {
        prism.status.note(
          "warn",
          `openapi: spec ${spec.id} sets ${credentialField} but no baseUrl; credentials are sent only to a host-named server`,
        );
        continue;
      }
      let tools: readonly ToolDefinition[];
      try {
        const document = await loadSpecDocument(spec, limits);
        const server = spec.baseUrl ?? firstServerUrl(document);
        if (server === undefined) {
          throw new OpenApiToolError("ERR_PRISM_OPENAPI_SERVER_DRIFT", `spec ${spec.id} has no absolute servers url; set baseUrl`);
        }
        const operations = selectOperations(document, spec);
        if (operations.length === 0) {
          prism.status.note("warn", `openapi: spec ${spec.id} matched no operations`);
          continue;
        }
        const credentials = createSpecCredentials(prism, spec);
        for (const name of undeclaredSchemes(document, spec)) {
          prism.status.note("warn", `openapi: spec ${spec.id} security names ${name}, which the document does not declare`);
        }
        tools = createOpenApiTools({
          document,
          operations,
          server,
          namePrefix: `${spec.id}_`,
          limits,
          credentials: credentials.resolver,
          redactor: credentials.redactor,
          idempotencyKeyHeader: spec.idempotencyKeyHeader,
          onOperationError: (operationId, error) =>
            prism.status.note("warn", `openapi: spec ${spec.id} operation ${operationId} skipped: ${errorMessage(error)}`),
        });
        if (tools.length === 0) {
          prism.status.note("warn", `openapi: spec ${spec.id} skipped: no operation compiled`);
          continue;
        }
      } catch (error) {
        prism.status.note("warn", `openapi: spec ${spec.id} skipped: ${errorMessage(error)}`);
        continue;
      }
      // Registration stays outside the try: a cross-spec tool-name collision fails closed.
      for (const tool of tools) prism.tools.register(tool);
    }
  },
});

/** The package definition. Pass config through `packageConfig` or use {@link toolsOpenapi}. */
export default definition;

/** The package with config baked in, for `packages: [toolsOpenapi({ specs })]`. */
export function toolsOpenapi(config: ToolsOpenapiConfig): PackageInstance {
  return definition(config);
}

export const packageName = "@arnilo/prism-tools/openapi";

# Changelog

All notable changes to `@arnilo/prism-tools/openapi` will be documented in this file.

## [Unreleased]

### Added

- **OpenAPI 3.0 documents and security schemes (plan 270 Task 8):** `@arnilo/prism-tools/openapi` compiles OpenAPI 3.0.0–3.0.4 documents as well as 3.1.x (`nullable`, boolean `exclusiveMinimum`/`exclusiveMaximum` and `example` are rewritten to JSON Schema 2020-12). The new `specs[].security` maps a `components.securitySchemes` name to an `env:`/`keyring:` ref, and the document says where the credential goes: `apiKey` in a header, query parameter or cookie, `http` `bearer` and `basic`, `oauth2` and `openIdConnect`. It needs `baseUrl`, like `headers`. `OpenApiCredentialInput` (credential resolvers and policy checks) gains `security`, typed by the new `OpenApiSecurityScheme`. **Behavior-changing:** an operation whose declared requirements no configured scheme meets fails its call with the new `ERR_PRISM_OPENAPI_CREDENTIALS` before any request, also in a spec that configures no credentials; a spec that sets `headers` and no `security` is not checked, and `headers: {}` turns the check off. A credential header replaces a header of the same name in any case. A version such as `3.10.0`, accepted by mistake before, is refused. See [Credentials](README.md#credentials).
- Package created in plan 155 Task 4: the OpenAPI 3.1 compiler moved out of
  `@arnilo/prism-coding-tools/./openapi` with the factory names unchanged (`createOpenApiTools`,
  `resolveOpenApiLimits`, `DEFAULT_OPENAPI_LIMITS`, `HARD_OPENAPI_LIMITS`, `OpenApiToolError`).
- `toolsOpenapi({ specs, limits })` `definePackage` entry: reads each spec once (local JSON or an
  `https:` URL through pinned fetch), compiles the allow-listed operations, and registers
  `<id>_<operationId>` tools.
- Per-method `effects`: `GET`/`HEAD` declare `["network"]`; every other method declares
  `["network", "external"]`.
- Ref-only `specs[].headers` resolved per request through `prism.credentials.resolve`, so resolved
  values join the agent secret set and are redacted from events, notes, logs, errors, and results.
- A spec that fails to load or compile notes why and is skipped; cross-spec tool-name collisions
  fail closed through the kernel's tool-conflict rule.
- New `namePrefix` option on `createOpenApiTools`, plus the `loadSpecDocument`, `firstServerUrl`,
  `listOperationIds`, and `selectOperations` helpers.

## [0.1.0] - 2026-08-09

### Changed

- Finalized 0.1.0 package baseline.

## [0.0.28] - 2026-08-08

### Added

- Initial OpenAPI 3.1 compile/execute surface (as the `openapi` subpath of `@arnilo/prism-coding-tools`).

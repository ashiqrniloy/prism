# @arnilo/prism-tools/openapi

The first-party OpenAPI 3.1 tools as a Prism package. The default export is a `definePackage`
definition whose `setup` reads each configured spec once, compiles the allow-listed operations into
bounded tools, and registers them as `<id>_<operationId>`.

## Install

```bash
prism add @arnilo/prism-tools/openapi
```

```jsonc
// manifest entry
{
  "name": "@arnilo/prism-tools/openapi",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": {
    "specs": [
      {
        "id": "petstore",
        "source": "./petstore.json",
        "baseUrl": "https://api.example.com/v1",
        "headers": { "Authorization": "env:PETSTORE_TOKEN" }
      }
    ]
  }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `specs[].id` | `string` | none (required per spec) | Tool-name prefix: every operation compiles as `<id>_<operationId>`. The whole `specs` key is host or user scope only. |
| `specs[].source` | `string` | none (required per spec) | Path to a local **JSON** document, or an `https:` URL fetched once at setup through the kernel's pinned fetch. An `http:` URL is refused unless `allowHttp` is set. |
| `specs[].allowHttp` | `boolean` | `false` | Allow an `http:` `source` on a loopback host (`localhost`, `127.0.0.1`, `[::1]`), for a local dev server. A non-loopback `http:` source is still refused. |
| `specs[].baseUrl` | `string` | First absolute URL in the document’s `servers` for specs without headers | Base URL for the compiled operations. Required when `headers` is set or the document has no absolute server URL. |
| `specs[].headers` | `Record<string, env:NAME \| keyring:NAME>` | none | Ref-only request headers. A literal fails config validation. Resolved per tool call with the live caller context. |
| `specs[].idempotencyKeyHeader` | `boolean` | `false` | Send the core idempotency key as `Idempotency-Key` on mutation requests when the core supplies one. Enable this for APIs that honor the header. |
| `specs[].include` | `string[]` | every operation | Allow-listed operationIds. |
| `specs[].exclude` | `string[]` | none | operationIds to skip; applied after `include`. |
| `limits` | `object` | tool defaults | Byte, schema-depth, pagination, retry, and body bounds shared by every spec. `limits.maxSchemaBytes` (default 262,144) caps the serialized argument schema of one operation; `limits.maxRefs` (default 1,024) counts every `$ref` resolution in one operation. |

An unknown key fails `createAgent` with the kernel's config error naming the key. An operation that
fails to compile writes one `warn` status note (`openapi: spec <id> operation <operationId> skipped:
<reason>`) and is skipped; the spec's other operations still register. A spec that fails to load, or
compiles no operation, writes a `warn` status note and is skipped; the other specs still register. A
tool-name collision between specs fails closed through the kernel's tool-conflict rule — there is no
silent renaming.

## What it changes

Registers tools with a declared `effects` annotation:

| method | effects | notes |
| --- | --- | --- |
| `GET`, `HEAD` | `["network"]` | read-only network reach |
| anything else | `["network", "external"]` | mutates an external system; the effect declaration also carries `{ kind: "external_mutation", idempotency: "required" }` |

Compile-time guarantees (from the moved compiler):

- **Allow-list only**: operations not listed never compile; unknown ids throw `ERR_PRISM_OPENAPI_OPERATION_UNKNOWN`.
- **Origin pinned**: every document/path/operation `servers` entry must resolve to the pinned origin, else `ERR_PRISM_OPENAPI_SERVER_DRIFT`. https only; http allowed only for loopback hosts.
- **Bounded schemas**: internal `$ref`s resolve into self-contained argument schemas with `additionalProperties: false`. Each `$ref` is resolved once per operation and reused; every resolution counts against `maxRefs`, and the operation's serialized argument schema counts against `maxSchemaBytes`, so a small document that fans out (four `$ref`s per level, eleven levels) fails its operation in milliseconds instead of building a 149 MB schema. A `$ref` already on the current resolution path (a recursive schema such as a tree `Node`) is emitted as an open schema, `{ "description": "recursive <ref>; any value of that shape" }`. Depth past `maxSchemaDepth`, external refs, cookie parameters, and duplicate argument names fail closed with `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS`.
- **Per-operation failure**: `createOpenApiTools({ onOperationError })` skips an operation that fails to compile and reports it; without the callback the first error throws. The package passes a callback that writes the `warn` note above.
- **Parameter styles**: path, query and header arguments are serialized by the parameter's `style` and `explode` (OpenAPI 3.1 defaults: query `form` with `explode: true`, path and header `simple` with `explode: false`):

  | location | style | array `["x","y"]` | object `{ a: 1, b: 2 }` |
  | --- | --- | --- | --- |
  | query | `form`, `explode: true` | `tags=x&tags=y` | `a=1&b=2` |
  | query | `form`, `explode: false` | `tags=x,y` | `filter=a,1,b,2` |
  | query | `deepObject` | refused | `filter[a]=1&filter[b]=2` |
  | query | `spaceDelimited` / `pipeDelimited` (`explode: false`) | `tags=x%20y` / `tags=x\|y` | refused |
  | path, header | `simple`, `explode: false` | `x,y` | `a,1,b,2` |
  | path, header | `simple`, `explode: true` | `x,y` | `a=1,b=2` |

  Query and path names and values are percent-encoded while the style's delimiters stay literal, so a comma inside a value is sent as `%2C`. Array items and object properties must be primitives; a nested value fails the call with `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS` before any request. Any other style (`matrix`, `label`, `form` in a header, ...), `explode: true` on the delimited styles, and a `deepObject` schema with nested properties fail the operation at compile time (skipped per operation, as above). `allowReserved` is not supported: reserved characters are always encoded.
- **Bounded I/O**: body, response, retry, and pagination caps apply to every call. URL specs are fetched once at setup, never per turn.

## Capabilities

`credentials` — header refs resolve for the calling tool through the credentials slot. Principal-scoped keyring refs use the caller’s grant, and a ref that does not resolve stops the call before any request is sent. A resolved secret joins
the agent's secret set, so it is redacted from events, notes, logs, errors, and tool results.

## Cost, security, and failure behavior

- Header values never enter tool schemas, results, prompts, telemetry, URLs, or errors. Only refs are accepted in config; a literal fails validation.
- A spec that sets `headers` without `baseUrl` is skipped with a warning. API calls use the configured base URL and never follow redirects.
- URL specs go through the kernel's DNS-pinned, redirect-free, byte-bounded fetch; the API calls themselves use the pinned `server` origin.
- A path argument is one path segment. A value that is empty, `.` or `..` is refused with `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS`, and a built URL whose path is not the template's path under the server's base path is refused the same way; both checks run before credentials are resolved or any request is sent, so the host's credentials never reach a path the allow-list did not name. A `/` in a value is sent encoded (`%2F`) in its one segment.
- Retries are off by default (`limits.maxRetries: 0`). When enabled, transport failures and 5xx responses are retried for `GET`, `HEAD`, and `OPTIONS`. Other requests require a non-empty `Idempotency-Key` header. The same request and key are reused on each retry. The abortable wait starts at 250 ms, doubles each retry, and caps at 4 seconds.
- Registration performs one read per spec and no API call.

## Example

```ts
import toolsOpenapi from "@arnilo/prism-tools/openapi";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [
    toolsOpenapi({
      specs: [{
        id: "petstore",
        source: "./petstore.json",
        baseUrl: "https://api.example.com/v1",
        headers: { Authorization: "env:PETSTORE_TOKEN" },
      }],
    }),
  ],
});
```

The 0.12 factory names stay exported: `createOpenApiTools`, `resolveOpenApiLimits`,
`DEFAULT_OPENAPI_LIMITS` (the host's `limits` are the caps), `OpenApiToolError`, and the spec helpers
(`loadSpecDocument`, `firstServerUrl`, `listOperationIds`, `selectOperations`).

## License

MIT

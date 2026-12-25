# @arnilo/prism-tools/openapi

The first-party OpenAPI tools as a Prism package, for OpenAPI 3.0.0–3.0.4 and 3.1.x documents. The default export is a `definePackage`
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
        "security": { "ApiKeyAuth": "env:PETSTORE_KEY" }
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
| `specs[].baseUrl` | `string` | First absolute URL in the document’s `servers` for specs without credentials | Base URL for the compiled operations. Required when `headers` or `security` is set or the document has no absolute server URL. |
| `specs[].headers` | `Record<string, env:NAME \| keyring:NAME>` | none | Ref-only request headers. A literal fails config validation. Resolved per tool call with the live caller context. |
| `specs[].security` | `Record<string, env:NAME \| keyring:NAME>` | none | Credentials by the scheme name in the document's `components.securitySchemes`; the document says where each one goes (see [Credentials](#credentials)). A literal fails config validation. A name the document does not declare writes a `warn` note. |
| `specs[].idempotencyKeyHeader` | `boolean` | `false` | Send the core idempotency key as `Idempotency-Key` on mutation requests when the core supplies one. Enable this for APIs that honor the header. |
| `specs[].include` | `string[]` | every operation | Allow-listed operationIds. |
| `specs[].exclude` | `string[]` | none | operationIds to skip; applied after `include`. |
| `limits` | `object` | tool defaults | Byte, schema-depth, pagination, retry, and body bounds shared by every spec. `limits.maxSchemaBytes` (default 262,144) caps the serialized argument schema of one operation; `limits.maxRefs` (default 1,024) counts every `$ref` resolution in one operation. `limits.maxRetries` (default 0) and `limits.maxRetryAfterMs` (default 30,000) bound [retries](#retries). |

An unknown key fails `createAgent` with the kernel's config error naming the key. An operation that
fails to compile writes one `warn` status note (`openapi: spec <id> operation <operationId> skipped:
<reason>`) and is skipped; the spec's other operations still register. A spec that fails to load, or
compiles no operation, writes a `warn` status note and is skipped; the other specs still register. A
tool-name collision between specs fails closed through the kernel's tool-conflict rule — there is no
silent renaming.

## Supported documents

`openapi` must be `3.0.0`–`3.0.4` or `3.1.x`. Any other version, Swagger 2.0 included, is refused with
`ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS` and the version found. A 3.0 document's argument schemas are
rewritten once, on a copy, to the JSON Schema dialect 3.1 uses:

| 3.0 | becomes |
| --- | --- |
| `type: T, nullable: true` | `type: [T, "null"]`; an `enum` also gains `null` |
| `nullable: true` without `type` | `anyOf: [<schema>, { type: "null" }]` |
| `minimum: n, exclusiveMinimum: true` (and `maximum`) | `exclusiveMinimum: n` |
| `example`, `x-*` keys of a schema | dropped |

As in the 3.0 specification, anything beside a `$ref` is ignored. Parameters and request bodies must be
written inline in both versions: a `$ref` in their place fails the operation (a `$ref` in a schema is fine).

## Credentials

`security` maps a scheme name from the document to a ref:

```jsonc
{ "specs": [{ "id": "billing", "source": "./billing-3.0.json", "baseUrl": "https://api.billing.example",
  "security": { "ApiKeyAuth": "env:BILLING_KEY", "bearerAuth": "keyring:billing-oauth" } }] }
```

| Scheme | Sent as |
| --- | --- |
| `apiKey` in `header` / `query` | that header or query parameter |
| `apiKey` in `cookie` | a `Cookie` header, with the value percent-encoded |
| `http` `bearer`, `oauth2`, `openIdConnect` | `Authorization: Bearer <secret>`; scopes are not checked and no token is requested |
| `http` `basic` | `Authorization: Basic <base64>`; the secret is `user:password` |
| anything else (`http` `digest`, `mutualTLS`, a scheme the document does not declare) | cannot be sent, so it never satisfies a requirement |

An operation's own `security` replaces the document's. Of its alternatives, the first whose schemes all
have a ref is used, and only its credentials are sent. When an empty requirement (`{}`) allows anonymous
calls, a configured alternative is still preferred. `security: []` marks a public operation: it gets no
scheme credential.

An operation whose requirements the config does not meet still compiles, but every call fails with
`ERR_PRISM_OPENAPI_CREDENTIALS`, naming the schemes, before any request. This also applies to a spec that
configures no credentials at all.

`headers` are raw headers sent with every operation, on top of the scheme credentials: a raw header
replaces a scheme's header of the same name (in any case) and counts as satisfying a scheme that uses it.
A spec that sets `headers` and no `security` manages its credentials by hand, so its requirements are not
checked. Set `"headers": {}` to turn the check off, for example when `baseUrl` is a gateway that adds the
credential itself.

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
- **Parameter styles**: path, query and header arguments are serialized by the parameter's `style` and `explode` (OpenAPI defaults: query `form` with `explode: true`, path and header `simple` with `explode: false`):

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

## Result

The result value is `{ status, headers?, retryAfterMs?, body }`:

```json
{ "status": 201, "headers": { "location": "/v1/items/42", "x-ratelimit-remaining": "17" }, "body": { "id": 42 } }
```

- `headers` holds these response headers when present, with lower-cased names: `location`, `etag`,
  `retry-after`, `ratelimit`, `ratelimit-policy`, `x-ratelimit-limit`, `x-ratelimit-remaining`,
  `x-ratelimit-reset`, plus the first 16 others that the operation's `responses` declare in the document.
  Without any, the field is absent. Every other header stays out of the result.
- The headers this call sent its own credentials in, and headers whose name says cookie or credential, are
  never returned, even when the document declares them. The words are `auth`, `authorization`,
  `authenticate`, `authentication`, `cookie`, `credential`, `jwt`, `password`, `passwd`, `passphrase`,
  `secret`, `session`, `token`, and `key` after `access`, `api`, `auth`, `private` or `subscription`. So
  `x-subject-token` and `x-csrftoken` are left out (and so is a paging `x-next-token`), while
  `x-ratelimit-remaining-tokens` is returned. Only the name is checked: do not declare a header that
  carries a credential under some other name.
- A header value over 256 characters is left out, not cut: a cut secret would no longer be recognized and
  redacted, and a cut `location` is a wrong URL.
- `retryAfterMs` is on every returned 429 and 5xx whose `Retry-After` can be read, whether it was given in
  seconds or as an HTTP date.
- `body` is the parsed JSON, or the text of a non-JSON response.

With `pagination` (`createOpenApiTools` only), the value is `{ status, headers?, pageCount, items }`, with
the last page's headers. When a page is answered with a 429 or a 5xx after any retries, the value is that
response, `{ status, headers?, retryAfterMs?, body }`, plus the `pageCount` and `items` of the pages read
before it, if any.

## Retries

Retries are off by default (`limits.maxRetries: 0`). When enabled, transport failures, 429 and 5xx responses
are retried for `GET`, `HEAD`, and `OPTIONS`. Other requests require a non-empty `Idempotency-Key` header.
The same request and key are reused on each retry.

The wait is the response's `Retry-After` (seconds or an HTTP date) when it has one. Otherwise it starts at
250 ms, doubles each retry, and caps at 4 seconds, or at `limits.maxRetryAfterMs` when that is shorter.
A `Retry-After` longer than `limits.maxRetryAfterMs` (default 30,000) is not waited for: the response goes
to the model at once, with `retryAfterMs`. The call's signal ends a wait. One request waits at most
`maxRetries` times, each at most `maxRetryAfterMs`; with pagination that holds for each page.

## Capabilities

`credentials` — `headers` and `security` refs resolve for the calling tool through the credentials slot. Principal-scoped keyring refs use the caller’s grant, and a ref that does not resolve stops the call before any request is sent. A resolved secret joins
the agent's secret set, so it is redacted from events, notes, logs, errors, and tool results.

## Cost, security, and failure behavior

- Credential values never enter tool schemas, results, prompts, telemetry, or errors. Only an `apiKey` scheme the document puts in the query enters the request URL. The encoded forms a secret is sent in (base64, percent-encoded) and the password of a `basic` secret are redacted from results too. Only refs are accepted in config; a literal fails validation.
- A spec that sets `headers` or `security` without `baseUrl` is skipped with a warning. API calls use the configured base URL and never follow redirects.
- URL specs go through the kernel's DNS-pinned, redirect-free, byte-bounded fetch; the API calls themselves use the pinned `server` origin.
- A path argument is one path segment. A value that is empty, `.` or `..` is refused with `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS`, and a built URL whose path is not the template's path under the server's base path is refused the same way; both checks run before credentials are resolved or any request is sent, so the host's credentials never reach a path the allow-list did not name. A `/` in a value is sent encoded (`%2F`) in its one segment.
- Retries are off by default and never repeat an unsafe request without an idempotency key (see [Retries](#retries)).
- Response headers are untrusted, like the body, and are redacted with it. A `location` can carry a one-time
  or presigned token that the API just issued. Prism has never seen that value, so nothing redacts it.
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
        security: { ApiKeyAuth: "env:PETSTORE_KEY" },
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

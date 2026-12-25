# Credentials and redaction

## What it does

Prism resolves credentials from refs, never from literals, and redacts the values it resolves:

- The **credentials slot** (`AgentConfig.slots.credentials`, a `CredentialResolver`) resolves `env:` and `keyring:` refs. The kernel default is `createEnvRefCredentialResolver()`, which answers `env:NAME` refs from `process.env` (or an env-like object you pass); `@arnilo/prism-extensions/keyring` answers `keyring:` refs.
- Packages resolve through `PackageAPI.credentials.resolve(ref)`. Every secret-bearing package config field is an `x-prism-secret` property, so a literal fails with `literal_secret` at load time.
- `SecretSource` (`@arnilo/prism/provider-kit`): `() => Promise<string | undefined>`, the only credential shape a low-level provider factory, discovery helper, or kit client accepts. `refSource(resolve, ref)` and `optionalRefSource(resolve, ref)` build one from a ref; a literal string does not type-check.
- `redactSecrets()`: replaces known secret string values inside strings, arrays, and plain objects.
- `errorToErrorInfo()`: converts unknown errors into `ErrorInfo` and redacts known secret values from error text.

Every value the slot returns joins the agent's secret set and is redacted from everything the agent raises from then on.

## When to use it

Use refs in package config and the manifest, a `SecretSource` when you call a low-level provider factory yourself, and `redactSecrets()` / `errorToErrorInfo()` in host integration code that handles a credential directly.

Do not use these helpers as a general secret scanner, vault, settings loader, or permission system.

## Inputs / request

```ts
interface CredentialResolver {
  resolve(ref: string, ctx: CredentialContext): Promise<Secret | undefined> | Secret | undefined;
  store?(ref: string, secret: Secret, ctx: CredentialContext): Promise<void> | void;
  delete?(ref: string, ctx: CredentialContext): Promise<void> | void;
}
interface CredentialContext {
  readonly package?: string;      // the package asking, when the kernel knows it
  readonly signal?: AbortSignal;
  readonly sessionId?: string;    // kernel-set: the session of the provider or tool call
  readonly principal?: Principal; // kernel-set: that call's host principal
}
createEnvRefCredentialResolver(env?: Readonly<Record<string, string | undefined>>): CredentialResolver

type SecretSource = () => Promise<string | undefined>; // @arnilo/prism/provider-kit
refSource(resolve: (ref: string, request?: ProviderRequest) => Promise<Secret | undefined>, ref: string): () => Promise<string>
optionalRefSource(resolve: (ref: string, request?: ProviderRequest) => Promise<Secret | undefined>, ref: string): () => Promise<string | undefined>
PackageAPI["credentials"].resolve(ref: string, caller?: CredentialCaller): Promise<Secret | undefined>

redactSecrets<T>(value: T, secrets: readonly (string | undefined)[]): T
errorToErrorInfo(error: unknown, secrets?: readonly (string | undefined)[]): ErrorInfo
```

`secrets` must be the exact values to redact. Undefined and empty values are ignored.

**Who a credential is for.** The kernel supplies `sessionId`, `principal` and `signal` when the
credential call names a live provider request or tool context. `CredentialCaller` is the union of
`ProviderRequest` and `ToolExecutionContext`. Pass it to `credentials.resolve(ref, caller)`,
`credentials.store(ref, secret, caller)` or `credentials.delete(ref, caller)`.

- A package tool passes the context it received unchanged. A copy, including a spread, resolves
  with only `{ package }`. The live context expires when execution settles, times out or is aborted.
- A provider passes the request its `generate` received. Spread copies keep its private token until
  the stream settles. `refSource` and `optionalRefSource` forward it under `createRoutedProvider`.
  The built-in provider forwards its request automatically. A package's `models.client` call
  can supply a session through `generate(..., { session })`.

An omitted, fabricated or expired caller yields only `{ package }` for package credential calls.
The principal comes from `RunOptions.principal` or the agent default. It is opaque and
host-asserted. A resolver can use it to read and rotate one user's OAuth grant. Bind a separate
resolver per tenant when you need tenant isolation.

Two limits apply:

- **Memory workers.** The `@arnilo/prism-memory-system` workers (STM, Rehearsal and LTM extraction, all through `runMemoryWorkerLoop`) call `models.client` without `{ session }`, so a credential they resolve carries `{ package }` only. Passing the session would also charge worker tokens to the run and run the session's model hooks on worker calls, so this stays as it is in 0.14.x.
- **`openai-codex` refresh.** The provider reads its grant with the request and writes the refreshed grant back with the same request, so a resolver that hands out a different grant per principal under one ref sees whose grant each read and write is for. Refreshes are single-flight per grant within a process, not per ref, so two principals never share a refreshed token. Across processes there is no lock: the loser of a refresh race (`refresh_token_reused` / `invalid_grant`) re-reads the record up to four times (250, 500, 1,000, 2,000 ms, abortable) and uses the winner's rotation once it is stored; only then does it ask for a new sign-in.

## Outputs / response / events

- `CredentialResolver.resolve()` returns a `Secret` (`{ type, value, metadata? }`) or `undefined` for a ref it does not know.
- `refSource()` throws `CredentialUnavailableError` (`credential_unavailable`) when the ref resolves to nothing; `optionalRefSource()` returns `undefined`.
- `redactSecrets()` returns the same value shape with known string secrets replaced by `[REDACTED]`.
  - Order: secrets are deduplicated and replaced longest first, so a secret that is a prefix of another (`abcd1234` and `abcd1234wxyz`) never leaves the longer one's tail visible.
  - Short secrets: a secret shorter than 8 characters is replaced only as a whole token, where both neighbors are non-alphanumeric (`[A-Za-z0-9]`) or the string edge. `redactSecrets("banana a", ["a"])` gives `"banana [REDACTED]"`. A secret of 8 characters or more is replaced anywhere, inside words included.
- `errorToErrorInfo()` returns `{ name?, message, code?, cause? }` with known secret values removed from message/cause text.

## Request/response example

```json
{
  "ref": "env:DEMO_API_KEY",
  "resolved": { "type": "api_key", "value": "<host-owned credential value>" },
  "redactedError": { "message": "bad key [REDACTED]" }
}
```

## Implementation example

```ts
import { createEnvRefCredentialResolver, errorToErrorInfo, redactSecrets } from "@arnilo/prism";
import { refSource, type SecretSource } from "@arnilo/prism/provider-kit";

const credentials = createEnvRefCredentialResolver({ DEMO_API_KEY: "fake-demo-key" });
const apiKey: SecretSource = refSource(async (ref) => credentials.resolve(ref, {}), "env:DEMO_API_KEY");

const key = await apiKey();
const message = redactSecrets(`request failed for ${key}`, [key]);
const error = errorToErrorInfo(new Error(`bad credential ${key}`), [key]);

console.log(message);
console.log(error.message);
```

## Extension and configuration notes

- Assign `AgentConfig.slots.credentials` to replace the default resolver, or install `@arnilo/prism-extensions/keyring`, which provides the slot.
- `createAgent()` / `session.run()` never resolve credentials eagerly. Packages resolve at the provider edge, per request, through `PackageAPI.credentials.resolve(ref)`.
- Package config holds refs only: build secret properties with `secretRefProperty()` from `@arnilo/prism/provider-kit`. `refSource()` bridges the ref to the low-level factory's `SecretSource`.
- Keep resolved credential values local to the request path. Do not put them in registries, model configs, messages, provider events, agent events, session entries, compaction summaries, or logs.
- 0.12's `resolveCredentialValue()` and `CredentialValueSource` (which accepted a literal string) are gone; see [Migrating to 0.13](migrate-to-0.13.md).

### Per-principal keyring refs

Set `namespace: "principal"` in host or user keyring configuration to scope `keyring:` reads, writes,
and deletes to the caller's principal. Pass the live tool context or provider request through
`PackageAPI.credentials` for private refs. Use the `shared` names for outside-run logins and
background workers that have no principal. Shared names default to `kilo` and `openai-codex`.
Without a principal, reads of private refs return `undefined` and writes and deletes fail. See
[Per-principal secrets](../packages/extensions/keyring/README.md#per-principal-secrets).

### Remote secrets: Vault, AWS, Google Cloud

The keyring package can read a `keyring:` name from HashiCorp Vault, AWS Secrets Manager or Google Secret
Manager instead of its local store. There is no new ref scheme: a package still asks for `keyring:openai`,
and host or user configuration maps that name.

```jsonc
{ "backend": "none",
  "remote": { "openai": { "backend": "vault", "path": "kv/data/prism/openai", "field": "key" } },
  "backends": { "vault": { "address": "https://vault.example.com:8200", "auth": { "token": "env:VAULT_TOKEN" } } } }
```

- A remote name is read-only (`credential_ref_readonly`) and shared by every principal.
- A failed read answers `undefined` and adds a `warn` status note with the backend, the name and the HTTP
  status or a fixed reason. It never shows a value, a token or the backend's answer.
- A value stays in memory for `remoteCacheMs` (default 5 minutes), so a rotated secret is used after that time.
- Vault login credentials are refs, never literals. AWS and Google credentials come from the cloud
  library's own default chain.

See [Remote secrets](../packages/extensions/keyring/README.md#remote-secrets).

### Subscription OAuth eligibility

A package that refreshes tokens at request time persists the rotated record through
`PackageAPI.credentials.store`/`delete`, gated by the `credentials:write` capability. The kernel refuses
`env:` refs (`CredentialRefNotWritableError`, `credential_ref_unsupported`) and a slot with no write support
(`CredentialStoreUnavailableError`, `credential_store_unavailable`), and adds every written value to the
agent's secret set. See [Packages](packages.md).

First-party subscription OAuth is explicit and host-invoked: OpenAI Codex (`openAICodexAuth`, Sign in with ChatGPT, in [`@arnilo/prism-ai/openai-codex`](../packages/providers/openai-codex/README.md)) keeps the grant in a `keyring:` ref. Hosts own login UI and may use `createOAuthCredentialStoreAdapter()` from `@arnilo/prism-extensions/keyring` for deliberately selected durable storage.

Anthropic and Google provider packages are API-key-only. Do not scrape or import Claude Code/Gemini CLI credential files, setup tokens, environment values, or browser sessions, and do not route a user's Claude.ai/Gemini subscription through Prism. Anthropic states that developers building products must use Claude Console API keys or a supported cloud provider and may not offer Claude.ai login or route Free/Pro/Max credentials ([legal and compliance](https://docs.anthropic.com/en/docs/claude-code/legal-and-compliance)). Gemini CLI states that third-party software using its OAuth to access backend services violates applicable terms; its FAQ names Vertex AI or Google AI Studio API keys as the supported third-party path ([terms](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md), [FAQ](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/faq.md)).

A future provider-local OAuth adapter needs published permission for third-party products, documented authorize/token/refresh endpoints and scopes, PKCE/state where required, abort/expiry/bounded-response/redaction/store-round-trip fixtures, and legal review before registration. Until then, absence is intentional.

## Security and performance notes

- Redaction only removes exact known secret values passed to the helper. It is not a general-purpose secret detector.
- `host.ui` requests: the display text of a package's prompt (`title`, `detail`, `message`, `placeholder`, option `label`) and the kernel's own approval confirm (hook `reason` and argument preview) pass through the agent's redactor, run-resolved secrets included, before a host sees them. Fields the host acts on (`url`, `command`, `env`, `cwd`, `ref`, `value`, option `value`) are not changed.
- Do not pass empty strings as secrets; they are ignored.
- `redactSecrets()` recursively walks arrays and object entries, so avoid using it on huge objects unless needed.
- Cycle and non-JSON value handling: `redactSecrets()` is cycle-safe via an active-path `WeakSet`. Ancestor cycles render `"[Circular]"` at the back-reference instead of throwing; shared diamond references on separate branches stay structured (they are not collapsed to `"[Circular]"`). String object keys and `Map` keys are redacted like values, with deterministic `__2`/`__3`/… suffixes on collisions. `Date` and `RegExp` values are passed through unchanged; `ArrayBuffer` and typed arrays are passed through unchanged; `Map` is normalized to a plain object and `Set` to an array so the output stays JSON-compatible. `errorToErrorInfo()` tolerates a cyclic `error.cause` (rendered via `String()`). Symbols and non-enumerable properties remain outside JSON-shaped redaction.
- Use placeholders in tests and docs. Never commit real tokens.
- Live provider/worker tests are gated behind explicit environment variables and skipped by default: `PRISM_LIVE_PROVIDER_TESTS`, `PRISM_LIVE_COMPACTION_TESTS`, `PRISM_LIVE_OBSERVATIONAL_MEMORY_TESTS`. Default `npm test` is network-free; do not add ungated network calls to default tests.
- Credentials are not eagerly resolved by the core runtime, serialized into provider requests/events/stores, or passed to loops/compaction.
- `refSource()` and the kernel's resolvers do not cache values; a rotated secret is read on the next request. Add caching inside a custom `CredentialResolver` only if a real credential source needs it.


## Related APIs

- [Packages](packages.md): `CredentialResolver`, `CredentialContext`, `Secret`, `OAuthCredentials`, `PackageAPI.credentials`, and `ErrorInfo`.
- [Provider layer](provider-kit.md): `providerError()` uses `errorToErrorInfo()` for redacted provider error events.
- [LLM compaction package](../packages/extensions/compaction/README.md): resolves optional summary-provider credentials per compaction call and redacts exact known values.
- OpenAI-compatible provider: resolves API keys per request and redacts known values from adapter errors.

`createSecretRedactor()` builds a runtime redactor over known values. Core has no persistent secret store and reads environment variables only through the `env:` resolver the credentials slot defaults to. For durable storage, use [`@arnilo/prism-extensions/keyring`](../packages/extensions/keyring/README.md) encrypted-file or keychain backends. See [Security/auth/trust](settings-auth-trust-security.md).

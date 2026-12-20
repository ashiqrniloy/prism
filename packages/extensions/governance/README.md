# @arnilo/prism-extensions/governance

Deny-by-default policy, OPA, approvals, and an audit ledger, as one `tool.call` gate and opt-in `run.input` / `model.request` gates. The moved `packages/prism-core/src/governance/policy` surface (evaluator, OPA adapter, ledger stores, approvals, audit export, canonical JSON) stays available as library exports.

## Install

```bash
prism add @arnilo/prism-extensions/governance
```

```ts
import governance from "@arnilo/prism-extensions/governance";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [
    codingTools({ root }),
    governance({
      default: "deny",
      rules: [{ tools: ["read_file"], outcome: "allow" }],
      audit: { store: "memory" },
    }),
  ],
});
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `default` | `"allow" \| "deny"` | `"deny"` | Outcome when no inline rule matches and OPA is not configured. Host or user scope only. |
| `rules[]` | `{ on?, tools?, effects?, scopes?, models?, principalKinds?, principalIds?, outcome, reason? }[]` | `[]` | First matching rule wins. All present fields must match. `outcome` is `allow` / `deny` / `approval`. `scopes` is enforced against the verified identity even when OPA supplies the outcome. The whole `rules` key is host or user scope only. |
| `rules[].on` | `"tool" \| "run" \| "model"` | `"tool"` | The decision point the rule applies to: `tool.call`, `run.input` (`hooks.runInput`), or `model.request` (`hooks.modelRequest`). A request is matched only by rules of its kind; `default` applies per kind. |
| `rules[].tools` / `effects` / `scopes` | `string[]` | — | Tool fields. A rule with `on: "run"` or `on: "model"` that sets one fails `createAgent` with `config_invalid` at `/rules/<i>/<field>`. |
| `rules[].models` | `string[]` | — | Model ids (exact, `request.model.model`). Only on `on: "model"` rules; elsewhere it fails `createAgent` with `config_invalid`. |
| `rules[].principalKinds` / `principalIds` | `string[]` | — | The session principal's kind / id. Apply to every kind. |
| `identity` | `{ verifier: "oidc" \| "service", service? }` | — | When set, a `run.input` handler verifies the session principal before each run. `verifier` selects the service name (`identity.verifier.oidc` or `identity.verifier`); `service` overrides. Host or user scope only. |
| `opa` | `{ url, path?, headers?, ssrf?, timeoutMs?, policyId?, policyVersion?, cacheMaxEntries?, cacheMaxAgeMs? }` | — | When set, every decision goes through the OPA REST adapter instead of inline rules. Host or user scope only. |
| `opa.headers` | `{ [name]: { ref, prefix? } }` | — | Ref-only headers, resolved through `prism.credentials.resolve` on every decision, so a rotated credential is sent on the next call. A literal value fails validation. An unresolvable ref denies the call with `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE`; the reason names the header and its ref, never a value. Headers ride on the DNS-pinned fetch. |
| `opa.ssrf` | `{ allowedHostnames?, allowedCidrs? }` (each at most 32) | — | The private endpoint the host trusts, such as a sidecar or a cluster-internal service. Without it, a private, loopback, or `.local` endpoint is denied with `ERR_PRISM_OPA_SSRF_DENIED`. `allowedHostnames` is exact, and when set no other host is allowed. A listed loopback host (`127.0.0.1`, `localhost`) is reached over plaintext `http:` and must resolve to loopback; any other host needs `https:`. A hostname whose DNS answer is a private address also needs that range in `allowedCidrs` (every answer is still checked). A metadata name (`metadata.google.internal`, `169.254.169.254`, …) fails `createAgent`. This grants network reach, so it is host or user scope only, like the rest of `opa`. |
| `opa.cacheMaxEntries` | integer ≥ 0 | `1024` | Most OPA decisions kept in the decision cache; past it, the least recently used is dropped. `0` turns the cache off. Only a decision that carries `expiresAt` is cached, keyed by the OPA input document (the actor refs, action, and resource; never arguments). A failure, or a deny the package made for a failure, is never cached. Each hit is still audited, with the evidence ref `opa_cache:hit`. |
| `opa.cacheMaxAgeMs` | integer ≥ 0 | `60000` | Longest a cached decision is served, in ms. A cached decision is never served past its own `expiresAt`, whichever comes first. |
| `audit` | `{ store: "memory" \| "file", path?, required?, export? }` | — | Appends every decision to a `PolicyDecisionStore`. `required` defaults to `true`. Host or user scope only. |
| `hooks.runInput` | `boolean` | `false` | Opt in to a `run.input` gate. The whole `hooks` key is host or user scope only. |
| `hooks.modelRequest` | `boolean` | `false` | Opt in to a `model.request` gate. |
| `require.principal` | `boolean` | `false` | Fail the run when the session has no principal. The whole `require` key is host or user scope only. |
| `require.ownership` | `boolean` | `false` | Fail the run when the session has no identified principal. |
| `tokenKey` | `string` (`env:` \| `keyring:`) | — | Ref-only HMAC-SHA256 key resolved once at setup for `governance.fieldPolicy` tokenization. A literal value or unavailable ref fails setup. Host or user scope only. |

Unknown config keys, a literal OPA header or `tokenKey` value, a metadata name in `opa.ssrf.allowedHostnames`, an unavailable `tokenKey` ref, and `audit.store: "file"` without `audit.path` all fail `createAgent`.

### `identity`

Plan 159 Task 8 moved the identity module here. The host installs an `IdentityVerifier` service and names it in config; governance does not build a verifier and does not fetch JWKS. `run.input` verifies `{ principal, metadata }` once per run and caches the result in `state.agent` until `expiresAt` (one verifier call per run when uncached; an OIDC verifier adds one JWKS fetch per key rotation). A `tool.call` handler re-checks expiry, revocation, and principal continuity, and denies when the matching rule's `scopes` are missing. The verified identity is the `governance.identity` service (`get(sessionId)`), used as the audit actor. Without `identity` configured, none of this is registered. A missing verifier service is `missing_service` at `createAgent`. Denial text carries the frozen `IdentityError.reason` only.

### `require`

Plan 159 Task 7 deleted `createSecureAgent`; its guarantees are explicit `AgentConfig` fields (redactor, trust, validator, limits, ownership, `principal`) plus this config. A package cannot read `AgentConfig`, so the check runs at the run boundary and fails closed with `ERR_PRISM_GOVERNANCE_REQUIREMENT`: a `run.input` transform rejects the run and a `tool.call` decide handler denies. `require.ownership` asserts an identified principal (the session view carries no ownership scope); the full scope check is the readiness report's.

## What it changes

- `describeStorage` classifies a store by declared kind. It reads no contents and no connection strings.
- One `tool.call` decide handler. `deny` becomes `{ deny }` with the policy reason, `approval` becomes `{ ask }` (host confirm or suspension), `allow` registers nothing. No matching rule applies `default`. A throwing handler is a deny.
- Opt-in `run.input` / `model.request` transforms that reject the run or the outgoing request with the policy reason. They are matched only by `on: "run"` / `on: "model"` rules (a `run` rule has no subject field; a `model` rule may set `models`), so with `default: "deny"` a run needs an allowing `on: "run"` rule, and a tool rule never admits or denies a run. Example: `{ default: "deny", hooks: { runInput: true }, rules: [{ on: "run", principalKinds: ["user"], outcome: "allow" }, { effects: ["write"], outcome: "approval" }] }`. `model.request` also gates a package's own model calls (`request.origin`); a call made with no session is evaluated as the placeholder identity, so a deny-by-default policy refuses it.
- Every evaluation is recorded through `evaluateAndAppend` into the configured `PolicyDecisionStore` as its own record, with a fresh UUID as the record id. When `identity` is not configured, `sessionIdentity` projects the kernel-set `SessionContext.ownership` onto the audit actor (falling back to `local/<principal or session id>` only for unscoped agents). A `tool.call` record carries the evidence ref `tool_call:<sessionId>/<callId>` (call ids are unique within a session only), so an auditor groups the records of one call by that ref. The kernel evaluates one call more than once by design: a call rewritten by another package passes a second gate round, and an approved call is gated again when the session resumes. Each of those evaluations is a separate record. An observe handler on `decision.resolved` (and a blocked `tool.completed`) appends a closing `tool_approval` record with the resolved outcome, the tracked session actor (preserved across approvers, tenant-only scope, and restarts when backed by a persistent ledger), `resolvedBy` (the kernel-set `decision.resolved.principal`, when present), and the same evidence ref. A pending approval is forgotten when its call completes with any status.
- Services `governance.policy` (the evaluator), `governance.fieldPolicy` (`{ apply, createAuditRedactor }`, closing over the resolved `tokenKey` when configured without exposing the raw secret), `governance.identity` when `identity` is set (`{ get(sessionId) }`), and, when `audit` is set, `governance.audit` (`{ store, export }`). Also `tool-policy`, a frozen marker `{ package: "@arnilo/prism-extensions/governance" }`, so `@arnilo/prism-tools/coding`'s unsandboxed default gate stops asking before each `shell` command and leaves the decision to the policy (plan 233 Task 3). `approval` provides the same marker; with both loaded, the first one set up holds it and the other skips it.

The audit record holds redacted actor refs, the optional `resolvedBy` principal, the policy id/version, the target, the reason, and evidence refs only. The prepare path rejects payload-like keys, so raw tool arguments never enter the ledger.

### Tenant-wide ledger queries

`PolicyDecisionStore.query` and `exportPolicyDecisions` default to exact owner matching (`scope: "owner"` / omitted), which requires `tenantId` plus `accountId` or `userId` so a per-user query cannot silently widen. An auditor querying every record in a tenant opts in with `scope: "tenant"` alongside `tenantId` (`ledger.query({ tenantId: "acme", scope: "tenant" })`); the host owns authorization for tenant-wide queries.

### Reference stores

The memory and file ledgers and the memory approval store are reference adapters. A host with stricter durability needs replaces them.

- **File ledger** (`createFilePolicyDecisionStore({ path, onWarning? })`, `audit.store: "file"`): single-process. Appends in one process run one at a time; a second process writing the same file is not supported (plan 272 adds database ledgers). The file is created `0600` in a `0700` directory; an existing file readable or writable by group or other gets one `ledger_mode` warning. A torn tail (an unterminated last line that does not parse, left by an interrupted append) is appended to `<path>.torn`, the file is cut back to its last complete line, one `ledger_torn_tail` warning reports the fragment's byte count (never its content), and appends continue. A line that does not parse anywhere else fails the load with `ERR_PRISM_POLICY_LEDGER_CORRUPT` naming the line number. The package passes the warnings to `prism.log.warn`.
- **Ledger queries** (memory and file): records are indexed per owner (`tenantId` + `accountId` + `userId`) in `createdAt`, then `id` order, so an owner query walks only that owner's records and a cursor is found by binary search. A `scope: "tenant"` query merges that tenant's owners.
- **Memory approval store** (`createMemoryApprovalStore`): `decide` applies a decision only if the record is unchanged since the authority's `resolveRoles` returned. When another decision landed first, the call is checked again against the current record, so it fails with `approval revision is stale` (or `not pending`) instead of overwriting. A reject racing an approve is never lost: whichever lands second is refused.

## Audit export

`createAuditExporter({ source, cursorStore, signer, wormSink, siemSink? })` exports the ledger as signed, hash-chained batches. Each `exportNext({ tenantId, maxRecords?, maxBytes? })` reads one page from the host's `AuditPageSource`, writes one batch to the WORM sink, and advances the CAS-versioned cursor only after the sink acknowledges the batch id and digest. Every record of the source is exported exactly once, in order, whatever the budgets:

- When `maxBytes` or `maxRecords` cuts a page, the unexported tail stays held in memory as the next batch's page. The saved cursor keeps the page's own token in `cursor` and the count of its exported items in `pageOffset`; the page's `nextCursor` is saved only when its last item is exported, with `pageOffset: 0`.
- A failed batch replays the held page with the budgets it was built with, so the retry keeps its batch id.
- After a restart mid-page (`pageOffset > 0`), the exporter reads the page's token once more and skips `pageOffset` items. A source that no longer serves that page fails the call with `ERR_PRISM_POLICY_AUDIT_STATE` and the cursor is left unchanged; the exporter never skips silently.

A host `AuditCursorStore` must persist `pageOffset` with the cursor. A cursor loaded without it (written by 0.14.x) is read as `0`.

`verifyAuditBatch({ artifactBytes, publicKey, expectedTenantId, signatureAlgorithm?, previousDigest?, expectedFirstSequence?, expectedLastSequence?, maxRecords?, maxBytes? })` checks one artifact on its own: the canonical bytes, the signature, the tenant, sequence continuity, every record digest, and the chain against `previousDigest`. The signature is checked under `signatureAlgorithm` (default `"sha256"`), never under the hash the artifact names. An artifact whose `signature.algorithm` differs fails with `signature algorithm mismatch`, so a rewritten artifact cannot pick a weaker hash. A host whose signer sets `algorithm` (for example `"sha512"`) passes the same value to the verifier.

## Library exports (plan 159 Task 7)

The governance-adjacent kernel modules moved here and stay available as library exports:

- **Readiness report** — `inspectHostComposition` / `assertHostCompositionReadiness` / `HostCompositionError`, plus `describeStorage` (local; it left the kernel). An inert, bounded, secret-redacting report over an `Agent`/`AgentConfig`: effective tools, credential refs, ownership, storage durability, sandbox containment, governance coverage, and profile readiness (`personal` / `business`). Zero network calls; `assertHostCompositionReadiness` throws on any readiness error.
- **Field policy** — `applyFieldPolicy`, `createProtectedFieldPolicy`, `ALLOW_FIELD_POLICY`, `FIELD_POLICY_LIMITS`, `FieldPolicyError`, and `createAuditFieldRedactor`. The kernel redaction seam no longer takes a field policy (secret redaction stays a separate kernel pass), so the boundary owner applies it directly — `applyFieldPolicy(value, policy, { destination, direction, labelFor, tokenKey })` or `createAuditFieldRedactor(policy, { labelFor, tokenKey })` — or through the `governance.fieldPolicy` service when `governance({ tokenKey: "keyring:governance-token-key" })` resolves the key at setup. `tokenize` computes `HMAC-SHA256(tokenKey, "<path>\0<value>")` truncated to 32 hex characters (`tok_<32 hex>`). A policy that selects `tokenize` without a non-empty host `tokenKey` fails closed with `FieldPolicyError`. Denied/redacted/tokenized fields fail closed; unsupported values and over-budget walks throw instead of stringifying guesses.
- **Field evidence** — `createFieldEvidenceGuardrail`: a `Guardrail<"tool_input">` verifying that each required argument path carries a typed source reference whose revision and normalized value match host evidence. Wire it through `tool.call` with the kernel's `runGuardrailList`:

  ```ts
  const guardrail = createFieldEvidenceGuardrail({ toolName: "submit_invoice", required: ["amount"], evidence });
  hooks.on("tool.call", async (payload, context) => {
    const { terminal } = await runGuardrailList({
      stage: "tool_input",
      guards: [guardrail],
      value: { type: "tool_call", id: payload.callId, name: payload.name, arguments: payload.args },
      context: { sessionId: payload.sessionId, runId: payload.runId, toolName: payload.name, metadata: {}, signal: context.signal },
      emit: (event) => context.emit(event),
      package: "@arnilo/prism-extensions/governance",
    });
    return terminal ? { deny: `field evidence ${String(terminal.metadata?.violation)} for ${payload.name}` } : undefined;
  });
  ```

- **Identity** — `AgentIdentity`, `IdentityVerifier`, `IdentityError`, `assertIdentityActive`, `narrowIdentity`, `assertIdentityMatchesOwnership`, `assertIdentityPropagation`, `ownershipFromIdentity`, and the limit helpers. `Principal` stays a kernel type and is re-exported here.
- **Claim grounding** — `createClaimGroundingGuardrail`: a `model.response` gate for numeric figures that must match a same-run tool result or a host-governed figure (optionally with an `[evidence:<ref>]` citation). `onViolation: "block"` (default) rejects the run; `"flag"` emits a `guardrail.decision` package event. The evidence source and tool-results supplier are host functions, so both are library exports rather than config switches.

## Fail closed

An unreachable OPA endpoint, a timeout, a malformed decision document, or a failed required audit append is a deny, never an allow. An OPA endpoint the SSRF check refuses (the URL or a pinned DNS answer) is a deny with `ERR_PRISM_OPA_SSRF_DENIED: OPA endpoint host is not allowed`, written to the ledger like any other decision. Every OPA failure reason carries its code: `ERR_PRISM_OPA_TIMEOUT`, `ERR_PRISM_OPA_TRANSPORT`, `ERR_PRISM_OPA_RESPONSE_PARSE`, `ERR_PRISM_OPA_RESPONSE_BOUNDS`, `ERR_PRISM_OPA_VERSION_MISMATCH`, `ERR_PRISM_OPA_DECISION_MAPPING`, `ERR_PRISM_OPA_SSRF_DENIED`, `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE`. `modify` is not a supported config outcome and fails closed. A field-evidence or claim-grounding denial never echoes the checked value.

## Performance

Inline rules cost one in-process match per call. OPA costs one HTTP request per decision (plus one credentials resolve per configured header; the credentials slot owns any caching), bounded by `timeoutMs` (default 2000, hard 30000). A decision OPA marks fresh with `expiresAt` is served from a bounded in-memory cache (`opa.cacheMaxEntries`, default 1024) until `expiresAt` or `opa.cacheMaxAgeMs` (default 60000), whichever is earlier: a hit costs one canonical-JSON serialization and a map lookup, with no HTTP request and no credentials resolve. A decision without `expiresAt` is never cached, so staleness is something the policy author opts into. For a cached decision, a policy change in OPA or a revoked OPA credential takes effect at `expiresAt` (or `cacheMaxAgeMs`), not on the next call; set `cacheMaxEntries: 0` to ask OPA every time. With `audit` unset, no store write is made; with `audit` set, one append per decision. A ledger page costs the owner's records, not the whole ledger; a torn tail costs one extra append and one truncate, once. Identity verification is one verifier call per run unless the cached identity is still inside `expiresAt`; an OIDC-backed verifier adds one JWKS fetch per key rotation. With `identity` unset, no verifier call is made.

## Capabilities

`credentials`.

## Example

`examples/governance-deny.ts` runs one network-free demo: `default: "deny"` with a `read_file` allow rule lets `read_file` run, blocks `write_file` with a `hook_denied` result naming the policy, completes the run, and leaves both decisions in the audit ledger.

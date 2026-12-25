# @arnilo/prism-extensions/governance

Deny-by-default policy, OPA, Cedar, approvals, and an audit ledger, as one `tool.call` gate and opt-in `run.input` / `model.request` gates. The moved `packages/prism-core/src/governance/policy` surface (evaluator, OPA and Cedar adapters, ledger stores, approvals, audit export, canonical JSON) stays available as library exports.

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
| `mode` | `"enforce" \| "observe"` | `"enforce"` | `observe` records every decision and enforces none. See [Shadow mode](#shadow-mode). Host or user scope only. |
| `default` | `"allow" \| "deny"` | `"deny"` | Outcome when no inline rule matches and neither OPA nor Cedar is configured. Host or user scope only. |
| `rules[]` | `{ on?, tools?, effects?, scopes?, when?, scopesAny?, groupsAny?, models?, principalKinds?, principalIds?, outcome, approval?, reason?, observe? }[]` | `[]` | First matching rule wins. All present fields must match. `outcome` is `allow` / `deny` / `approval`. `scopes` is enforced against the verified identity even when OPA or Cedar supplies the outcome. The whole `rules` key is host or user scope only. |
| `rules[].on` | `"tool" \| "run" \| "model"` | `"tool"` | The decision point the rule applies to: `tool.call`, `run.input` (`hooks.runInput`), or `model.request` (`hooks.modelRequest`). A request is matched only by rules of its kind; `default` applies per kind. |
| `rules[].when` | `GovernanceArgCondition[]` (1 to 16) | — | Conditions on the call's arguments; all must hold. See [Argument conditions](#argument-conditions). Tool rules only. |
| `rules[].scopesAny` / `groupsAny` | `string[]` (1 to 64) | — | The verified identity holds at least one of these scopes, or is in at least one of these groups. Unlike `scopes`, which is a requirement (missing it is a deny), these decide whether the rule matches. Tool rules only. They need `identity`; without it the rule could never match, so `createAgent` fails with `config_invalid`. |
| `rules[].tools` / `effects` / `scopes` | `string[]` | — | Tool fields. A rule with `on: "run"` or `on: "model"` that sets one (or `when`, `scopesAny`, `groupsAny`) fails `createAgent` with `config_invalid` at `/rules/<i>/<field>`. |
| `rules[].models` | `string[]` | — | Model ids (exact, `request.model.model`). Only on `on: "model"` rules; elsewhere it fails `createAgent` with `config_invalid`. |
| `rules[].principalKinds` / `principalIds` | `string[]` | — | The session principal's kind / id. Apply to every kind. |
| `rules[].approval` | `{ requirements: { role, quorum }[], separateFromRequester?, expiresInMs?, delegationMaxDepth? }` | — | With `outcome: "approval"`: these people must approve the call, and no host answer releases it. See [Quorum approvals](#quorum-approvals). Tool rules only. Needs `identity`; cannot be combined with `opa` or `cedar`. |
| `rules[].observe` | `boolean` | `false` | Record what this rule would decide without enforcing it. See [Shadow mode](#shadow-mode). |
| `identity` | `{ verifier: "oidc" \| "service", service? }` | — | When set, a `run.input` handler verifies the session principal before each run. `verifier` selects the service name (`identity.verifier.oidc` or `identity.verifier`); `service` overrides. Host or user scope only. |
| `opa` | `{ url, path?, input?, headers?, ssrf?, timeoutMs?, policyId?, policyVersion?, cacheMaxEntries?, cacheMaxAgeMs? }` | — | When set, every decision goes through the OPA REST adapter instead of inline rules. Host or user scope only. |
| `opa.input` | `{ effects?, arguments?, groups? }` | — | Extra facts to send to OPA. Absent, the input holds actor refs, the action, and the resource only. See [OPA input](#opa-input). |
| `opa.headers` | `{ [name]: { ref, prefix? } }` | — | Ref-only headers, resolved through `prism.credentials.resolve` on every decision, so a rotated credential is sent on the next call. A literal value fails validation. An unresolvable ref denies the call with `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE`; the reason names the header and its ref, never a value. Headers ride on the DNS-pinned fetch. |
| `opa.ssrf` | `{ allowedHostnames?, allowedCidrs? }` (each at most 32) | — | The private endpoint the host trusts, such as a sidecar or a cluster-internal service. Without it, a private, loopback, or `.local` endpoint is denied with `ERR_PRISM_OPA_SSRF_DENIED`. `allowedHostnames` is exact, and when set no other host is allowed. A listed loopback host (`127.0.0.1`, `localhost`) is reached over plaintext `http:` and must resolve to loopback; any other host needs `https:`. A hostname whose DNS answer is a private address also needs that range in `allowedCidrs` (every answer is still checked). A metadata name (`metadata.google.internal`, `169.254.169.254`, …) fails `createAgent`. This grants network reach, so it is host or user scope only, like the rest of `opa`. |
| `opa.cacheMaxEntries` | integer ≥ 0 | `1024` | Most OPA decisions kept in the decision cache; past it, the least recently used is dropped. `0` turns the cache off. Only a decision that carries `expiresAt` is cached, keyed by the OPA input document (the actor refs, action, and resource, plus the facts `opa.input` lists). A failure, or a deny the package made for a failure, is never cached. Each hit is still audited, with the evidence ref `opa_cache:hit`. |
| `opa.cacheMaxAgeMs` | integer ≥ 0 | `60000` | Longest a cached decision is served, in ms. A cached decision is never served past its own `expiresAt`, whichever comes first. |
| `cedar` | `{ policiesPath? \| policies?, schemaPath?, entitiesPath?, input?, policyId?, policyVersion? }` | — | When set, every decision is made by Cedar policies in this process instead of inline rules. See [Cedar](#cedar). Cannot be combined with `opa`. Host or user scope only. |
| `audit` | `{ store: "memory" \| "file" \| "service", path?, service?, required?, export? }` | — | Appends every decision to a `PolicyDecisionStore`. `required` defaults to `true`. `export.pageSize` (1 to 500, default 100) is the page size of `governance.audit`'s `export()` and `exporter()`; with `store: "service"` it is at most 100. `store: "service"` uses a ledger another package provides, by default the `governance.ledger` service; see [Database ledger](#database-ledger). Host or user scope only. |
| `hooks.runInput` | `boolean` | `false` | Opt in to a `run.input` gate. The whole `hooks` key is host or user scope only. |
| `hooks.modelRequest` | `boolean` | `false` | Opt in to a `model.request` gate. |
| `require.principal` | `boolean` | `false` | Fail the run when the session has no principal. The whole `require` key is host or user scope only. |
| `require.ownership` | `boolean` | `false` | Fail the run when the session has no identified principal. |
| `budgets` | `GovernanceBudget[]` | `[]` | Spend and run caps per tenant, account or user. See [Budgets](#budgets). Host or user scope only. |
| `budgetStore` | `"memory" \| "service"` | — | Where budgets count. `"service"` needs the `governance.budgets` service. Omitted: that service when a package listed before governance provides it, else this agent's memory. Host or user scope only. |
| `tokenKey` | `string` (`env:` \| `keyring:`) | — | Ref-only HMAC-SHA256 key resolved once at setup for `governance.fieldPolicy` tokenization. A literal value or unavailable ref fails setup. Host or user scope only. |

Unknown config keys, a literal OPA header or `tokenKey` value, a metadata name in `opa.ssrf.allowedHostnames`, an unavailable `tokenKey` ref, `audit.store: "file"` without `audit.path`, `audit.store: "service"` or `budgetStore: "service"` without that service, and a budget that cannot work as written (see [Budgets](#budgets)) all fail `createAgent`.

### Argument conditions

A condition is a JSON Pointer (RFC 6901, at most 256 characters) into the tool call's arguments and exactly one matcher:

| Matcher | Matches when the argument |
| --- | --- |
| `equals` | is this JSON value. Object key order does not matter. |
| `in` | is one of these JSON values (at most 64). |
| `prefix` | is a string that starts with this text. |
| `glob` | is a `/`-separated path that fits the pattern. `*` stays inside one segment. `**` must be a whole segment and matches any number of segments (at least one when it ends the pattern, so `docs/**` does not match `docs`). Every other character is literal, including `?`, `[`, and `{`. |
| `shellCommandPrefix` | is a command whose first whitespace-separated tokens are these. `git status` covers `git status --short`, not `git statusx`. |
| `exists` | is present (`true`) or absent (`false`). `null` is present. |

```jsonc
{ "default": "deny",
  "identity": { "verifier": "oidc" },
  "rules": [
    { "tools": ["shell"], "when": [{ "arg": "/command", "shellCommandPrefix": "git status" }], "outcome": "allow" },
    { "tools": ["write_file"], "when": [{ "arg": "/path", "glob": "docs/**" }], "groupsAny": ["writers"], "outcome": "allow" }
  ] }
```

**Put `deny` rules first.** The first match wins, and a value that cannot be judged matches an `approval` rule as well as a `deny` rule.

**Write allow-lists.** Argument conditions are reliable on `allow` rules under `default: "deny"`: what the rule does not describe is denied. A `deny` or `approval` rule keyed on an argument's text can be evaded by another spelling of the same thing (`git -C . push`, `"git" push`, `./secrets/key` for `secrets/key`). Use such a rule as an extra check. Keeping a tool inside a directory or away from a program is the job of the tool's roots and sandbox. An allowed prefix also allows every flag after it, so pick commands that are safe with any arguments.

**Values a matcher cannot judge.** Some values are present, but their text does not show what the tool will do:

- for `shellCommandPrefix`, a command that contains `;`, `&`, `|`, a backtick, `$`, `(`, `)`, `<`, `>`, or a line break
- for `glob`, a path with a `..` segment, a backslash, or a NUL, or longer than 4,096 characters
- for `prefix`, `glob`, and `shellCommandPrefix`, a value that is not a string

Such a value never satisfies the condition of an `allow` rule, and always satisfies it on a `deny` or `approval` rule. So with `{ "shellCommandPrefix": "git push", "outcome": "approval" }`, the command `git status && git push` asks for approval, and so does `git status && ls`. For a rule's required `scopes`, such a value adds that rule's scopes and the search goes on to the next rule, so chaining commands never avoids a requirement.

**A missing argument is different.** When the pointer finds nothing, every matcher except `exists: false` fails, whatever the outcome. A `deny` or `approval` rule on `/command` therefore does not apply to a call that has no `command`, and the next rules or `default` decide. If a tool accepts the same thing under two names, or treats a missing argument as something risky, add a rule for that (`"exists": false`).

A pointer that does not start with `/`, no matcher or more than one, a `glob` with `..`, and a `shellCommandPrefix` with an operator each fail `createAgent` with `config_invalid` at `/rules/<i>/when/<n>`. Arguments are read in process only: no ledger record, event, or status note that governance writes carries them.

### OPA input

`opa.input` adds facts to the `input` document. Nothing is added unless it is listed:

- `effects: true` adds `input.effects`, the call's declared effects.
- `arguments: ["/command", "/path"]` (at most 32 JSON Pointers) adds `input.arguments`, an object keyed by the pointer as written. A pointer that finds nothing is left out, so a policy that denies on an argument should also decide what an absent one means.
- `groups: true` adds `input.identity.groups`, the verified identity's groups, or `[]` when it has none or no `identity` is configured.

```jsonc
{ "opa": { "url": "https://opa.internal:8181", "path": "v1/data/prism/decision", "input": { "effects": true, "arguments": ["/command", "/path"] } } }
// input: { "action": "shell", "resource": …, "identity": …, "effects": ["execute"], "arguments": { "/command": "git status" } }
```

In Rego: `startswith(input.arguments["/command"], "git status")`. A run or model request has no effects and no arguments, so both keys are absent there.

The listed argument values leave the process to the OPA endpoint and may appear in its decision log. With the decision cache on, they also stay in memory as part of the cache key, for up to `cacheMaxAgeMs`. A `reason` your policy returns is written to the ledger, so do not put argument values in it. An input larger than 16 KiB is not sent: the call is denied with `ERR_PRISM_OPA_RESPONSE_BOUNDS` (the code covers both directions) and recorded.

`createOpaPolicyEvaluator` takes the same `input` option. It cannot be combined with `mapInput`, whose result still may not hold an `arguments` key.

### Cedar

`cedar` evaluates [Cedar](https://www.cedarpolicy.com) policies in process, with no request. It needs one optional peer:

```bash
bun add @cedar-policy/cedar-wasm
```

```cedar
@id("read") permit(principal, action == Prism::Action::"tool:read_file", resource);
@id("leads-deploy") @outcome("approval")
permit(principal, action == Prism::Action::"tool:deploy", resource) when { principal.groups.contains("leads") };
@id("shell") permit(principal, action == Prism::Action::"tool:shell", resource);
@id("no-sudo") forbid(principal, action == Prism::Action::"tool:shell", resource)
  when { context.arguments has "/command" && context.arguments["/command"] like "*sudo*" };
```

```ts
governance({ cedar: { policiesPath: "/etc/prism/policy.cedar", input: { arguments: ["/command"] } } });
```

What a policy sees:

| Cedar | Value |
| --- | --- |
| `principal` | `Prism::Principal::"<kind>:<id>"` with `tenantId`, `scopes`, and `groups`. `scopes` and `groups` are empty unless `identity` verified them. |
| `action` | `Prism::Action::"tool:<name>"`, `"run.input"`, or `"model.request"` |
| `resource` | `Prism::Tool::"<name>"`, `Prism::Run::"<run id>"`, or `Prism::Model::"<model id>"` |
| `context.effects` | The call's declared effects, as a set. Empty for a run or model request. |
| `context.arguments` | The arguments listed in `cedar.input.arguments`, keyed by the pointer as written: `context.arguments["/command"]`. A pointer that finds nothing is left out. |

Outcomes:

- A matching `forbid`, or no matching `permit`, denies.
- A matching `permit` allows. If any matching `permit` has `@outcome("approval")`, the call asks for approval instead.
- With `@requirements("lead:2, security:1")` beside `@outcome("approval")`, the call is held until two leads and one person from security approve. When several such permits match, the highest quorum per role applies. See [Quorum approvals](#quorum-approvals).
- The reason names up to six deciding policies by their `@id`, or `policy<n>` in file order when there is none. The ledger record also has them as `cedar_policy:<id>` evidence refs.

**Failures deny.** Cedar skips a policy that fails, even a `forbid`, and lets the others decide. Governance does not: when any policy fails, the call is denied with `ERR_PRISM_CEDAR_EVALUATION` and the ids of the policies that failed. Reading an argument the call does not have is such a failure, so guard it with `has`, as above. One unguarded `permit` can deny every call in its scope. An argument that Cedar cannot hold also denies the call, and the reason names its pointer, never its value: `null`, a fraction, an integer beyond ±(2^53 − 1), nesting deeper than 32, or an object with a key `__entity`, `__extn`, or `__expr`. A listed argument that is an array arrives as a Cedar set, without order or duplicates.

**Mistakes fail `createAgent`** with `config_invalid` at `/cedar`. The message carries `ERR_PRISM_CEDAR_POLICY` with the policy id and, for a syntax error, the line. This covers:

- invalid policies, an empty policy set, a repeated `@id`, and templates
- a policy that reads an argument that `cedar.input.arguments` does not list, or any other part of `context` that is never there. In Cedar such a read is only false, so a `forbid` would silently never apply
- a policy that reads an attribute of `principal` other than `tenantId`, `scopes`, and `groups`, a tag of `principal`, or, without static entities, any attribute or tag of `resource`, for the same reason
- an `@outcome` other than `"approval"`, or on a `forbid`
- a `@requirements` that is malformed, has no `@outcome("approval")` beside it, or is used without `identity`
- a static entity of type `Prism::Principal`, because each call supplies its own
- a missing `@cedar-policy/cedar-wasm`

An annotation with any other name is ignored, so check the spelling of `@outcome` and `@requirements`.

`schemaPath` is a Cedar schema, as Cedar schema text or JSON. It is worth having: policies are checked against it at load, which finds a misspelled action or attribute. Every call is then checked too, so a tool the schema does not declare, or an argument of another type, is denied. `entitiesPath` is a JSON array of static Cedar entities, for example to put tools into groups. All paths must be absolute, because a relative one would be read from the project the agent works in. Files are read once, at `createAgent`, at most 1 MiB each.

With `cedar` set, inline `rules` decide nothing except their `scopes` and `observe` rules, as with `opa`. The library form is `await createCedarPolicyEvaluator({ policies | policiesPath, schema?, entities?, input?, policyId?, policyVersion? })`. It uses `request.context.scopes` when the caller sets it, else the scopes of `request.identity`.

Do not mark the governance package entry `optional`. An optional package that fails to load is skipped, and calls then run with no policy at all.

### Quorum approvals

A plain `approval` outcome is answered by one yes from whoever uses the host. With `approval` on the rule, the call waits for people you name by role, and nobody else can release it:

```ts
governance({
  identity: { verifier: "oidc" },
  audit: { store: "file", path: "/var/lib/prism/audit.jsonl" },
  rules: [{ tools: ["deploy"], outcome: "approval", approval: { requirements: [{ role: "lead", quorum: 2 }] } }],
});
```

| `approval` field | Default | Meaning |
| --- | --- | --- |
| `requirements` | required | 1 to 100 roles, each once, with the number of different people (1 to 100) who must approve in it. Two principals of one user are one person, and so are an agent without a user and its sponsor, and a principal and the one that delegated to it (`delegatedFrom`). One person who holds several of the roles may vote once in each. |
| `separateFromRequester` | `true` | The requester cannot approve. The user and the sponsor of the requesting agent count as the requester, and so does another agent that acts for that user, that the requester sponsors, or that the requester delegated to. |
| `expiresInMs` | 24 hours | How long the request stays open. An approval that is not used by then no longer counts. |
| `delegationMaxDepth` | `0` | Longest delegation chain an approver may act through (at most 8). |

**Services.** The host's packages connect the people:

| Service | Who provides it | What it is |
| --- | --- | --- |
| `governance.approval-authority` | the host, required, set up before governance | An `ApprovalAuthority`: `{ policyRevision, resolveRoles(identity, request) }` says which roles a person holds. Without it `createAgent` fails with `missing_service`. |
| `governance.approval-store` | the host, optional | An `ApprovalStore`. Without it, requests are kept in memory and are lost when the process ends. |
| `governance.approvals` | governance | `pending({ tenantId, sessionId? })`, `decide({ tenantId, requestId, role, decision, reason?, approver })`, and `revoke({ tenantId, requestId, approver, reason? })`. Present only when a rule or Cedar policy asks for a quorum. |

**Flow.**

1. The call is [held](../../../docs/hooks.md#holding-a-call): the run suspends with a pending decision whose `heldBy` names governance, and governance opens an approval request.
2. Show each approver the pending decision's arguments next to the request. They belong together when `request.subject.callId === pending.toolCallId` and `request.action.digest === pending.scope.argumentsHash`.
3. Record each vote with `decide`. One `reject` settles the request. When a vote or a revocation settles it, governance sends the package event `governance.approval.settled` with `{ requestId, toolCallId, sessionId, runId, status }`.
4. Resume the session with `allow_once` for the held call. That is a check, not an approval: an approved call runs, a rejected, revoked, or expired one is denied, and one that still needs votes suspends again. Give `allow_once` only where `heldBy` names governance. A run can wait on several decisions at once, and each of the others needs its own answer from a person. When another package also asks about the held call, that question comes after the approval, so the run can suspend once more.

```ts
const approvals = prism.services.require<GovernanceApprovalsService>("governance.approvals");
const [request] = await approvals.pending({ tenantId: "acme", sessionId });
const { status } = await approvals.decide({
  tenantId: "acme",
  requestId: request.id,
  role: "lead",
  decision: "approve",
  approver: { metadata: { bearer } },
});
if (status !== "pending") await resume(session); // allow_once for the held call, a real answer for every other pending decision
```

`governance.approval.settled` is sent outside a run, so it reaches hooks (`prism.hooks.on("package.event", …)`) and not `session.subscribe()`. The status `decide` returns is the simplest signal.

**Who the approver is.** `approver.metadata` goes to the configured `IdentityVerifier`, and nothing else does, so the verifier must identify the person from it alone, for example from a bearer token. It must not accept a name the caller could make up. The verified identity must belong to the request's tenant and hold the role. `pending` checks nobody: the host decides who may list a tenant's requests. Only the requester, or someone who holds one of the required roles, may `revoke`. The role is checked when the person votes: a vote still counts if they lose the role before the call runs.

**What was approved.** An approval covers one call with exactly the arguments the approvers saw, and is used up just before the tool runs. It stops counting when any of these is no longer the same:

- The arguments. If they change after the approval, the call is denied with `ERR_PRISM_POLICY_DIGEST_MISMATCH`. If they change before it, a new request is opened. While the requester may not approve, only the requester can change them: when someone else resumes with other arguments, the call is denied, because they could otherwise approve arguments they chose themselves. An argument that holds a known secret is stored redacted while the call waits, so it changes too.
- The rule's `requirements`, `separateFromRequester`, or `delegationMaxDepth`, or the authority's `policyRevision`. A new request is opened, without the earlier votes. Votes on a request from an older `policyRevision` fail; resume the session once to replace it.

**The ledger.** With `audit`, the record that closes the call has the evidence refs `args_sha256:<digest>`, `approval:<request id>`, and `approver:<kind>:<id>` for each approver (`rejected_by:<kind>:<id>` for a rejection, `revoked_by:<kind>:<id>` for a revocation). A record holds 16 refs, so past 13 votes read the rest from the approval store. The digest is an unsalted hash: someone who can guess the arguments can check the guess.

**Restarts.** To let a new process pick up a held call, use a durable session store and a durable `governance.approval-store`. The store must return `subject` unchanged and use the same authority; otherwise every quorum call is denied, with a `warn` status note. A call is never run twice: if the process stops after the approval was used, the next attempt needs a new one. The hook that uses approvals up is part of the agent's fingerprint, so a held call cannot be resumed after you remove the last quorum rule or switch to `mode: "observe"`. Settle held calls first, or start the task again.

**Limits to know.**

- A request whose run was abandoned stays in `pending` until it expires. A call that is rejected or denied withdraws its own request, and so does a call that ran because another package rewrote it into one that needs no quorum.
- For a delegated child, `sessionId` is the child session's id.
- For a tool that an external agent runs itself, governance uses the approval up when it lets the agent go ahead, because Prism does not see the tool run. After a resume, that covers one call with the same call id, tool, and arguments. It recognizes such a call by `origin.executedBy === "external"`. A driver must not set that on tools that Prism executes: their approval would be used up too early and the call refused.
- `outcome: "approval"` without `approval` is unchanged: one host answer decides.

### Shadow mode

Shadow mode answers "what would this policy have done?" before the policy can stop anyone.

**The whole package**, with `mode: "observe"`. Every decision is made and recorded as usual, with `enforced: false` on the record, and no call, run, or model request is denied or held for approval. A missing rule scope is recorded too. Some things still refuse, because they are not policy: a failed or expired `identity`, and an unmet `require`. A policy engine or ledger failure never changes a call; `audit.required` does not apply. `createAgent` records a `warn` status note, so `agent.inspect()` shows that the instance only observes, and `inspectHostComposition` reports it as a readiness warning. The `tool-policy` marker is not provided, so the coding package keeps asking before unsandboxed `shell` commands.

**One rule**, with `observe: true`:

```jsonc
{ "rules": [
    { "tools": ["deploy"], "outcome": "approval" },
    { "tools": ["deploy"], "when": [{ "arg": "/env", "equals": "prod" }], "outcome": "deny", "observe": true } ] }
```

An observe rule is skipped when the outcome is chosen, and its `scopes` are not required. The first observe rule that matches gets a second ledger record with `enforced: false`, whatever its place in the list, and also when OPA or Cedar decides. When you make the rule real, its place matters again: the first match wins. The second record has these evidence refs:

- `tool_call:<sessionId>/<callId>`, as on every tool record
- `shadow_of:<id of the record it stands beside>`
- `shadow_rule:/rules/<index>`

**Without `audit`**, each shadow decision is a `package.event` named `governance.shadow` instead, with `{ tool, enforced, wouldBe, rule? }`. `enforced` is the outcome that applied (`"allow"` under `mode: "observe"`). A run or model request has the key `run` or `model` in place of `tool`.

A ledger reader or export sink that counts denials must check `enforced`: absent means enforced. The `governance.policy` service still returns the real outcome in observe mode, so a package that calls it decides for itself. Each matching observe rule costs one more ledger write per call and no extra OPA or Cedar evaluation. An observed quorum rule opens no approval request.

### Budgets

A budget caps what one tenant, account or user may spend or run in one window, over all sessions of the agent and all models.

```ts
governance({
  default: "allow",
  budgets: [
    { id: "tenant-daily", scope: "tenant", window: "day", maxCost: { amount: 50, currency: "USD" } },
    { id: "user-hourly", scope: "user", window: "hour", maxTotalTokens: 2_000_000, maxRuns: 60 },
  ],
});
```

| Field | Description |
| --- | --- |
| `id` | 1 to 128 characters, unique in the list. Part of the stored key: a new id starts a new count. |
| `scope` | Who shares one counter: `tenant`, `account` or `user`. Accounts and users are counted inside their tenant, so user `u1` of two tenants has two counters. |
| `window` | `hour`, `day` or `month` in UTC, or `{ ms }` for a fixed length counted from the epoch. Each window starts at zero. |
| `maxCost` | `{ amount, currency }`. The currency must equal the one the model is priced in; nothing is converted. |
| `maxTotalTokens` | Input plus output tokens. |
| `maxRuns` | New runs. A steer, a resume, and a child run that reports to its running parent (`chargeTo`) do not count. |
| `unpriced` | With `maxCost`: what a model call without a price does. See below. |
| `appliesTo.tenants` | Only these tenant ids. |
| `appliesTo.models` | Only these models, each written `provider/model`. Cannot be combined with `maxRuns`. |

At least one of `maxCost`, `maxTotalTokens` and `maxRuns` is required. Budgets do not depend on `hooks` or `rules`.

**Who is charged.** The session's ownership (`agent.session({ id, ownership })`), completed with the ids of the verified `identity` when the two do not contradict each other, else that identity. An identity that expires during a run still names whose run it is. With scope `account` or `user`, callers of one tenant without that id share one counter, and a status note says so. A session with neither, and a package's model call made without a session, is charged to one shared counter, shown here as `-`. Budgets need ownership to mean anything: without it, everybody shares that counter. Limit a budget with `appliesTo.tenants` to keep `-` out of it.

**When a budget is spent**, the next model request is refused before it is sent, and so is a package's own model call. The run fails with the code `ERR_PRISM_HOOK_REJECTED` and a message that contains `ERR_PRISM_GOVERNANCE_BUDGET: budget tenant-daily is spent until 2026-12-25T00:00:00.000Z`. Match on that text (`GOVERNANCE_BUDGET_CODE`). It never says how much was spent. With `audit`, each refusal is one record with `policyId: "governance.budgets"` and the reason `budget:<id>`.

**A budget stops the next request; it does not cap the one in flight.** Nothing is reserved, so a budget can be passed by the cost of every request admitted before the first of them is charged: parallel sessions, child sessions, other processes, and the retries and router fallbacks of an admitted turn. In one session without side calls that is one turn. Set `limits.maxCost`, `limits.maxOutputTokens` or `sessionLimits` to bound a single run. `maxRuns` is exact when the store's `add` is atomic. It counts new runs, not steers or resumes. A child run started with `chargeTo` while its parent runs (a delegated subagent) is part of the parent's run. Every other run counts, also one in a session that only names a `parent`, such as a scheduled run.

**What is charged.** Every turn, package model call and decision call, also in child sessions and in failed runs, at the price the kernel gives it (see [Pricing](../../../docs/models.md#pricing)). `appliesTo.models` matches the requested model; after a router fallback the price is that of the model that answered. Not charged:

- an external agent (driver) session: no event reports its spend per call, so only `maxRuns` applies to it
- decision calls are charged but not refused, because no hook runs before them
- attempts a router made on a model that failed, embeddings, and vendor fees that are not in token usage, such as web searches

**A call without a price.** With `unpriced: "fail"` (default), one finished call without a price in the budget's currency denies all further requests of that tenant, account or user **until the window ends**. For a `month` window that can be weeks. With `"warn"` only its tokens count. Both write one status note per model. Use `"warn"`, or give the model a `cost` or the agent a `costCatalog`, before you put a `month` budget on a model without a price. A model with a price of 0 is priced. A failed or stopped call with only estimated usage adds tokens and never blocks.

**Where it counts.** By default in the memory of this agent, and a status note says so: a reload or restart starts at zero, and two agents or processes count apart. To share budgets, provide the `governance.budgets` service from a package listed **before** governance, and set `budgetStore: "service"` so that a missing or misplaced store fails `createAgent`:

```ts
const store = createMemoryGovernanceBudgetStore(); // one process; use your database for several
const sharedBudgets = definePackage({
  name: "budget-store",
  version: "1.0.0",
  requires: { api: 2 },
  setup: (prism) => prism.services.provide(GOVERNANCE_BUDGETS_SERVICE, store),
});
createAgent({ model, packages: [sharedBudgets, governance({ budgets, budgetStore: "service" })] });
```

A `GovernanceBudgetStore` has two methods: `get(key)`, and `add(key, delta, { window })`, which adds in one atomic step and returns the counters after it. Keys hold the owner ids in plain text. Prism ships no SQL store for budgets yet. Test your own with `await governanceBudgetStoreConformance(() => store)`, against the real database.

When the store fails or does not answer within 5 seconds, requests are denied (`budget <id> cannot be checked`), except under `mode: "observe"`. A run that is aborted meanwhile ends after that wait at the latest. A charge the store did not take is kept in memory and tried again before the next request of the same tenant, and once more by `agent.reload()` and `agent.dispose()`, which wait at most 5 seconds for it. It is lost when that fails too (a status note says so) or when the process stops first. If the store saved an `add` but reported a failure or answered too late, that charge counts twice.

Under `mode: "observe"` budgets are charged and refusals are recorded with `enforced: false`, but no run or request is refused.

Use the [model router](../model-router/README.md)'s budgets to cap one model per principal, with a reservation per call. Use governance budgets for a tenant's total over all models, routed or not.

Turning budgets on or off changes the agent's hooks, so a run that was suspended before the change does not resume after it.

### `identity`

Plan 159 Task 8 moved the identity module here. The host installs an `IdentityVerifier` service and names it in config; governance does not build a verifier and does not fetch JWKS. `run.input` verifies `{ principal, metadata }` once per run and caches the result in `state.agent` until `expiresAt` (one verifier call per run when uncached; an OIDC verifier adds one JWKS fetch per key rotation). A `tool.call` handler re-checks expiry, revocation, and principal continuity, and denies when the matching rule's `scopes` are missing. The verified identity is the `governance.identity` service (`get(sessionId)`), used as the audit actor. Without `identity` configured, none of this is registered. A missing verifier service is `missing_service` at `createAgent`. Denial text carries the frozen `IdentityError.reason` only.

A verifier may set `groups` on the identity it returns, from the identity provider's claims. It is bounded like `scopes` (64 entries of at most 128 bytes) and may be empty. `narrowIdentity` does not pass groups on: a delegated identity has only the groups named in its `groups` option, each of which the parent must hold, so a rule with `groupsAny` (a `deny` rule too) does not match a delegate that lists none. `assertIdentityPropagation` refuses a child with a group its parent lacks.

### `require`

Plan 159 Task 7 deleted `createSecureAgent`; its guarantees are explicit `AgentConfig` fields (redactor, trust, validator, limits, ownership, `principal`) plus this config. A package cannot read `AgentConfig`, so the check runs at the run boundary and fails closed with `ERR_PRISM_GOVERNANCE_REQUIREMENT`: a `run.input` transform rejects the run and a `tool.call` decide handler denies. `require.ownership` asserts an identified principal (the session view carries no ownership scope); the full scope check is the readiness report's.

## What it changes

- `describeStorage` classifies a store by declared kind. It reads no contents and no connection strings.
- One `tool.call` decide handler. `deny` becomes `{ deny }` with the policy reason, `approval` becomes `{ ask }` (host confirm or suspension), or `{ hold }` when it needs a quorum, `allow` registers nothing. No matching rule applies `default`. A throwing handler is a deny. Under `mode: "observe"` it returns nothing for all of these.
- One `tool.execute` wrapper, only when a rule or Cedar policy asks for a quorum. It uses the approval up right before the tool runs, or refuses the call.
- Opt-in `run.input` / `model.request` transforms that reject the run or the outgoing request with the policy reason. They are matched only by `on: "run"` / `on: "model"` rules (a `run` rule has no subject field; a `model` rule may set `models`), so with `default: "deny"` a run needs an allowing `on: "run"` rule, and a tool rule never admits or denies a run. Example: `{ default: "deny", hooks: { runInput: true }, rules: [{ on: "run", principalKinds: ["user"], outcome: "allow" }, { effects: ["write"], outcome: "approval" }] }`. `model.request` also gates a package's own model calls (`request.origin`); a call made with no session is evaluated as the placeholder identity, so a deny-by-default policy refuses it.
- With `budgets`: a last `model.request` transform that refuses a spent budget, observe handlers on `turn.completed` and `package.event` that charge it, and, for `maxRuns`, a last `run.input` transform and observe handlers on the run events. See [Budgets](#budgets).
- Every evaluation is recorded through `evaluateAndAppend` into the configured `PolicyDecisionStore` as its own record, with a fresh UUID as the record id. When `identity` is not configured, `sessionIdentity` projects the kernel-set `SessionContext.ownership` onto the audit actor (falling back to `local/<principal or session id>` only for unscoped agents). A `tool.call` record carries the evidence ref `tool_call:<sessionId>/<callId>` (call ids are unique within a session only), so an auditor groups the records of one call by that ref. The kernel evaluates one call more than once by design: a call rewritten by another package passes a second gate round, and an approved call is gated again when the session resumes. Each of those evaluations is a separate record. An observe handler on `decision.resolved` (and a blocked `tool.completed`) appends a closing `tool_approval` record with the resolved outcome, the tracked session actor (preserved across approvers, tenant-only scope, and restarts when backed by a persistent ledger), `resolvedBy` (the kernel-set `decision.resolved.principal`, when present), and the same evidence ref. The `approval` evaluation record and the closing record also carry `args_sha256:<digest>`, the digest of the arguments that were asked about (the same value as `PendingDecision.scope.argumentsHash`), and an allowing close carries `approver:<kind>:<id>` from `decision.resolved.principal`. An answer to a call held for a quorum does not close it. A pending approval is forgotten when its call completes with any status.
- Services `governance.policy` (the evaluator), `governance.fieldPolicy` (`{ apply, createAuditRedactor }`, closing over the resolved `tokenKey` when configured without exposing the raw secret), `governance.identity` when `identity` is set (`{ get(sessionId) }`), and, when `audit` is set, `governance.audit` (`{ store, export, exporter }`, see [Audit export](#audit-export)). Also, except under `mode: "observe"`, `tool-policy`, a frozen marker `{ package: "@arnilo/prism-extensions/governance" }`, so `@arnilo/prism-tools/coding`'s unsandboxed default gate stops asking before each `shell` command and leaves the decision to the policy (plan 233 Task 3). `approval` provides the same marker; with both loaded, the first one set up holds it and the other skips it. `governance.approvals` is provided when a policy asks for a quorum; see [Quorum approvals](#quorum-approvals) for it and the two services it uses.

The audit record holds redacted actor refs, the optional `resolvedBy` principal, `enforced: false` on a shadow decision, the policy id/version, the target, the reason, and evidence refs only. The prepare path rejects payload-like keys, so raw tool arguments never enter the ledger.

### Tenant-wide ledger queries

`PolicyDecisionStore.query` and `exportPolicyDecisions` default to exact owner matching (`scope: "owner"` / omitted), which requires `tenantId` plus `accountId` or `userId` so a per-user query cannot silently widen. An auditor querying every record in a tenant opts in with `scope: "tenant"` alongside `tenantId` (`ledger.query({ tenantId: "acme", scope: "tenant" })`); the host owns authorization for tenant-wide queries. Records come sorted by `createdAt`, then `id`. With `scope: "tenant"`, `orderBy: "append"` returns them in the order they were written, which is the order of the hash chain; a cursor is then a place in that order.

### Ledger integrity

The memory and file ledgers chain every record at append, one chain per tenant. The store adds three fields, and the caller cannot set them:

| Field | Value |
| --- | --- |
| `sequence` | 1, 2, 3, … for each tenant |
| `previousDigest` | `digest` of the tenant's previous record; 64 zeros for the first |
| `digest` | SHA-256 of the canonical JSON of the record without `digest` |

The file ledger checks every chain when a store first uses the file, so at the first append or query after a start. On a break, that call fails with `ERR_PRISM_POLICY_LEDGER_TAMPERED`, which names the line, the sequence and the rule, never the record. Nothing is written, so with `audit.required` (the default) governance then denies every call.

Check a ledger yourself with `verifyPolicyLedger`. It takes one tenant's complete records in append order:

```ts
const records: PolicyDecisionRecord[] = [];
let cursor: string | undefined;
do {
  const page = await ledger.query({ tenantId: "acme", scope: "tenant", orderBy: "append", ...(cursor ? { cursor } : {}) });
  records.push(...page.items);
  cursor = page.nextCursor;
} while (cursor);
const result = verifyPolicyLedger({ records, tenantId: "acme" });
// { ok: false, checked: 16, unchained: 0, tail: …, firstBreak: { sequence: 17, rule: "digest" } }
```

`checked` counts the records that passed. `tail` is `{ sequence, digest }` of the last one; pass it as `from` to check only the records that follow, for example page by page.

| Rule | The record |
| --- | --- |
| `digest` | was changed |
| `previous` | does not follow the record before it |
| `gap` | comes after records that are missing |
| `order` | is in the wrong place, is a repeat, or has no chain fields although earlier records have them |

**What the chain does not show.** It finds an edited, removed or moved record. It does not stop someone who can write the file, and after a restart it cannot find these on its own:

- the last records were removed
- the chain fields were removed from every record, or the whole chain was computed again

For those, keep a tail outside the ledger and compare it: pass it as `from`, or compare it with a later `tail`. The [audit export](#audit-export) does this for you, because WORM storage then holds every record with its `digest`. Edits made to a file while a store is open are found at the next open, or at the next append when the file's size changed.

**While a store has the file open**, the process remembers where each chain ends. If the file was cut back, deleted or replaced, the next append fails with `ERR_PRISM_POLICY_LEDGER_TAMPERED` and leaves the file as it is. It keeps failing until the missing records are back or the process uses a new path, so do not rotate or trim the file of a running process.

**Ledgers from before the chain.** Records written by an older version have no chain fields. They stay valid as the start of the ledger, the first new record's `previousDigest` covers all of them for its tenant, and `unchained` counts them. Later edits to them are found; earlier ones cannot be. Each time a store opens such a file it reports one `ledger_unchained` warning with the count. An older Prism version must not append to a chained file: its record has no chain fields and breaks the chain.

**After `ERR_PRISM_POLICY_LEDGER_TAMPERED`.** Keep the file as evidence, find out who changed it, and point `audit.path` to a new file. The new ledger starts its own chain. Do not delete lines to make the file load.

### Database ledger

`audit: { store: "service" }` appends to a ledger that another package provides as the `governance.ledger` service. `@arnilo/prism-extensions/store-sqlite` and `store-postgres` provide one with `ledger: true`: the same chain, kept in the session database, and safe when several processes append at once. Set `audit.service` to use another service name, for example for a `PolicyDecisionStore` of your own.

```jsonc
{ "name": "@arnilo/prism-extensions/store-postgres", "config": { "url": "env:DATABASE_URL", "ledger": true } }
{ "name": "@arnilo/prism-extensions/governance", "config": { "audit": { "store": "service" } } }
```

- List the package that provides the ledger before governance. If the service is missing, `createAgent` fails with `missing_service`. Governance never uses a memory ledger instead.
- With `audit.required` (the default), a database that cannot be reached denies the call.
- These ledgers check a record's digest when they read it, not the whole chain at open. Use `verifyPolicyLedger` or the audit export for the whole chain.

### Reference stores

The memory and file ledgers and the memory approval store are reference adapters. A host with stricter durability needs replaces them.

- **File ledger** (`createFilePolicyDecisionStore({ path, onWarning? })`, `audit.store: "file"`): single-process. All stores on one path in a process share one queue and one chain, so their appends run one at a time. A symlink counts as the file it points to; a hard link does not, so open a ledger by one name only. Before each append the store compares the file's size with the size it knows, and reads and checks the file again when it differs. That is not a lock: two processes that append at the same moment can fork the chain, and the next open then fails. Use a [database ledger](#database-ledger) for more than one process. The file is created `0600` in a `0700` directory; an existing file readable or writable by group or other gets one `ledger_mode` warning. A torn tail (an unterminated last line that does not parse, left by an interrupted append) is appended to `<path>.torn`, the file is cut back to its last complete line, one `ledger_torn_tail` warning reports the fragment's byte count (never its content), and appends continue. Any other line that does not parse or is not a decision record fails the load with `ERR_PRISM_POLICY_LEDGER_CORRUPT` naming the line number. The package passes the warnings to `prism.log.warn`. The whole ledger is kept in memory.
- **Ledger queries** (memory and file): records are indexed per owner (`tenantId` + `accountId` + `userId`) in `createdAt`, then `id` order, so an owner query walks only that owner's records and a cursor is found by binary search. A `scope: "tenant"` query merges that tenant's owners.
- **Memory approval store** (`createMemoryApprovalStore`): `decide` applies a decision only if the record is unchanged since the authority's `resolveRoles` returned. When another decision landed first, the call is checked again against the current record, so it fails with `approval revision is stale` (or `not pending`) instead of overwriting. A reject racing an approve is never lost: whichever lands second is refused. Records are never removed, so it grows by about one record per held call and a lookup walks all of them (about 2 ms with 10,000 records). Use your own store for a long-lived host. A request may carry a `subject` (`{ sessionId, runId, callId }`), and `query` filters by those ids; a store that ignores the filters is slower but not wrong.

## Audit export

`policyDecisionAuditSource(ledger, { pageSize?, isHeld? })` makes a decision ledger the source of the exporter below: every record of the tenant, for all of its users, in append order. With `audit` configured, the `governance.audit` service builds both:

```ts
const audit = prism.services.require<GovernanceAuditService>("governance.audit");
const exporter = audit.exporter({ cursorStore, signer, wormSink });
while ((await exporter.exportNext({ tenantId: "acme" })).recordCount > 0);
```

- Each page is checked against the ledger's chain before anything is signed or written. A break throws `ERR_PRISM_POLICY_LEDGER_TAMPERED`, and the cursor stays where it was. The cursor carries the chain's tail, so the check goes on across pages and restarts without reading earlier records.
- Records appended after the last export are exported by the next call, also when their `createdAt` is older. A drained ledger is not exported twice.
- Each exported record has its ledger `sequence` and `digest`, so an auditor can match the export with the stored ledger. The exporter's own envelope chain is separate. When `redact` changes a record, its `digest` still names the stored record but can no longer be computed from the exported one.
- `isHeld(record)` marks a record as under a legal hold in the export. It is asked for every record read, so keep it cheap.
- A page holds `pageSize` records (default 100; `audit.export.pageSize` for the service), so a batch holds at most that many, whatever `maxRecords` allows. Do not lower it while a page is partly exported (`pageOffset > 0`).
- If the ledger lost the last exported record, for example because it was replaced, the export fails with `ERR_PRISM_POLICY_CURSOR` instead of starting over. For a new ledger, start with a new cursor store and a new export chain.
- Your own `PolicyDecisionStore` that does not chain is exported as unchained, without the check. It must then return tenant queries in an order in which new records come last. One that stores chain fields must support `orderBy: "append"`.
- The host decides who may export a tenant.


`createAuditExporter({ source, cursorStore, signer, wormSink, siemSink? })` exports a source as signed, hash-chained batches. Each `exportNext({ tenantId, maxRecords?, maxBytes? })` reads one page from the host's `AuditPageSource`, writes one batch to the WORM sink, and advances the CAS-versioned cursor only after the sink acknowledges the batch id and digest. Every record of the source is exported exactly once, in order, whatever the budgets:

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

An unreachable OPA endpoint, a timeout, a malformed decision document, a Cedar policy that fails, a budget store that fails, or a failed required audit append is a deny, never an allow. The one exception is chosen by the host: `mode: "observe"` enforces nothing. An OPA endpoint the SSRF check refuses (the URL or a pinned DNS answer) is a deny with `ERR_PRISM_OPA_SSRF_DENIED: OPA endpoint host is not allowed`, written to the ledger like any other decision. Every OPA failure reason carries its code: `ERR_PRISM_OPA_TIMEOUT`, `ERR_PRISM_OPA_TRANSPORT`, `ERR_PRISM_OPA_RESPONSE_PARSE`, `ERR_PRISM_OPA_RESPONSE_BOUNDS`, `ERR_PRISM_OPA_VERSION_MISMATCH`, `ERR_PRISM_OPA_DECISION_MAPPING`, `ERR_PRISM_OPA_SSRF_DENIED`, `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE`. `modify` is not a supported config outcome and fails closed. A field-evidence or claim-grounding denial never echoes the checked value.

## Performance

Inline rules cost one in-process match per call. Argument conditions are compiled once at load; a call then costs one pointer read and one match per condition, linear in the argument's length (a glob costs at most its own length times the path's, with the path capped at 4,096 characters). `opa.input` costs one pointer read per listed argument. Cedar costs one synchronous in-process evaluation per decision and no request: with 100 policies, about 0.5 ms at the median and 2 to 5 ms at p99 on a busy machine. Creating the agent loads a 4.4 MB WebAssembly module (13.5 MB on disk) and parses the policies once, which took about 0.3 s there; a host without `cedar` never loads it. Parsed policies stay in memory for the life of the process, once per distinct text. A quorum approval costs one approval-store query per check of the call, one `create` when the request opens, one read and one `decide` per vote, one `consume` when the call runs, and one query when a call is blocked or runs without using the request it opened. A call that another package rewrites opens two requests, and the first is withdrawn at once. Without a quorum rule there is no store access. OPA costs one HTTP request per decision (plus one credentials resolve per configured header; the credentials slot owns any caching), bounded by `timeoutMs` (default 2000, hard 30000). A decision OPA marks fresh with `expiresAt` is served from a bounded in-memory cache (`opa.cacheMaxEntries`, default 1024) until `expiresAt` or `opa.cacheMaxAgeMs` (default 60000), whichever is earlier: a hit costs one canonical-JSON serialization and a map lookup, with no HTTP request and no credentials resolve. A decision without `expiresAt` is never cached, so staleness is something the policy author opts into. For a cached decision, a policy change in OPA or a revoked OPA credential takes effect at `expiresAt` (or `cacheMaxAgeMs`), not on the next call; set `cacheMaxEntries: 0` to ask OPA every time. With `audit` unset, no store write is made; with `audit` set, one append per decision: one SHA-256 over the record, and for the file ledger one `stat` and one write. Opening a file ledger reads and checks the whole file once per store, which takes about 0.05 ms of processor time per record (half a second for 10,000 records), so start a new file from time to time. Each file has its own chain. A ledger page costs the owner's records, not the whole ledger; a torn tail costs one extra append and one truncate, once. Identity verification is one verifier call per run unless the cached identity is still inside `expiresAt`; an OIDC-backed verifier adds one JWKS fetch per key rotation. With `identity` unset, no verifier call is made. A budget with `maxCost` or `maxTotalTokens` costs one store read per model request and one add per finished model call; one with `maxRuns` costs one read and one add per run. The memory store keeps one row per budget and tenant, account or user, until its window ends.

## Capabilities

`credentials`.

## Example

`examples/governance-quorum.ts` holds a `deploy` call until two leads approve it, network-free, and prints the approvers and the digest from the audit record.

`examples/governance-deny.ts` runs one network-free demo: `default: "deny"` with a `read_file` allow rule lets `read_file` run, blocks `write_file` with a `hook_denied` result naming the policy, completes the run, and leaves both decisions in the audit ledger.

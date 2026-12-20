# @arnilo/prism-extensions/model-router

Native model router package for `@arnilo/prism`: cost- and latency-aware turn routing, token and cost budget reservation, circuit breakers, rate limits, and fallback over `model.call`.

## Install

```bash
prism add @arnilo/prism-extensions/model-router
```

```ts
import modelRouter from "@arnilo/prism-extensions/model-router";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model: "mock/fast",
  packages: [
    mockFastProvider(),
    mockLargeProvider(),
    modelRouter({
      candidates: ["mock/fast", "other/large"],
      select: "ordered",
      circuit: { failureThreshold: 3, cooldownMs: 30_000 },
      budgets: { maxTokens: 10_000, maxCostUsd: 5.0 },
    }),
  ],
});
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `candidates` | `ModelRef[]` | (required) | Ordered candidate models to route turns between (at least 1). Host or user scope only. |
| `select` | `"ordered" \| "cost-latency"` | `"ordered"` | Selection policy to rank candidates. `cost-latency` computes cost unit pricing and exponential moving average (EMA) latencies. |
| `allow` | `ModelRef[]` | `undefined` | Allow-list of models and providers. Candidates not listed are denied. Host or user scope only. |
| `budgets` | `ModelRouterBudgets` | `undefined` | Token and cost window budgets (`maxTokens`, `maxCostUsd`, `windowMs`, `reservationTtlMs`, `strict`). Only a configured `maxTokens` or `maxCostUsd` is a budget; without one, nothing accumulates across calls. Host or user scope only. |
| `rateLimit` | `ModelRouterRateLimit` | `undefined` | Rate limit (`maxRequests`, `windowMs`). |
| `circuit` | `ModelRouterCircuitConfig` | `undefined` | Circuit breaker (`failureThreshold`, `cooldownMs`). |
| `residency` | `string` | `undefined` | Required residency tag for model candidates. Host or user scope only. |
| `openRouterRouting` | `boolean` | `undefined` | Switch for OpenRouter routing transform on `model.request`. |

## What it changes

The router registers an `around` handler on the catalog hook `model.call`:
- Each turn resolves an eligible candidate through `createModelRouter().resolve()`.
- If the resolved candidate belongs to the run's active provider, execution calls `next({ ...request, model })`.
- If the resolved candidate is on a different provider, execution skips `next` and routes through `context.call(request)`, the unhooked and unmetered onward call a `model.call` handler gets, so routing never re-enters `model.call`.
- If a candidate errors before emitting any output event (`message_start`, `content_delta`, `tool_call_delta`), the router records the failure, updates circuit state, releases the reservation, and falls through to the next eligible candidate. An error occurring after output has begun is treated as the turn's error and does not trigger fallback.
- Only a provider error counts against a candidate's circuit: an error the call or stream raises, including the provider's own timeout. A turn the caller aborts (its request signal fired) and a stream the consumer stops reading early record no circuit outcome and no latency sample, and an aborted turn never falls through to another candidate. A half-open probe whose call is aborted keeps its probe token until it expires after `cooldownMs`; the next call after that is admitted as a new probe.
- Budgets reserve capacity atomically at admission and commit on turn completion based on actual usage. Aborted runs release their reservations.
- One window rule: when a budget window rolls (`budgets.windowMs`), the new window starts at zero spend but carries every reservation that is still live (younger than `budgets.reservationTtlMs`). A carried reservation counts against the new window's capacity, so a roll cannot be used to double-spend, and the call that holds it still commits its actual usage there. A reservation that expired before its commit is charged at the reserved amount as unknown usage.
- State capacity: the in-memory state store tracks at most `limits.maxRateKeys` rate rows and `limits.maxBudgetKeys` budget rows (default 4,096 each), per process. A new key evicts only a row whose window has expired, least recently used first; a budget row that holds a live reservation is never evicted. With no such row the new key fails closed with `ERR_PRISM_MODEL_ROUTER_STATE`, so creating keys (one per principal or `taskId`) cannot reset another principal's rate count or spend. A host with more principals per window sets the limit higher (`modelRouter({ limits: { maxBudgetKeys: 50_000 } })`) or passes a durable `stateStore`.
- A served response is never turned into an error at settle. If the router cannot record a successful call's usage (for example, the state store fails the commit), it charges the reserved amount as unknown usage on a best-effort basis, adds a `warn` status note (`model router could not record usage for <provider>/<model>: <code>`), and the response still reaches the caller.
- A per-request cap (`extra.maxTokens`, else the candidate's `limits.maxOutputTokens`; `extra.maxCostUsd`) is checked per request and is never a budget. With a window budget configured for that dimension, the cap is the amount each call reserves against the window. With no window budget it reserves nothing: a model whose `limits.maxOutputTokens` is 1,000 serves any number of 500-token turns. A window budget with no request cap falls back to read-then-compare admission, which lets concurrent calls overshoot. A cap of 0 always denies; a negative or non-finite cap fails with `ERR_PRISM_MODEL_ROUTER_BUDGET`.
- A package's own model call (`request.origin.kind === "package"`, a compactor's or advisor's summary) is metered like a turn (budgets, rate limits, circuit state) but never rerouted: its only candidate is the model the package asked for, with no fallbacks.
- Every candidate decision emits a `package.event` named `router.decision` recording the candidate, outcome, and attempt index.

## Performance and Fallback Cost

- In-process candidate resolution adds a single lookup per turn and zero extra provider round-trips when candidates succeed.
- Fallback adds exactly one provider call per failed candidate.
- Budget and circuit state defaults to process memory unless backed by a durable service.

## State Scope

- In-memory state by default (`createMemoryModelRouterStateStore()`).
- Durable multi-tenant state may be provided by registering a `model-router.state` service (`ModelRouterStateStore`). The 0.12 enterprise postgres adapter is retired.
- Budgets and rate windows are keyed by `principal.id`, or by the verified tenant and principal when `@arnilo/prism-extensions/governance` provides the `governance.identity` service.

## Failure Behavior

Fail closed at every boundary:
- If all candidates are exhausted or denied by budget, rate limit, circuit, or allow-list, routing rejects with `ModelRouterError` (`ERR_PRISM_MODEL_ROUTER_*`).
- The turn fails closed with that error and never falls back to an unrouted model.
- An empty candidate configuration fails `createAgent` validation.

## Capabilities

`models`

## Example

`examples/model-router.ts` demonstrates turn routing and failover across two mock providers: candidate 1 fails before output, candidate 2 answers, `router.decision` events record both attempts, and `turn.completed` delivers settled usage metadata.

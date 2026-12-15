# @arnilo/prism-extensions/context-engineering

The four context-engineering stages as one package: an input budget, tool-result folding, tool
search, and the attention compiler. The kernel names no package and holds no context-engineering
concept: this package is the whole plane.

One `context.build` handler composes the configured stages in a fixed order — **fold → tool search →
attention or budget** — so the order cannot drift with hook priorities. The handler runs at the
lowest first-party priority (negative), so a budget or an attention pass sees every block another
`context.build` handler added this turn.

## Install

```bash
prism add @arnilo/prism-extensions/context-engineering
```

```ts
import contextEngineering from "@arnilo/prism-extensions/context-engineering";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [
    contextEngineering({
      fold: { minAgeTurns: 2, summarize: "truncate" },
      toolSearch: { disclosure: "search", topK: 8 },
      attention: { triggerRatio: 0.8, compactRatio: 0.9 },
    }),
  ],
});
```

With no config the package registers nothing at all: no handler, no tool, no `compaction.when`, and
no change to the request bytes.

## Config

| Field | Default | Meaning |
| --- | --- | --- |
| `accounting` | `false` | Emit a `context.accounted` package event once per provider request. Any configured stage emits it too, so a host that uses the package can always measure it. |
| `blocks.maxShare` | none | Cap the injected context blocks (prefix and tail) at this fraction of the model input cap. Mutually exclusive with `budget`. |
| `budget.maxInputTokens` | none | Token cap for the whole draft. One of the two caps is required with `budget`. |
| `budget.maxInputBytes` | none | Byte cap for the whole draft. |
| `budget.reportOmissions` | `false` | Emit a `context.omissions` package event for every dropped row. |
| `fold.minAgeTurns` | `2` | A tool result is foldable once its turn is this far behind the current one. |
| `fold.minBytes` | `4096` | Results smaller than this are never folded. |
| `fold.maxSummaryBytes` | `512` | Cap on the stub body. |
| `fold.summarize` | `"truncate"` | `"truncate"` keeps the head of the payload with no model call; `{ model }` summarizes with one model call per newly folded result. |
| `fold.summaryConcurrency` | `4` | Maximum simultaneous summaries per build. Set to `1` for serial calls. |
| `fold.keepLast` | `3` | Newest tool results batch mode never folds. Ignored when `clearAtLeastTokens` is `0`. |
| `fold.excludeTools` | `[]` | Tool names whose results are never folded. |
| `fold.clearAtLeastTokens` | `0` | `0` folds every eligible result per turn; a positive value clears in batches of at least that many tokens. |
| `toolSearch.disclosure` | `"all"` | `"search"` narrows `draft.tools` to the activated and top-k set and registers `search_tools`. |
| `toolSearch.topK` | `16` | Tools disclosed per turn. |
| `toolSearch.maxIndexTools` | `1024` | Largest tool list the search index scores; a larger list discloses every tool (fail closed). |
| `toolSearch.maxQueryBytes` | `65536` | Ceiling on a model's `search_tools` query; a longer one is refused. The model never raises it. |
| `attention.maxInputTokens` | model window | Host input cap; wins over `model.limits.contextWindow` (from the model ref, else its provider's catalog). |
| `attention.reserveTokens` | `1024` | Output + next-turn headroom subtracted from the window. |
| `attention.triggerRatio` | `0.75` | Fraction of the cap that opens the fold gate. |
| `attention.compactRatio` | `0.9` | Fraction of the cap at which `compaction.when` requests a new prefix. Must exceed `triggerRatio`. |
| `attention.thinkingKeepTurns` | `1` | Newest thinking-bearing assistant turns kept intact. |
| `attention.keepLast` | `3` | Newest tool results kept full. |
| `attention.excludeTools` | `[]` | Tool names whose results are never stubbed. |
| `attention.trigger` | `triggerRatio` | Fold axes (`input_ratio`, `run_input_ratio`, `token_floor`), any-of, first match attributed. |

`budget` and `attention` are **mutually exclusive**: both evict from the same request for the same
reason, and configuring both fails the load with a message naming both. `blocks` is likewise
mutually exclusive with `budget`, because both drop context blocks from the final request.

## What it changes

**Fold.** Old tool-result messages are rewritten in the provider view only. `"truncate"` keeps the
head of the payload, capped at `fold.maxSummaryBytes`; `{ model }` calls the model once per newly
folded result and caches the body per session by tool-call id, so a result is summarized once.
Concurrency increases peak provider load without adding calls. If a summary fails, the fold log
records the failure and the model sees a stub without a summary, even after reopening the session.
The fold caches text and size estimates by call ID until the session closes.
`session.messages()` still holds the full result. The stub names the
tool, the call id, and the original size (`[folded: read [call_1], 18,240 bytes — re-run the tool
to see it again] …`), so the model can choose to re-run it.

**Fold batch mode.** Per-turn folding rewrites one older position every turn, so from the first
fold on every request misses the provider's prefix cache. `fold.clearAtLeastTokens` changes that:
the package keeps a per-session frontier of cleared tool-call ids (its own state key, separate from
the attention frontier), sums the foldable results newer than it, and folds them all only once that
sum reaches the threshold; the newest `fold.keepLast` results never fold. Below the threshold the
provider view is byte-identical to the previous request up to the new tail. Size it at roughly 10%
of the input cap (about 12,000 tokens for a 128k window): one cache miss per batch has to be worth
less than carrying the stale output it replaces. `clearAtLeastTokens: 0` keeps the per-turn
behavior, and `keepLast` is ignored there so existing hosts see no change.

**Accounting.** One pass over the final provider request emits `context.accounted` with `turn`,
`inputCapTokens` (the model window minus output and reserve; `0` when the model declares none),
`totalTokens` (messages plus the assembler's tool-declaration text), and `bySource` counts for
`system`, `instructions`, `skills`, `history`, `toolResults`, `folded`, `input`, prefix `blocks`
keyed by `metadata.source` (falling back to the title), and `tail` blocks from
`metadata.contextBlocks`. Blocks keep the source keys the memory packages set (`om`,
`fabric-working`, `fabric-semantic`, …); `context-files-nested` and every message without a source
stay under `instructions`. The event carries counts and source names only, never text, and writes
no store entry. With no cap configured the only cost is that one estimate pass.

**Block share cap.** `blocks.maxShare` (0 < share ≤ 1) keeps all injected prefix and tail blocks
under `maxShare × inputCap`. When over, whole blocks are dropped by lowest `priority` first, then
latest-added, until the rest fit; each drop is reported as `{ source, tokens }` in the event's
`dropped`. The system prompt and instruction layers are never entries in this budget, so they can
neither be counted against the share nor dropped by it. If the model declares no input cap the
cap is skipped (`inputCapTokens: 0`) rather than dropping everything.

**Tool search.** The handler narrows `draft.tools` to the activated set plus the top-k for the turn
and publishes that list as the index `search_tools` scores against. The index is built from
`draft.tools`, so a tool the kernel hid with a `when` predicate or `disable.tools` is not in it and
cannot be returned. Activation is session state, so a reopened session keeps its activations.

**Attention.** Past `triggerRatio` of the input cap the compiler strips thinking from every assistant
turn but the newest `thinkingKeepTurns` and stubs the oldest tool results beyond `keepLast`, oldest
first. A still-firing gate after every eligible row fails the run closed with `AttentionBudgetError`
(the honest answer is a new prefix, not silent deletion). The sticky frontier and the fold ledger
live in the session's own package state, so a reopened session re-applies the same stub bytes. Each
mutated turn emits an `attention.compiled` package event with counts and the measured ratio inputs.
Past `compactRatio`, the `compaction.when` handler asks for compaction; below it the handler votes `false`, so neither a host trigger nor the kernel's default trigger (80% of the input cap) compacts before attention's own gate. A session-less call still abstains.

**Budget.** The whole draft is measured — messages, context blocks another handler added, and tool
declarations. Droppable rows are evicted oldest-first, tool results before other history, then the
lowest-priority context block. The leading system block is the mandatory prefix: it is never dropped,
and when it alone cannot fit the transform rejects and the run fails closed with the kernel's
`context budget exceeded: mandatory prefix cannot fit` message. `budget.reportOmissions` turns the
report into a `context.omissions` package event.

## Cost, security, and failure behavior

- **No model call by default.** `fold.summarize: "truncate"` is deterministic. `{ model }` adds one
  call per newly folded result (never per turn), charged to the run that folds it. Package side calls (a fold or compaction summary) are not the run's request, so the accounting handler skips them. Tool search adds no model call. Attention may
  request compaction, and each compaction costs whatever the `compaction` slot owner costs.
- **One pass per turn per configured stage.** No stage configured means no handler and no pass.
- **The store keeps the full transcript.** Every stage rewrites a clone of `draft.messages`; the
  provider view is the only thing that changes.
- **No fetch, no filesystem, no credentials.** The package makes no network request, reads no file,
  and holds no secret. `fold.summarize: { model }` resolves through the agent's own providers and
  credential slot.
- **Fail closed.** An unfittable mandatory prefix rejects the transform; a still-firing attention
  gate throws; a malformed persisted frontier or ledger restores nothing rather than a partial state.

## Libraries

The four stages are exported directly for a host that composes its own `context.build` handler:

```ts
import { applyDraftBudget, compileAttention, createAttentionCompiler, foldToolResultHistory, selectDisclosedTools } from "@arnilo/prism-extensions/context-engineering";
```

`createContextEngineeringHandler` builds the same composed handler over host-supplied state, and
`contextEngineeringConfigSchema` is the JSON schema the package validates against.

## Capabilities

`models` (only `fold.summarize: { model }` uses it) and `session-state` (the fold cache, the
activated tool set, and the attention frontier/ledger).

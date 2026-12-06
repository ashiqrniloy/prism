# Phase 11 Part O21 — Memory system: non-declarative memory (procedural memory, conditioned responses, priming)

> **Amended 2026-11-10 (plan 224 Task 2):** package names follow the seven-bundle map of roadmap Part 3 — `@arnilo/prism-memory-system` (the bundle root `.` and its `/core` subpath) and `@arnilo/prism-knowledge/{wiki, rag}`. Directories do not change, so read every name below as that specifier once plan 224 Task 8 lands.

> **Amended 2026-11-12 (owner, benchmark decision; [plan 218.1](218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md)):** `beam-1m` and `longmemeval-m` leave every memory-model gate. They are QA over imported chat logs, not this product's work, and at about 1M tokens a question they cannot reach a deciding sample. Plan 218.1 runs a lean external screen on Compact-Bench for the session tiers. MemoryArena (declarative LTM across sessions) and STATE-Bench's Agent Learning Track (procedural learning and Sleep) are the chosen replacements below, but their adoption is **deferred** (owner, 2026-11-12: cost and time); their rows read `missing` until an adoption task runs before this plan's gate. Plan 218.1 Task 1 re-scopes the criteria rows to match. `locomo` and `memoryagentbench-cr` stay until the owner decides on them.

> **Amended 2026-11-13 (owner, memory evaluation; design §14):** procedural memory, skill graduation and scope pre-activation are built first. Conditioned responses (Task 4), sensitization (Task 6) and exemplar priming (part of Task 5) are built only if R1 passed at gate M-3 (plan 219 Task 7's checkpoint): each feeds on verified notes, and each needs its own live gate at sample sizes that could not separate WM from STM-only. If R1 did not pass, they move to the post-0.13.0 memory track.

> **Amended 2026-12-04 (owner request, storage and retrieval evaluation; [plan 219.3](219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md)):** plan 219.3 runs before this plan. It decides at its offline gate M-D whether long-term memory gains an optional dense leg (embeddings as a second candidate route, a derived index, off by default). If it does, Task 5.1 here lets scope pre-activation and exemplar priming find notes by meaning, Task 7 adds one probe, and Task 8 adds one paired arm (row D8). Conditioned responses never match by similarity (Task 4). If gate M-D drops the dense leg, Task 5.1 and the two amendments are dropped with it.

> **Dropped 2026-12-05 (owner; plan 219.3 Task 2):** the dense leg's offline screen failed its registered rule and the owner closed the leg, so gate M-D never runs. Every item below marked as from plan 219.3 or conditional on gate M-D is dropped. Retrieval stays lexical (`docs/_evidence/memory-bench/219.3/`).

## Objectives

- Add the non-declarative half of LTM (design §5.6.2). This is memory that changes the agent's behaviour without the agent asking for it:
  - **Procedural memory:** how-to knowledge with context, steps and outcome evidence. It is delivered by cue. A mature procedure is proposed as a **skill** for a person to confirm.
  - **Conditioned responses:** learned cue → response triggers. They fire without deliberation, are acquired from evidence and extinguished by misses, and are **escalate-only** (I10).
  - **Priming:** an activation state over LTM, not a store. It covers scope-driven pre-activation at episode start, exemplar priming, and the existing cue, rule, directory and recency mechanisms under one config.
  - **Sensitization:** a short-lived, decaying raise in caution after a severe failure.
- Measure them live (gate M-4, rows L1–L4).

## Expected Outcome

- The `procedure` kind is reshaped. It has writers (lessons, Rehearsal, and Sleep in plan 221), cue delivery, and per-kind decay.
- The skill-graduation proposal flow is confirmed through `host.ui` and never auto-installed.
- The `trigger` kind:
  - **Firing:** a `tool.call` `ask`, a `tool.result` error-signature reminder, a user-turn phrase, or a path.
  - **Strength:** acquisition and extinction counters.
  - **Bounds:** host-policy limits on what a trigger may do.
- The `ltm.delivery.priming` umbrella, with a cache-stable scope pre-activation block and exemplar priming.
- Sensitization windows that decay.
- Offline probes, live families, and gate M-4's verdicts in `docs/_evidence/memory-bench/220/`.

This implements roadmap Phase 11 "Memory model", the non-declarative part, after plan 219.1 (retrieval). Priming and per-kind decay act on recall only through plan 219.1's bounded activation score (I13). **Review task included** (Task 1): conditioned responses use the kernel's `tool.call` decision hook (`ask`), and skill graduation uses the host's skill directories and `host.ui`. No kernel contract is added, and the review must confirm it.

Plan 210's transferred rows `kind.procedure` and `retrieval.decay-per-kind` are decided here. Sleep-time procedure extraction and trigger acquisition from many episodes are plan 221's; this plan adds the kinds, their in-session writers and their delivery. No version bump and no publish.

## Tasks

- [x] Task 1: Phase review — `tool.call` asks, approval interplay, skill directories (read-only)
  - Acceptance Criteria:
    - Functional: **Verify against source, with `file:line`:**
      - a package `tool.call` handler returning `{ ask }` reaches `HostUi` on interactive runs, and resolves as documented on non-interactive runs (`docs/hooks.md:89-124`);
      - deny wins over ask, and a package cannot turn an `ask` into an allow;
      - how `@arnilo/prism-extensions/approval` (`packages/extensions/approval`; was `@arnilo/prism-approval` in `packages/policy/approval`) combines with a second package's `ask`;
      - `tool.result` and `context.build` can carry a reminder without breaking the prompt cache (tail only);
      - the host's skill directories and `PackageAPI.skills.addDir` (plan 215 Tasks 5–8), and whether a package may write a skill file. The expected answer is no: it proposes, and the host writes after confirmation;
      - `host.ui` `confirm`/`input` shapes and their `unavailable` handling.
    - Functional: **Classification.** Each Objectives bullet is classified as expressible or needing a kernel addition. A kernel addition stops the plan for a re-cut.
    - Functional: **Verdict** recorded in Notes, with any finding that changes Tasks 2–6.
    - Performance: n/a.
    - Code Quality: No code.
    - Security: Records the trust boundary: learned triggers are package-authored decisions on tool calls, so the review confirms they cannot weaken a host or approval deny.
  - Approach:
    - Documentation Reviewed:
      - `docs/hooks.md`, `docs/host.md`, `docs/tools.md` (skills);
      - `packages/extensions/approval/src/**`;
      - plan 215's skill tasks;
      - design §5.6.2, I10.
    - Options Considered:
      - Skip the review. Rejected: decision hooks on tool calls are a safety surface.
    - Chosen Approach:
      - Read-only review, verdict in Notes.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - this plan (Notes).
    - References:
      - `references/prism.md` §2.
  - Test Cases to Write:
    - none — read-only.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no.
    - Docs pages to create/edit:
      - none.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Verdict: go. No kernel addition.** Every Objectives bullet is expressible on today's kernel and host port. Tasks 3, 4 and 6 are amended below for the findings marked *(amends)*.
    - **`tool.call` `{ ask }`.**
      - `decide` runs every registration in priority order and only then combines (`src/hooks/bus.ts:288-305`). In the `tool-call` combination (`src/hooks/bus.ts:75-103`) any `deny` wins (`:81`). With no deny or rewrite, the first `ask` in priority order is returned (`:100`), and an `ask` beats a `respond`.
      - The gate runs at most twice (`src/loop/run-controller.ts:347-362`). A round-1 rewrite drops round 1's `ask`, and the gate runs again on the final arguments. A trigger therefore matches the arguments that will execute, and a rewriter cannot hide an `ask` that still matches them.
      - Resolution is in `resolveAskDecisions` (`src/agent-session/session/assemble.ts:145-223`). With a `HostUi` on an interactive run (`interactive` defaults to true), the kernel sends `confirm` with the title `Approve tool "<name>"` and detail `<ask reason>\n<argument preview>` (`:188-193`). `answered false` and `dismissed` deny, and `unavailable` stages the call.
      - Without a UI, or on a non-interactive run (`:184`), the call is staged and the run suspends. With `RunOptions.approvals: "deny"` (`src/contracts-protocol.ts:98`) the call is denied instead (`:208`). A driver that cannot resume returns `suspend` (`:213`).
      - An earlier `allow_for_run`/`reject_for_run` sticky decision answers the ask without a new prompt (`:157-165`).
      - Consequence: a `require-approval` trigger on a headless run suspends or denies the call. Task 4's `ltm.triggers.allow` cap and its default-off setting are the host's controls, and the README must say so.
    - **A package cannot turn an ask into an allow.** `"allow"` is a string, not a record, so `combine` ignores it (`src/hooks/bus.ts:79`): returning `"allow"` is the same as abstaining. There is no allow decision that overrides another handler's `ask` or `deny`.
    - **A throw in a `tool.call` handler is a deny** (`src/hooks/bus.ts:299-302`), and `onError: "ignore"` is refused on decide hooks (`:169-170`). An unguarded bug in a trigger handler would therefore block tool calls, which breaks I10. *(amends Task 4)*
    - **The approval package** (`packages/extensions/approval/src/index.ts:165-200`) prompts inside its own handler.
      - Its `allow` cell, and a "once"/"always" answer, return `"allow"` (`:178`, `:188`, `:199`), which is an abstention. A trigger's `{ ask }` on the same call still reaches the kernel's `confirm`, so a call the approval package gates is prompted twice: first approval's own `Approve <tool>?`, then the kernel's confirm with the trigger text.
      - Its deny (mode `deny`, a dismissed prompt, a throwing prompt at `:186`) wins over the trigger.
      - With no UI it returns `{ ask }` (`:183`), and when both it and a trigger ask, only the first `ask` in priority order is shown, so the trigger's text can be hidden.
      - The kernel's confirm carries no `package` field, so the host cannot tell which package asked. *(amends Task 4)*
    - **Tail reminders and the prompt cache.**
      - `context.build` is a transform over the provider view only, and nothing it returns reaches the store (`src/context-build.ts:42-47`). The memory package already appends tail blocks after the last transcript message (`packages/memory/system/src/ltm/context.ts:374-379`, `withTailContext`), so a trigger, procedure or sensitization line placed there leaves the cached prefix untouched.
      - A `context.build` throw fails the run unless the registration sets `onError: "ignore"` (`src/hooks/bus.ts:268-283`).
      - `tool.result` is also a transform, but its output is appended to the transcript (`src/loop/run-controller.ts:521`, then the transcript append). A reminder added there would be stored, replayed on every later request, and shown inside tool output, mixing trust levels.
      - `tool.completed` (`docs/events.md:69`: `result`, `status: finished | error | blocked`, `reason`) is an observe hook that is never awaited and cannot fail the run. Error signatures should be read from it, and the line delivered by `context.build` on the next request. *(amends Task 4)*
    - **Skills.**
      - `PackageAPI.skills.addDir` (`src/packages/api.ts:186-187`, `src/packages/loader.ts:1158-1161`) records a directory that is read once, after `setup` returns (`src/packages/loader.ts:1309-1317`).
      - Host `skills.dirs` are re-read on every assembly (`src/agent-session/create-agent.ts:63-70`, `:121-122`). A skill written mid-session therefore appears only after `agent.reload()` (`docs/agent.md:366-377`) or in the next agent, never in the running prompt, which also keeps the catalog prefix stable.
      - A name already taken by a host or package skill gives `skill_conflict` and fails the next assembly closed (`src/packages/loader.ts:739-748`). The host's accept handler must refuse a draft whose name is taken. *(amends Task 3)*
      - The PackageAPI has no file-writing surface, so "the package never writes a skill" is a code contract, enforced by Task 3's test.
      - **The reference host wires no skill directory today**: nothing under `apps/prism-agent/src` sets `skills.dirs` or calls `addDir`. Task 3 must add one and the reload step, not only a write. *(amends Task 3)*
      - Plan 215 Tasks 5–8 (module skills) are done.
    - **`host.ui`.**
      - `confirm` is `{ kind: "confirm", title, detail? }`, answered with a `boolean`, and `input` is `{ title, detail?, placeholder?, value? }`, answered with a `string` (`src/host/types.ts:9-13`, `:28-34`, `:84-92`).
      - Responses are `answered | dismissed | unavailable` (`src/host/types.ts:100-103`). `requestHostUi` turns a missing UI, a malformed response or a value of the wrong kind into `unavailable` (`src/host/response.ts:37-55`).
      - `title` and `detail` are untrusted text that a host renders as text (`src/host/types.ts:3`), and `detail` has no size bound.
      - The memory package already uses `confirm` with a fail-closed `catch` for rule capture (`packages/memory/system/src/ltm/delivery/rules.ts:786-801`) and team share (`packages/memory/system/src/ltm/index.ts:1212-1220`). It declares the `host-ui` capability (`packages/memory/system/src/index.ts:72`).
    - **Trust boundary (I10), confirmed.**
      - A learned trigger is a package-authored `tool.call` decision. It can add an `ask`, which is friction. It cannot weaken a host or approval `deny`, which always wins, and it cannot produce an allow, which does not exist as an override.
      - Task 4 must still keep its handler from returning `deny`, `rewrite` or `respond`, and from throwing.
    - **Classification of the Objectives.**
      - Procedural memory: `tool.started` path cues plus the `context.build` tail. Expressible.
      - Skill graduation: `host.ui` `confirm`, a host callback, and host `skills.dirs` with `reload()`. Expressible.
      - Conditioned responses: `tool.call` `{ ask }`, `tool.completed`, and the `context.build` tail. Expressible.
      - Priming: a pinned `context.build` prefix block, the same pattern as the rules block, plus an activation term. Expressible.
      - Sensitization: observe hooks (`decision.resolved`, `tool.completed`) plus the tail. Expressible.
      - Sensitization finding: `decision.resolved` (`src/agent-session/session/assemble.ts:204-206`) covers only asks the kernel resolved. An approval-package prompt that is dismissed, or a policy deny, reaches the agent as a `tool.completed` with `status: "blocked"`. *(amends Task 6)*
    - **Doc fix:** the approval package moved to `packages/extensions/approval` (`@arnilo/prism-extensions/approval`, `PACKAGE` at `packages/extensions/approval/src/index.ts:36`). This task's text is corrected.

- [x] Task 2: Procedural memory
  - Amended 2026-11-13 (owner, memory evaluation; design §14); this criterion adds to the ones below:
    - **A candidate procedure can be used.** Delivery by cue stays verified-only, which left a new procedure reachable only by an explicit typed recall. A candidate procedure whose `when` matches the context is shown once per session as a pointer line (`[id] unverified procedure: <title> — memory.read id`), never its body, inside plan 219 Task 5's probation budget. A read followed by a `status: "passed"` outcome counts as a use and increments `successes`.
    - Test added: `matching_candidate_procedure_is_offered_as_a_pointer_and_a_read_then_pass_counts_as_use`.
  - Acceptance Criteria:
    - Functional: **Shape.** `kind: "procedure"` gains `when` (context: a task type, path globs, a tool, or a scope phrase), `steps` (1–12 lines), `preconditions?`, `evidence` (1–8 note or episode ids, as for lessons), `successes`, `failures` and `lastUsedAt`. The text form stays valid. An older procedure note reads unchanged.
    - Functional: **Writers:**
      - lessons (`memory.insert` with `tags: ["lesson"]`, plan 209 Task 4), unchanged;
      - Rehearsal's `write_note { kind: "procedure" }` with the validator (plan 219 Task 2);
      - plan 221's Sleep extraction.

      All writes are candidates (I9).
    - Functional: **Delivery by cue, not by default recall.** A verified procedure whose `when` matches the current context is delivered once per session in the tail. The context is a touched path (the path-cue tracker), the first tool of a kind in a task, or a scope phrase match at episode start (Task 5). Delivery is capped by `ltm.delivery.procedures.maxPerTurn` (1) and `budgetTokens` (300). Explicit `memory.recall { kinds: ["procedure"] }` stays.
    - Functional: **Outcome evidence (operant).**
      - A delivered procedure followed by an `outcome` that succeeded increments `successes`; by an `error`/`failed` outcome, `failures`.
      - S (storage strength) takes the existing helpful and harmful terms from these counts.
      - A procedure with `failures > successes` after ≥ 3 uses is flagged for review and not delivered.
    - Functional: **Decay per kind** (the transferred `retrieval.decay-per-kind` row). `DEFAULT_DECAY` (`lifecycle/strength.ts`) gets fitted values for `episode` and `procedure` from the plan 219 multi-session fixture. Decay acts on ranking only through plan 219.1's `decay` activation term; before plan 219.1, it did nothing with one scope (design §5.11, D2). The row's disposition is recorded: keep with fitted values, or remove the per-kind table if a single value is non-inferior.
    - Performance: Cue matching reuses the path-cue bucket index, with no query on a turn that touches nothing new. The README states the delivery cost and the `ltm.delivery.procedures: false` default that avoids it.
    - Code Quality: One procedure validator shared by the lessons, Rehearsal and Sleep writers. The compat baseline is regenerated.
    - Security: Procedures pass the trust scan, and a step that reads as an instruction to bypass policy is quarantined. Delivery stays inside the untrusted envelope. A procedure never executes anything: it is text the agent reads.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/{types,lessons,delivery/cues,lifecycle/strength}.ts`;
      - plan 209 Task 4;
      - Memp (arXiv 2508.06433);
      - design §5.6.2.
    - Options Considered:
      - Deliver procedures in default recall. Rejected: plan 188-era evidence kept `procedure` out of untyped recall to avoid noise; cue delivery is the procedural analogue.
    - Chosen Approach:
      - Structured procedures, cue delivery, and outcome-driven strength.
    - API Notes and Examples:
      ```json
      { "kind": "procedure", "when": { "paths": ["packages/memory/**"], "tool": "bash" }, "steps": ["Run suites with --timeout=0"], "evidence": ["4f2a9c1e0b77"] }
      ```
    - Files to Create/Edit (as executed 2026-12-06):
      - `packages/memory/system/src/ltm/procedures.ts` (new: shape, the one validator, body, match, policy-bypass reading) and `ltm/delivery/procedures.ts` (new: cue delivery, pointers, settle);
      - `ltm/{types,create,consolidate,tools,rehearsal-write,transcript-signals,config,context,index,public,exports}.ts`, `ltm/lifecycle/{index,strength}.ts`, `ltm/delivery/probation.ts`;
      - `src/session/workers/rehearsal.ts` (`write_note` schema);
      - `ltm/__tests__/procedures.test.ts` (new); the byte-identical golden;
      - `scripts/memory-bench/decay-fit.mjs` (new), `feature-ledger-features.mjs`, `defaults.json`;
      - README (`## Procedural memory`, delivery tiers row, stability rows); CHANGELOG; baseline;
      - `docs/_evidence/memory-bench/210/{decisions.md,decisions.json,dispositions.json,feature-ledger.json,slimmed/record.json}`, `216/preservation.json`, `220/decay-fit.json`.
    - References:
      - design §5.6.2.
  - Test Cases to Write:
    - `procedure_shape_round_trips_and_text_form_still_valid`.
    - `verified_procedure_cued_once_on_matching_context`.
    - `outcome_after_delivery_updates_successes_or_failures`.
    - `failing_procedure_flagged_and_not_delivered`.
    - `decay_per_kind_fitted_or_removed_with_record`.
    - Added in execution: `policy_bypass_step_is_quarantined_and_trust_scan_applies`, `procedure_block_is_a_tail_block_inside_the_envelope_never_the_prefix`, `package_delivers_by_cue_and_records_the_outcome_end_to_end`, `rehearsal_write_note_uses_the_one_validator`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — kind shape and delivery.
    - Docs pages to create/edit:
      - README (`## Procedural memory`, delivery tiers table); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - **What changed.**
      - **Shape.** `MemoryProcedure` lives under `metadata.fabric.procedure` (`when`, `steps`, `preconditions`, and the system's `successes`, `failures`, `lastUsedAt`); `evidence` stays the note's existing field. The body is the text, then `Before: …`, then numbered steps, so recall, the trust scan and the byte cap read one text. Parsing fails closed: the field on another kind, or a malformed one, makes the note unreadable. An older procedure note reads unchanged.
      - **One validator** (`validateProcedureInput`, `ltm/procedures.ts`) serves `memory.insert` (lessons included) and Rehearsal's `write_note` (`PROCEDURE_INPUT_SCHEMA` is shared by both tool schemas); plan 221's Sleep job calls the same function through `remember`. A structured procedure needs 1–8 `evidence` ids (`ProcedureRequiresEvidenceError`, answered `procedure_requires_evidence`); Rehearsal writes are exempt because they cite STM records. Rehearsal grounding reads the text, steps and preconditions, not the rendered numbering (a first version refused every structured write as `ungrounded`).
      - **Security.** The whole body passes `scanScopedMemoryContent`. `readsAsPolicyBypass` (`--no-verify`, `--dangerously*`, bypassing or skipping approval, policy, hooks, review or the sandbox, "without asking/approval/confirmation") quarantines the note: candidate status plus the `policy-bypass` flag, never delivered.
      - **Delivery** (`ltm.delivery.procedures`, default `false`; `{ maxPerTurn: 1, budgetTokens: 300 }`). One metadata scan of the project and user scopes per memory write version builds the index (procedures with `when`, unflagged, not failing, active). A render with no new path, tool, turn or scope returns the cached block with no scan. The context is the latest user turn (`task`), paths the session touched (the same `tool.started` path tracker the path cues use), tools the session ran, and the session recall scope (`scope`). The block is a tail block (`fabric-procedures`, `UNTRUSTED_ENVELOPE`), never the prefix; a delivered id joins the citation tracker. A matching candidate gets the pointer line inside `FabricProbation.allowance()` (new `allowance`/`spend`), never its body.
      - **Outcomes.** Not from STM records: on `turn.completed`, `settle` reads the transcript after the delivery for the first outcome command (`TRANSCRIPT_SIGNAL_PATTERNS.outcomes`: test, build, commit…; new `outcomeResults`), so it works with STM and Rehearsal off. A tool result with no error is a pass. A pointer counts only after a later `memory.read` naming the id. `lifecycle.recordProcedureOutcome` increments the counter, sets `lastUsedAt` and adds `procedure-failing` (audit verb `flagged-failing`) when `failures > successes` after ≥ 3 uses; a pass also runs `recordUses` (one use toward verification). `storageStrength` adds `successes` to the helpful term and `failures` to the harmful term.
    - **Decay per kind: kept, with an owner flag.** `scripts/memory-bench/decay-fit.mjs` recalled every answerable key of plan 219's 7 lifecycle stores at each project's real scope clock (project clock 8, use ages 0–6) under the shipped table, one shared 0.4 and a 4 × 4 `episode` × `procedure` grid. All 18 arms tie on all 138 rows (hit@5 1.0, recall@32 1.0, shown coverage 0.8482): the fixture is saturated, so it fixes no fitted value and shows the single value non-inferior only at a ceiling. The table also paces archiving and capacity eviction (`lifecycle/{archive,capacity}.ts`), which the fit does not measure, so `DEFAULT_DECAY` stays unchanged. Recorded in `dispositions.json` (the decision record's Final disposition column) and `220/decay-fit.json`; collapsing the table is an owner call, re-read at gate M-4 (Task 8), which already owns the row's final disposition.
    - **Findings for later tasks.**
      - Task 3: the counters are `note.procedure.successes`/`failures` (uses = their sum); sessions used is the existing `useSessions`. `graduated` must also leave the delivery index, which today keeps only unflagged procedures, so a `graduated` flag or field must be filtered in `delivery/procedures.ts` (amended below).
      - Task 7: probes 1–2 can drive `createFabricProcedures` directly over the fixture store; the fixture needs procedure notes with `when` (amended below).
      - `session/workers/rehearsal.ts` now imports a runtime value (`PROCEDURE_INPUT_SCHEMA`) from `ltm`, the first one; `ltm` still imports nothing from session.
    - **Golden re-pin.** `removal-byte-identical.json` `0070f283…` → `75d93b30…`, stable on regeneration. `memory.insert`'s schema and description grew, so every tool-schema, request and message hash (the `Available tools` system line) changed in both presets; the context blocks are unchanged (`5aec1a4e…`). Dated entries in `210/slimmed/record.json` and `216/preservation.json`; preservation resealed (`288c81d7…` → `c7ad5e98…`).
    - **Baseline diff (`@arnilo/prism-memory-system`, additive):** added `MemoryFabricProceduresConfig`, `MemoryProcedure`, `MemoryProcedureInput`, `MemoryProcedureWhen`; `MemoryNote` and `MemoryNoteMetadata` gain `procedure?`; `MemoryFabricRememberInput` gains `when?`, `steps?`, `preconditions?`; `MemoryFabricConfig.delivery` gains `procedures?` and `ResolvedMemoryFabricConfig.delivery` gains `procedures`. No removals. The other packages' baselines were left as they were (their pending diffs belong to other work). The gate's remaining reds are pre-existing: version `ranges` bumps, the kernel size budget, the `@arnilo/prism-ai` tarball budget.
    - **Ledger.** New row `delivery.procedures` (unmeasured; gate M-4's `+procedural` arm), `defaults.json` gains `delivery.procedures: false`; feature ledger 117 rows, decision record rebuilt.
    - **Checks.** `procedures.test.ts` 10/10; memory package 904 pass / 0 fail; `scripts/memory-bench` 887 pass, the 2 record tests fixed by the reseal; `docs.test.ts` examples demo passes alone (29.8 s; it hit the 60 s cap under the parallel run); `bun run typecheck` clean; `feature-ledger --check` and `decision-record --check` current. No retired name, so no sweep.

- [x] Task 3: Skill graduation — a mature procedure becomes a proposed skill
  - Amended 2026-12-06 (Task 1 findings); these criteria add to the ones below:
    - **The reference host gains a skills directory.** Today it wires none. `apps/prism-agent` adds one (`<workspace>/.prism/skills`, listed in `skills.dirs`). The accept handler writes `<dir>/<name>/SKILL.md` and then calls `agent.reload()` at the next idle point (never mid-run). The new skill therefore enters the catalog prefix once, at a session boundary.
    - **Name collisions fail before the write.** A taken name gives `skill_conflict` at the next assembly and fails it closed. The handler therefore checks the effective skills (`agent.skills`) and refuses a taken name. The procedure is then recorded `proposed` with the reason.
    - Tests added: `accept_handler_refuses_a_taken_skill_name`, `accepted_skill_appears_after_reload_not_mid_run`.
  - Amended 2026-12-06 (Task 2 findings): the counts are `note.procedure.successes` and `failures` (uses = their sum) and sessions used is `useSessions`. A graduated procedure must leave `ltm/delivery/procedures.ts`'s index (it keeps only unflagged, non-failing procedures today), and the test `accepted_skill_written_by_host_and_procedure_marked_graduated` also checks it is no longer delivered.
  - Acceptance Criteria:
    - Functional: **Eligibility.** A procedure is eligible when all of these hold:
      - `verified`, not flagged;
      - `successes ≥ ltm.skills.minSuccesses` (5);
      - used in `≥ ltm.skills.minSessions` (3) sessions;
      - `failures / uses ≤ 0.2`.
    - Functional: **Proposal.**
      - `memory:skills:propose` lists eligible procedures; Sleep also calls it (plan 221).
      - For each, the package renders a `SKILL.md` draft in the Agent Skills format (name, description, `metadata.prism-source: memory`, the procedure's steps and when-clause, evidence ids). It never writes it itself.
      - It asks the host through `host.ui` `confirm` with the draft. On accept, the host's handler (a documented `memory.system.onSkillAccepted` callback, or the reference host's skill directory) writes it.
      - `unavailable`, deny, dismiss or a throw leaves the procedure as is and records `proposed`.
    - Functional: **After graduation.** The procedure is marked `graduated { skill: name }` and is no longer cue-delivered (the skill replaces it). Its evidence stays. Forgetting the procedure does not delete a written skill; the README says so.
    - Performance: Proposals cost no model call: the draft is a template over the procedure.
    - Code Quality: A template in one module. A test checks the draft against the skill frontmatter parser (plan 190).
    - Security:
      - A person confirms every skill.
      - The draft passes the trust scan, and skill names are sanitised.
      - The package never writes outside its own store.
  - Approach:
    - Documentation Reviewed:
      - Task 1 findings;
      - `docs/tools.md` (skills);
      - plan 190 (frontmatter parser);
      - plan 215 module-skills tasks.
    - Options Considered:
      - Auto-install skills. Rejected: skills enter the cached catalog prefix and steer behaviour, so a person decides.
    - Chosen Approach:
      - Propose, confirm, and let the host write.
    - API Notes and Examples (amended in execution: package config is JSON only, so the handler is a service, not a config callback):
      ```ts
      memorySystem({ ltm: { skills: { minSuccesses: 5, minSessions: 3 } } });
      // A host package provides the accept handler; the memory system looks it up at call time.
      prism.services.provide(MEMORY_SKILL_ACCEPT_SERVICE, async (draft) => { /* write <dir>/<name>/SKILL.md */ return { written: true }; });
      ```
    - Files to Create/Edit (as executed 2026-12-06):
      - `packages/memory/system/src/ltm/skills.ts` (new: config, eligibility, the one draft template, the propose flow, the command) and `ltm/__tests__/skills.test.ts` (new);
      - `ltm/{procedures,delivery/procedures,lifecycle/index,config,index,exports,public}.ts`, `ltm/__tests__/root-exports.test.ts`;
      - `apps/prism-agent/src/host/{skills,coding}.ts` (new accept handler and idle-point reload) and `src/__tests__/skill-graduation.test.ts` (new);
      - README (`## Skill graduation`, stability rows); `apps/prism-agent/README.md`; root and memory CHANGELOGs; baseline;
      - `scripts/memory-bench/{feature-ledger-features.mjs,defaults.json}`; `docs/_evidence/memory-bench/210/{feature-ledger.json,decisions.json,decisions.md}`.
    - References:
      - design §5.6.2.
  - Test Cases to Write:
    - `eligible_procedure_proposed_with_valid_skill_frontmatter`.
    - `host_unavailable_or_deny_leaves_procedure_proposed`.
    - `accepted_skill_written_by_host_and_procedure_marked_graduated`.
    - `package_never_writes_skill_files`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — command, config, host callback.
    - Docs pages to create/edit:
      - README; `apps/prism-agent/README.md` (skill graduation); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **What changed.**
      - **Eligibility** (`skillIneligibility`, `ltm/skills.ts`): `verified`, no flag, `procedure.successes ≥ ltm.skills.minSuccesses` (5), `useSessions ≥ ltm.skills.minSessions` (3), `failures / (successes + failures) ≤ 0.2`, not graduated. New config `ltm.skills { minSuccesses, minSessions }` (tuning, experimental tier; `defaults.json` entry).
      - **Draft** (`renderSkillDraft`, one template): every frontmatter value is a double-quoted scalar (`name`, `description`, `metadata.prism-source: "memory"`, `prism-procedure`, `prism-evidence`), so note text cannot open a key. The body has `## When to use`, `## Before you start`, `## Steps` and `## Evidence` (counts and evidence ids). The name comes from the note's `key` or first line, sanitised to `[a-z0-9-]{1,64}`, else `procedure-<id>`. The body is redacted and the whole draft must pass `scanScopedMemoryContent`. There is no model call.
      - **Propose** (`memory:skills:propose { id?, list? }`; `createSkillGraduation().propose()` is the entry plan 221's Sleep calls). A name the agent's effective skills already hold (`prism.skills.get`) is refused before anyone is asked. Then one `host.ui` `confirm` carries the whole draft. On accept the package looks up the host's handler at call time, as the `memory.system.onSkillAccepted` service (`MEMORY_SKILL_ACCEPT_SERVICE`). The procedure is marked graduated only when the handler answers `{ written: true }`.
      - **What is recorded.** A graduation is a `MemoryProcedure.skill` field (`{ state: "graduated" | "proposed", name, at, reason? }`, parsed fail-closed), written by `lifecycle.recordSkillProposal` (audit verbs `skill-graduated`, `skill-proposed`) inside the lifecycle write queue. These outcomes record `proposed` with their reason and keep the procedure eligible: `unavailable` (no UI, or a throwing UI), `denied`, `dismissed`, `no_handler`, `handler_failed`, a handler's own reason, `skill_conflict` and `trust_scan`.
      - **Delivery.** A graduated procedure leaves `ltm/delivery/procedures.ts`'s index, and `onGraduated` invalidates the index. Its evidence and counters stay. Forgetting it leaves the skill (README).
      - **Reference host** (`apps/prism-agent/src/host/skills.ts`). With `memory` set, the coding worker creates and lists `<workspace>/.prism/skills` in `skills.dirs`, and a host package provides the handler:
        - it refuses a name outside `[a-z0-9-]`, a name an effective skill has, and an existing directory (`mkdir` without `recursive`, then `writeFile` with `wx`), so nothing is overwritten;
        - it tracks `run.started`/`completed`/`failed`/`suspended` and calls `agent.reload()` at the end of a run with no other run active;
        - it never reloads inside the handler, because the proposing command is still recording the graduation then; a refused reload is retried at the next run end.
    - **Deviation from the written approach.** The `onAccepted` config callback in the plan's example cannot exist: package config is JSON only, so a function in it fails with `config_invalid` (`docs/packages.md`, "Config is JSON only"). The host also cannot reach a package service directly. The documented `memory.system.onSkillAccepted` is therefore a service that a host package provides, and the API example above is amended.
    - **Findings for later tasks.**
      - Plan 221's Sleep can call `createSkillGraduation().propose()`. On an unattended run with no `HostUi` every proposal records `unavailable`, which is the intended fail-closed outcome.
      - A skill a person accepts outside any run (the host runs the command between runs) joins the catalog at the end of the next run, not before it. A new agent reads the directory at creation.
    - **Baseline diff (`@arnilo/prism-memory-system`, additive):**
      - added `MEMORY_SKILL_ACCEPT_SERVICE`, `MemoryFabricSkillsConfig`, `MemoryProcedureSkill`, `MemorySkillAcceptHandler`, `MemorySkillAcceptResult`, `MemorySkillDraft`, `MemorySkillProposal`;
      - `MemoryFabricConfig` gains `skills?`, `ResolvedMemoryFabricConfig` gains `skills`, and `MemoryProcedure` gains `skill?`;
      - no removals.

      The update also rewrote `arnilo__prism-extensions.txt` with another plan's pending `AuditCursor.pageOffset` diff (plan 241 Task 7); that file was restored to its prior state. The gate's other reds are pre-existing: version `ranges` bumps, the kernel size budget, and the `@arnilo/prism-ai` tarball budget.
    - **Ledger.** New row `lifecycle.skill-graduation` (unmeasured; a person-confirmed command, not a gate M-4 arm), listed in `POST_210_CANDIDATES` with no probe. The feature ledger has 118 rows; the decision record was rebuilt and `--check` is current.
    - **Golden.** Unchanged: a command is not model-visible, and the tool schemas did not move.
    - **Checks.**
      - `skills.test.ts`: 4/4. `skill-graduation.test.ts`: 2/2.
      - Memory package: 908 pass / 0 fail. `apps/prism-agent`: 81 pass / 0 fail. `prefix-stability.test.ts`: 22/22.
      - `feature-ledger`, `decision-record` and `calibrate` tests: 18/18.
      - `scripts/memory-bench`: 824 tests, 0 fail. `docs.test.ts`: 69/69.
      - `bun run typecheck` clean; biome clean on the changed files.
    - **Sweep.** No retired name, so no sweep was needed.

- [x] Task 4: Conditioned responses — escalate-only triggers with acquisition and extinction
  - Amended 2026-11-13 (owner, memory evaluation; design §14): **conditional on R1.**
    - This task starts only if `owner-gate-m3.json` records R1 as `pass`.
    - Otherwise it is not built in this plan. The executor marks it `Deferred by the 2026-11-13 amendment (R1 <value>)`, writes a P2 backlog entry for the post-0.13.0 memory track, and records the criteria amendment that lists row L2 as `deferred` under an owner decision (`l2Deferred`, the `m1S3Deferred` convention), so gates M-4 and A do not read an unbuilt mechanism as a miss.
    - Until then, a user's "whenever X, do Y" keeps reaching the agent as a standing rule through rule capture, as today.
  - Amended 2026-12-04 (plan 219.3); this criterion adds to the ones below:
    - **A trigger never matches by similarity.** Matching stays the literal, glob, phrase and signature forms below, whatever `ltm.retrieval.dense` is set to. A trigger can raise an approval, so a near-meaning match would raise asks nobody can predict or audit. Test added: `trigger_matching_never_reads_the_dense_index`.
  - Amended 2026-12-06 (Task 1 findings); these criteria add to the ones below:
    - **The `tool.call` handler never throws.** The kernel turns a throw in a `tool.call` handler into a deny, and decide hooks cannot set `onError: "ignore"`. The handler catches every internal error, abstains (returns `undefined`), and records one `status.note`. The trigger's `context.build` registration sets `onError: "ignore"`, or catches its errors, so a fault cannot fail the run. Test added: `trigger_handler_fault_abstains_never_denies`.
    - **Error signatures come from `tool.completed`, not a `tool.result` transform.** A `tool.result` transform is stored in the transcript and shown inside tool output. The package observes `tool.completed` (`status`, `result`, `reason`) and delivers the reminder in the `context.build` tail on the next request.
    - **The ask names its source.** The kernel's confirm carries no `package` field, so the `ask` text starts with `memory trigger [<id>]:`. When an approval gate already prompts for the same call, the person is asked twice; the README documents this. When another handler's `ask` wins (first in priority order), the trigger text is lost from the confirm, so the trigger also adds its `remind` tail line on that call.
    - **Headless runs.** On a run with no `HostUi` or with `interactive: false`, a `require-approval` trigger suspends the call, or denies it under `approvals: "deny"`. The README states this beside `ltm.triggers.allow`.
  - Acceptance Criteria:
    - Functional: **Shape.** `kind: "trigger"`: `{ cue: { on: "tool.call" | "tool.result" | "user-turn" | "path", match }, response: "remind" | "suggest" | "require-approval", text, strength, pairings, misses, evidence, origin }`. The `match` forms are:
      - a tool name plus an argument pattern (literal or bounded glob, never an arbitrary regex);
      - an error-signature hash (normalised from the result);
      - a phrase (exact, case-folded);
      - path globs.
    - Functional: **Firing, with no model call:**
      - `tool.call` with `require-approval` returns `{ ask }` with the trigger text. Without a `HostUi` or on a non-interactive run, it resolves exactly as the kernel's documented `ask` handling does. It never returns `deny`, `allow`, `rewrite` or `respond`.
      - `tool.call` or `tool.result` with `remind`/`suggest` adds one tail line on the next request.
      - `user-turn` and `path` add a tail reminder.

      At most `ltm.triggers.maxPerTurn` (2) fire per turn, highest strength first.
    - Functional: **Escalate-only (I10), enforced in code.**
      - A trigger cannot weaken a host or approval decision: deny wins in the kernel.
      - A trigger cannot be authored by tool output: `origin` must be a user statement, a lesson, a Rehearsal write citing ≥ 2 failure events, or Sleep (plan 221).
      - The host can cap responses (`ltm.triggers.allow: ["remind", "suggest"]` removes `require-approval`) or turn triggers off.
    - Functional: **Acquisition (in session).**
      - An explicit user statement ("whenever you run X, do Y", "never X without asking") becomes a proposed trigger through the existing rule-capture confirmation, a `host.ui` confirm.
      - A lesson with a failure signature becomes a candidate trigger.
      - Rehearsal may write one from ≥ 2 identical failure events in an episode.
      - Candidates fire only as `remind` until verified.
    - Functional: **Extinction.**
      - A fire followed, within the cue's window, by the outcome the trigger guards against counts a pairing; no such outcome counts a miss.
      - Strength decays with misses, and a trigger with `misses ≥ ltm.triggers.extinctAfter` (5) and no pairing since is extinguished: archived, not deleted.
      - A later pairing revives it (spontaneous recovery is not modelled).
    - Performance: Matching is a bucketed literal/glob check per tool call and per result; no store query per call, because the index is built per session epoch. The README states the per-call overhead (measured) and the `ltm.triggers: false` default.
    - Code Quality: One matcher module shared by firing and Sleep's acquisition (plan 221). No arbitrary regex (ReDoS).
    - Security:
      - Escalate-only, with tests that a trigger cannot produce allow, deny, rewrite or respond.
      - Trigger text passes the trust scan, and the tail line stays in the untrusted envelope.
      - Capture needs confirmation.
  - Approach:
    - Documentation Reviewed:
      - Task 1 findings;
      - `docs/hooks.md:89-124`;
      - `src/ltm/delivery/{rules,cues}.ts` (rule capture);
      - design §5.6.2, I10.
    - Options Considered:
      - Triggers that deny. Rejected (I10): learned memory must not be able to block work on its own authority.
      - Model-judged firing. Rejected: conditioning is the no-deliberation path; the cost per tool call would be prohibitive.
    - Chosen Approach:
      - Deterministic matching with ask-or-remind responses, and evidence-driven strength.
    - API Notes and Examples:
      ```json
      { "kind": "trigger", "cue": { "on": "tool.call", "match": { "tool": "bash", "args": "git push*--force*" } }, "response": "require-approval", "text": "Force-push rewrote shared history on 2026-10-30; confirm first." }
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/ltm/{triggers,triggers-match,types,delivery/rules,context,index}.ts` and tests;
      - `src/session/workers/rehearsal.ts`;
      - README (`## Conditioned responses`, cost); CHANGELOG; baseline.
    - References:
      - design §5.6.2.
  - Test Cases to Write:
    - `require_approval_trigger_returns_ask_only`.
    - `trigger_cannot_allow_deny_rewrite_or_respond`.
    - `host_deny_wins_over_trigger`.
    - `tool_output_cannot_author_a_trigger`.
    - `candidate_trigger_fires_only_as_remind`.
    - `misses_extinguish_and_pairing_revives`.
    - `matcher_rejects_unbounded_patterns`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new kind and hooks.
    - Docs pages to create/edit:
      - README (`## Conditioned responses`); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Built.** R1 reads `pass` in `docs/_evidence/memory-bench/219/gates/owner-gate-m3.json`, so the task was not deferred.
    - **What changed.**
      - **Matcher** (`ltm/triggers-match.ts`, the module Sleep will share).
        - Bounded literal globs: `*` and `?` only, 1–200 characters, at most 8 `*`, at least 3 literal characters, one line. Matching is a two-pointer scan over at most the first 4,096 characters, after a native substring check for the pattern's longest literal. There is no regex.
        - Error signatures: `normalizeErrorText` strips numbers, ids, paths and quoted values from the first lines, and `errorSignature` takes 12 hex characters of a sha256.
        - Phrases are exact, case-folded and on word boundaries. Path globs reuse the procedure path matcher.
      - **Shape** (`ltm/triggers.ts`, `ltm/types.ts`).
        - The `trigger` kind joins `MEMORY_NOTE_KINDS`, with `MemoryTrigger` stored as `{ cue, response, origin, guards?, pairings, misses, streak, lastFiredAt?, extinctAt? }`.
        - The note's text is the trigger text. Strength is derived: `(1 + pairings) / (2 + pairings + misses)`.
        - Evidence uses the note's `evidence`, which a lesson must cite.
        - `memory.insert` refuses the kind through its schema enum, and any origin outside `user | lesson | rehearsal | sleep` fails with `TriggerOriginError` (`trigger_origin`). The `rehearsal` origin must match `generatedBy: "rehearsal"`.
        - `require-approval` is accepted only with a `tool.call` cue.
      - **Firing** (`ltm/delivery/triggers.ts`, `createFabricTriggers`).
        - One metadata scan and one text read of the project and user scopes per memory write version build an index (at most 256 verified or candidate triggers, extinct ones kept for revival), bucketed by tool name and by error signature.
        - `onToolCall` is cached per call id. `decideTriggerToolCall` reduces any result to `{ ask }` or `undefined` and catches every fault (one `status.note`).
        - Every fire, an ask included, adds a tail line on the next request (`fabric-triggers`, untrusted envelope, rendered inside `context.build`'s try/catch). At most `maxPerTurn` fire, strongest first. A candidate fires as `remind` only, and `allow` steps a capped response down `require-approval → suggest → remind`.
        - Error signatures come from `tool.completed`, and `onPaths` runs on `tool.started`.
      - **Extinction.** A fire opens a watch over the next `window` (3) completed calls; a `tool.call` fire's own call is the first. A failure in the window (with the `guards` signature, when one is set) is a pairing. A window that closes, or a run that ends after at least one call, is a miss. A call the person refused settles nothing.
        - `lifecycle.recordTriggerOutcome` updates the counters in the lifecycle write queue. `extinctAfter` (5) misses in a row archive the note (`trigger-extinguished`), and a later pairing revives it (`trigger-revived`). Both invalidate the index.
      - **Acquisition.**
        - User statements: rule capture (`delivery/rules.ts`) now also runs when only triggers are on. "never X without asking" and "ask me before X" give `require-approval`; "whenever you run X, Y" gives `remind` with the text Y. The trigger is written as a candidate and verified on the person's yes.
        - Lessons: a `memory.insert` with tag `lesson` right after a recorded failure becomes a candidate `remind` trigger on that failure's signature and tool, with `guards` set and the lesson as evidence.
        - Rehearsal: `write_note` gains `kind: "trigger"`, `cue` and `response`; the gate refuses a trigger as `ungrounded` unless the cited records hold at least 2 identical failures (`REHEARSAL_TRIGGER_MIN_FAILURES`, counted with habituated `count`).
      - **Config.** `ltm.triggers` is `false` by default; `true` gives `{ maxPerTurn: 2, allow: all three, extinctAfter: 5, window: 3 }`. All fields are experimental (README rows, `defaults.json`). `DEFAULT_DECAY` gains `trigger: 0.4`, a ranking value only; the decay fit was re-run and every arm still ties.
      - **Measured cost** (256 triggers indexed, 128 on the called tool): 0.07 ms per call for a 42-character command, under 0.1 ms for a 4,000-character one, and about 14 ms per index build. Before the longest-literal check, a 3,400-character command cost 1.6 ms per call.
    - **Deviations from the written approach.**
      - A captured "git push --force" becomes `*git*push*--force*` (the stated words in order), because a literal `*git push --force*` missed `git push origin main --force`.
      - "never X without asking" read as a policy bypass under procedure quarantine. `triggerReadsAsPolicyBypass` strips that negated form before the check, and the rest of the quarantine is unchanged.
      - Watches live in memory per session, so a fire before a session restore decides nothing (README).
      - The Rehearsal prompt is unchanged; only the `write_note` schema descriptions name the new fields, so the Rehearsal golden stays put.
      - `trigger_matching_never_reads_the_dense_index` was not written: plan 219.3 dropped the dense leg (amendments 22–23), so there is no dense index to read.
      - Stated triggers are captured from the archived user turn, so they need `ltm.exchanges`. Without it, one `info` note says so; lessons and Rehearsal still write triggers.
    - **Findings for later tasks.**
      - Task 6 can reuse `effectiveResponse`'s ladder to raise a response one level, capped by `allow`. The trigger ask is resolved by the kernel, so a refusal arrives as `decision.resolved` deny. A `blocked` `tool.completed` whose reason starts `memory trigger [` is the trigger's own and must not count as severe.
      - Task 7's probes can drive `createFabricTriggers` with a store's `scanMetadata` and `lifecycle.recordTriggerOutcome` directly, as `triggers.test.ts` does. The benign-replay false-trigger rate is the count of `onToolCall` fires over the replay's calls.
      - Task 8: the `+triggers` arm sets `ltm.triggers: true` and `ltm.exchanges` on.
    - **Baseline diff (`@arnilo/prism-memory-system`, additive):**
      - added `MemoryFabricTriggersConfig`, `MemoryTrigger`, `MemoryTriggerCue`, `MemoryTriggerInput`, `MemoryTriggerOrigin`, `MemoryTriggerResponse`;
      - `MemoryNoteKind` gains `"trigger"`;
      - `MemoryNote` and `MemoryNoteMetadata` gain `trigger?`, `MemoryFabricRememberInput` gains `trigger?`, `MemoryFabricConfig` gains `triggers?`, and `ResolvedMemoryFabricConfig` gains `triggers`;
      - no removals.

      As in Task 3, the update also rewrote `arnilo__prism-extensions.txt` with plan 241 Task 7's pending diff, and that file was restored. The gate's other reds are pre-existing: version `ranges`, the kernel size budget, and the `@arnilo/prism-hosts` and `@arnilo/prism-ai` tarball budgets.
    - **Budget.** The `memory-system` bundle budget in `scripts/budgets.json` was rebaselined with a dated reason: packed 524097 → 567467 bytes, unpacked 1896317 → 2059686 bytes. That covers Tasks 2–4 since plan 219.3 Task 10. There is no new dependency.
    - **Ledger.** New row `delivery.triggers` (config `fabric:triggers*`, unmeasured, gate M-4 row L2), listed in `POST_210_CANDIDATES`. The ledger now has 119 rows. The decision record was rebuilt, and both `--check` runs are current. The ledger test's pinned kind list now includes `trigger`.
    - **Golden.** Unchanged: the tail block appears only with triggers on, and the `memory.insert` schema did not move.
    - **Checks.**
      - `triggers.test.ts`: 12/12 (the seven planned tests plus `trigger_handler_fault_abstains_never_denies`, `user_statement_becomes_an_approval_trigger_the_kernel_confirms_and_headless_runs_deny`, `at_most_max_per_turn_fire_strongest_first`, `acquisition_from_statement_lesson_and_rehearsal` and `lesson_after_a_failure_becomes_a_candidate_trigger_that_reminds_on_the_same_error`).
      - Memory package: 920 pass / 0 fail. `apps/prism-agent`: 81 pass / 0 fail. `prefix-stability.test.ts`: 22/22. `docs.test.ts`: 69/69.
      - `scripts/memory-bench` (`--timeout=0`): 824 tests, 0 fail (821 pass, 3 skipped).
      - `bun run typecheck` is clean, and biome is clean on the changed files.
    - **Sweep.** No retired name, so no sweep was needed.

- [x] Task 5: Priming — scope pre-activation, exemplar priming, and one delivery config
  - Amended 2026-11-29 ([plan 218.4](218.4-Phase-11-Part-O19.4-Memory-System-Remove-Working-Memory.md) Task 6): confirmed by plan 218.4 Task 1 decision 1 that scope pre-activation reads only the scope text (`memory:scope`, `setScope`), which stays. Step progress, `neededLater` and look-ahead were removed with WM and are not read here.
  - Amended 2026-11-13 (owner, memory evaluation; design §14):
    - Scope pre-activation and the one delivery config are built as written. The pre-activation block stays verified-only; candidates reach the agent only through plan 219 Task 5's probation channel in the tail.
    - **Exemplar priming is conditional on R1**, as Task 4 is. If R1 did not pass, `priming.exemplar` is not built and goes to the same backlog entry.
  - Acceptance Criteria:
    - Functional: **One config.** `ltm.delivery.priming` gathers the existing priming mechanisms under one documented section, with their fields moved (no alias): directory, standing rules, path cues and the passive tail. The recency prior R stays a term of plan 219.1's activation (`ltm.retrieval.terms.retrieval`). `ltm.delivery.priming: false` turns all the delivery mechanisms off and sets the `priming` activation term to 0.
    - Functional: **Priming as activation.** Notes in the scope pre-activation block, and the exemplar episode, get plan 219.1's `priming` activation term for the epoch. Query recall therefore favours what the episode primed, inside the band (I13), with no extra query.
    - Functional: **Scope pre-activation.**
      - At episode start (a scope set, or the first context build of a session with a configured scope), the package runs one lexical recall over the scope text and builds a `memory-priming` block in the prompt prefix.
      - The block holds up to `priming.scope.maxTokens` (400) of verified semantic notes and procedures, as `[id] text` lines.
      - It is pinned for the session epoch, like the rules block (I7), and rebuilt only on a scope change, compaction or retraction.
      - It is de-duplicated against the rules block and the cues.
    - Functional: **Exemplar priming** (opt-in, `priming.exemplar: true`): one past successful `episode` whose scope or title matches the new scope best is shown as a single pointer line (`[id] episode <title> — memory.read id`) in the priming block. Its body is never inlined.
    - Functional: **Measurement hooks.** The work-outcome runner can toggle priming per arm, for L3.
    - Performance:
      - The scope pre-activation costs one recall query per epoch and no model call.
      - The prefix stays byte-identical within an epoch (`prefix-stability.test.ts` case).
      - The README states the token cost and the default.
    - Code Quality: Field moves have no alias. `stability.test.ts` is updated, and the baseline regenerated.
    - Security: Only verified, unflagged, readable notes enter. The block passes the redactor and sits inside the untrusted envelope.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/delivery/{rules,cues}.ts`, `directory.ts`, `context.ts`;
      - plan 188.5 (delivery tiers);
      - plan 202 Tasks 4.11–4.15 (cache);
      - design §5.6.2.
    - Options Considered:
      - Priming as a stored kind. Rejected by the owner (recommendation 13): priming is activation, not content.
    - Chosen Approach:
      - One config over the existing mechanisms, plus scope pre-activation.
    - API Notes and Examples:
      ```ts
      memorySystem({ ltm: { delivery: { priming: { scope: { maxTokens: 400 }, exemplar: false, rules: { maxTokens: 600 }, cues: { maxPerTurn: 2 } } } } });
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/ltm/{delivery/priming,delivery/rules,delivery/cues,directory,context,config}.ts` and tests;
      - `src/ltm/__tests__/prefix-stability.test.ts`;
      - `scripts/memory-bench/work-outcome/**` (arm toggle);
      - `apps/prism-agent/**` (config field moves);
      - README (`## Priming`, delivery tiers); `docs/migrate-to-0.13.md`; CHANGELOG; baseline.
    - References:
      - design §5.6.2.
  - Test Cases to Write:
    - `scope_preactivation_block_pinned_per_epoch`.
    - `preactivation_rebuilt_only_on_scope_change_compaction_or_retraction`.
    - `exemplar_pointer_only_no_body`.
    - `priming_false_turns_every_mechanism_off`.
    - `primed_notes_lifted_inside_band_only`: fails if a primed note overtakes a hit more than `priorBand` more relevant.
    - `moved_delivery_fields_validate_and_old_fields_fail_named`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config moves and a new block.
    - Docs pages to create/edit:
      - README; `docs/migrate-to-0.13.md`; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Built in full.** R1 reads `pass` (as in Task 4), so exemplar priming was built too.
    - **What changed.**
      - **One config** (`ltm/delivery/priming.ts`, `ltm/config.ts`).
        - `ltm.delivery.priming` holds `directory`, `rules`, `cues`, `inject` (moved with no alias), plus the new `scope` (`false | { maxTokens }`, default `{ maxTokens: 400 }`) and `exemplar` (default `false`).
        - The old top-level keys stay in the schema with only a description, so any value fails with the named `MemoryValidationCode` `priming_fields_moved`, which says where the field moved.
        - `delivery.priming: false` turns all six mechanisms off and sets `retrieval.terms.priming` to 0.
        - Preset expansion now merges `delivery` per field. The presets' own fields moved under `delivery.priming`, and `memory.status` reports `delivery.priming.<field>` as overridden. `CONVERSATIONAL_PRESET_REVISION` went 1 → 2 and `CODING_PRESET_REVISION` 2 → 3, because a new prefix block is a delivery change.
      - **Scope pre-activation** (`createFabricPriming`, `createFabricContext`).
        - With a scope (STM's `sessionRecall.scope`, which comes from `scope.text` or `memory:scope`), the first context build of an epoch runs one lexical recall over the scope text: kinds fact, preference, decision and procedure; `topK` 24; no archive.
        - Only verified, active, unflagged notes enter: no harmful evidence, no reconsolidation mark, and a term share of at least 0.2. Notes already in the rules block are skipped.
        - The block is `[id] text` lines, passed through the redactor, up to `scope.maxTokens`, titled `Primed memory` with source `memory-priming`, inside the untrusted envelope.
        - It is pinned in the epoch snapshot and rebuilt only on a scope change, compaction (`refresh`) or retraction (the snapshot key). Cues, procedures and the passive tail exclude the primed ids.
        - A failed recall leaves the block out; an abort still propagates.
      - **Exemplar priming** (`exemplar: true`). The recall adds `episode`. The best-ranked verified episode with outcome `done` becomes one pointer line, `[id] episode <title> — memory.read <id>`, and its body is never inlined.
      - **Priming as activation.** `ActivationContext.primed` sets the `priming` term to 1 for the epoch's primed ids. Passive injection and `memory.recall` pass them (the `projection.primed(sessionId)` tools dependency, and `MemoryFabricRecallOptions.primed`), so a primed note can rise only inside `priorBand`.
      - **Cost.** One recall per epoch and no model call. Up to 400 prefix tokens, cached for the epoch; the README states the cost and the default.
    - **Deviations from the written approach.**
      - The block is de-duplicated against the rules block, which by default already shows verified facts, preferences, procedures and decisions of user and project scope. In a small store the priming block therefore adds little beyond the rules block. Its gain comes in stores where the rules block's 600 tokens run out, or with `rules: false`, which the prefix-stability case uses.
      - Scope pre-activation is on by default but reads a scope only through the STM tier (`sessionRecall.scope`). With no scope configured, nothing changes.
      - Rehearsal writes episodes as candidates, so an exemplar appears only once an episode is verified (I7: verified-only prefix).
      - The bench keeps its pre-move vocabulary. The frozen `work-outcome-criteria.json` arms, the ablation paths (`fabric.inject.*`) and the recorded arm specs name the fields at the top level. `scripts/memory-bench/priming-config.mjs` (`withPrimingFields`, `presetField`) is the only translation, and the product reads no old key. `replay.mjs`, `retrieval-bench.mjs` (the recall-config hash drops `delivery.priming.inject`, as it dropped `inject`) and `work-outcome/screen.mjs` (plan 209's tuning field `rules.maxTokens` maps to `delivery.priming.rules.maxTokens`) read the new shape.
      - `apps/prism-agent` set none of the moved fields, so it needed no change.
    - **Findings for later tasks.**
      - Task 7: the `memory-priming` block and `projection.primed(sessionId)` are the probe surface. `priming.test.ts` drives `createFabricContext` with a `{ delivery, scope }` priming argument and counts recalls per epoch.
      - Task 8 (row L3): the work-outcome arms are `full-r-scoped` (scope set, `delivery.priming.scope: false`, the control), `full-r-primed` (defaults) and `full-r-exemplar` (`exemplar: true`). Each scopes a session with its opening task line (`scope.text: "$session"`, `sessionScopeText`), which names no planted answer (`priming-arms.test.mjs`). `full-r` itself sets no scope, so the arms read before this task run unchanged.
    - **Baseline diff (`@arnilo/prism-memory-system`):**
      - added `MemoryFabricPrimingConfig`, `MemoryFabricPrimingScopeConfig` and `ResolvedFabricPrimingOptions`;
      - `MemoryFabricConfig` loses `inject`, `directory`, `rules` and `cues`, and its `delivery` gains `priming`;
      - `ResolvedMemoryFabricConfig` loses the same four fields, and its `delivery` gains `priming`;
      - `MemoryFabricRecallOptions` gains `primed?`;
      - `MemoryValidationCode` gains `"priming_fields_moved"`;
      - the two preset revision constants change value.

      As in Tasks 3–4, the update rewrote `arnilo__prism-extensions.txt` with plan 241 Task 7's pending diff, and that file was restored. The gate's other reds are pre-existing: version `ranges`, the kernel size budget, and the `@arnilo/prism-hosts` and `@arnilo/prism-ai` tarball budgets. The `memory-system` bundle stays inside its budget.
    - **Generated files.**
      - The ledger has a new row, `delivery.priming` (unmeasured, gate M-4 row L3), listed in `POST_210_CANDIDATES`. The passive-tail, precision, directory, rules, rule-capture and path-cue rows claim the `delivery.priming.*` paths and the retired top-level keys. `presetKeys` may now be dotted, and preset components expand `delivery.priming`. The ledger now has 120 rows, the decision record was rebuilt, and both `--check` runs are current.
      - `defaults.json` was regenerated from `defaultSnapshot()`.
      - The limits inventory gains `DEFAULT_PRIMING_SCOPE_TOKENS` (policy, `delivery.priming.scope.maxTokens`) and `PRIMING_SCOPE_CHARS` (format). Config paths moved, and `docs/limits.md` was re-emitted. The inventory check still reports 26 findings that predate this task, from Tasks 2–4 constants and plan 239 pendings.
    - **Checks.**
      - `priming.test.ts`: 7/7 (the six planned tests plus `preactivation_is_deduplicated_against_the_rules_block`). `prefix-stability.test.ts`: 23/23 (new case `scope_preactivation_prefix_is_identical_within_an_epoch`). `priming-arms.test.mjs`: 2/2.
      - Memory package: 928 pass / 0 fail (two tests pinned preset revision 1 and now read the exported constant). `docs.test.ts`: 69/69. `apps/prism-agent`: 80 pass / 1 fail. The failure is `external.test.ts` `host_adapter_passes_adapter_conformance` (`driver_unavailable: the stream-cli binary was not found`), which is unrelated to memory; the reference host sets no moved field.
      - `scripts/memory-bench` (`--timeout=0`): 826 tests, 0 fail (823 pass, 3 skipped), 1,086 s.
      - `bun run typecheck` is clean, and biome is clean on the changed files.
    - **Sweep.** Fields moved but no name was retired, so no sweep was needed. The old keys fail by name in the schema.

- [x] Task 5.1: Scope pre-activation and exemplar priming find notes by meaning (added 2026-12-04, owner request, from plan 219.3; conditional on its gate M-D) — **Dropped by plan 219.3 (2026-12-05): the dense leg failed its offline screen and the owner closed it; no code change**
  - Closed 2026-12-06: plan 219.3 Task 2's offline screen failed its registered rule (paraphrase hit@5 12.5 → 43.75, but Compact-Bench coverage fell about 4.5 points against a 2-point limit). The owner closed the dense leg (criteria amendments 22–23), so gate M-D never ran and there is no dense index or `ltm.retrieval.dense` config to build on. Nothing was built: no `dense` code, config key, `defaults.json` entry or ledger row exists in `packages/memory/system` or `scripts/memory-bench`. Task 5's lexical scope recall stays as written. The two amendments that depend on this task are dropped too: Task 7's probe 9 and Task 8's `+all+dense` arm (row D8). The text below is kept as the record of what was planned.
  - Why: the scope is prose a host or a person writes ("finish the billing migration"), and the notes it should prime were written in other words. Task 5 runs one lexical recall over that text, and nothing rewrites it. Plan 219.1's paraphrase set measured what that costs: hit@5 fell from 0.583 to 0.083 when a question was reworded.
  - Acceptance Criteria:
    - Functional: With `ltm.retrieval.dense.priming: true`, Task 5's one recall over the scope text takes both routes through plan 219.3 Task 5's one relevance. Exemplar priming's match of a past episode to the new scope uses the same recall. With the switch off, or with gate M-D's leg dropped, Task 5 behaves as written.
    - Functional: **The block's rules do not change.** Verified notes only, `priming.scope.maxTokens`, de-duplicated against the rules block and the cues, pinned for the epoch.
    - Functional: **Cache stability (I7).** The scope text is embedded once, before the block is built. If the embedder is unavailable then, the block is built from the lexical route and is not rebuilt when the embedder comes back; it changes only on a scope change, compaction or retraction, as Task 5 says.
    - Functional: The work-outcome runner can toggle the switch per arm, for D8.
    - Performance: One embeddings call per epoch and no chat-model call. The README states it and the default (off).
    - Code Quality: The priming module asks the recall surface; it does not read the dense index itself. One config switch, with its `defaults.json` entry and ledger row.
    - Security: A dense hit passes the same verified, unflagged and readable filters as a lexical one. A test seeds an unverified note nearest to the scope text and proves it does not enter the prefix.
  - Approach:
    - Documentation Reviewed:
      - Task 5; plan 219.3 Tasks 4–5 and its gate M-D record;
      - `src/ltm/__tests__/prefix-stability.test.ts`;
      - design §4 (I7, I9, I13, I18).
    - Options Considered:
      - A chat-model call that expands the scope into query terms. Rejected: a model call per epoch for what one embedding does, and its output would vary between runs of the same scope.
      - Dense for path cues and procedure `when` matching. Rejected: those match paths, tools and globs, where exact matching is the right behaviour.
    - Chosen Approach:
      - The same recall, with both routes, behind one switch.
    - API Notes and Examples:
      ```ts
      memorySystem({ ltm: { retrieval: { dense: { embeddings: { service: "embeddings" }, priming: true } } } });
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/ltm/{delivery/priming,config}.ts` and tests; `src/ltm/__tests__/prefix-stability.test.ts`;
      - `scripts/memory-bench/{work-outcome/**,defaults.json}` (arm toggle);
      - README (`## Priming`, cost); CHANGELOG; baseline.
    - References:
      - plan 219.3; design §5.6.2.
  - Test Cases to Write:
    - `reworded_scope_primes_its_verified_note_with_dense_priming_on`.
    - `prefix_is_byte_identical_within_an_epoch_when_the_embedder_recovers`: fails if the block is rebuilt mid-epoch.
    - `unverified_note_nearest_to_the_scope_never_enters_the_prefix`.
    - `dense_priming_off_is_task_5_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config switch.
    - Docs pages to create/edit:
      - README (`## Priming`); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: Sensitization — temporary caution after a severe failure
  - Amended 2026-11-13 (owner, memory evaluation; design §14): **conditional on R1 and on Task 4**, since its response raises the level of Task 4's triggers. If Task 4 is deferred, this task is deferred with it, in the same backlog entry.
  - Amended 2026-12-06 (Task 4): the level raise reuses `effectiveResponse`'s ladder in `ltm/triggers.ts`, capped by `ltm.triggers.allow`. Only verified triggers are raised, since a candidate stays `remind`. A refused trigger ask resolves in the kernel, so it arrives as `decision.resolved` deny. Its confirm text starts `memory trigger [<id>]:`, so Task 6 can tell it apart and apply the Task 1 rule that a trigger-caused block does not count.
  - Amended 2026-12-06 (Task 1 finding): `decision.resolved` deny covers only the asks the kernel resolved. An approval-package prompt that was dismissed, or a policy deny from approval or governance, reaches the agent as `tool.completed` with `status: "blocked"`. Both count as an approval denial. A `blocked` call whose reason comes from a memory trigger does not count. Test added: `approval_package_denial_seen_as_blocked_counts_as_severe`.
  - Acceptance Criteria:
    - Functional: **Severe failures**, from STM events and kernel events with no model call:
      - an approval denial (`decision.resolved` deny);
      - an `error` event matching the host's severe list (default: destructive git or file operations reverted, test-suite failure after an edit claimed done);
      - an explicit user correction with negative sentiment cues (the existing correction patterns).
    - Functional: **Response.**
      - For `ltm.sensitization.turns` (10) turns after a severe failure, triggers whose cue matches the failure's tool or path fire with one response level higher (`remind` → `suggest` → `require-approval`, capped by the host's `allow` list).
      - Elsewhere, one tail line reminds the agent of the failure (by event id).
      - The effect decays linearly to zero and never persists past the session.
    - Functional: **Escalate-only (I10).**
    - Performance: Event matching only. The README states the default and `ltm.sensitization: false`.
    - Code Quality: Shares the trigger matcher.
    - Security: Cannot remove friction; ends with the session.
  - Approach:
    - Documentation Reviewed:
      - Task 4;
      - `docs/events.md` (`decision.resolved`);
      - design §5.6.2.
    - Options Considered:
      - Persist sensitization to LTM. Rejected: lasting caution is a trigger, acquired with evidence (Task 4, plan 221).
    - Chosen Approach:
      - A session-scoped, decaying escalation.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit (as executed):
      - `packages/memory/system/src/ltm/{sensitization,delivery/triggers,config,public,index,scope/touched-paths}.ts`, `ltm/__tests__/sensitization.test.ts`. `session/flush.ts` needed no change: the windows live in the trigger delivery's per-session state, which `forget` drops at session end;
      - README (`### Sensitization`, config stability rows); CHANGELOGs; baseline; ledger row; `defaults.json`; limits inventory.
    - References:
      - design §5.6.2.
  - Test Cases to Write:
    - `denial_raises_related_trigger_level_for_n_turns`.
    - `sensitization_decays_and_ends_with_session`.
    - `sensitization_never_exceeds_host_allow_list`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config and behaviour.
    - Docs pages to create/edit:
      - README; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Built.** R1 reads `pass` and Task 4 was built, so the task was not deferred.
    - **What changed.**
      - **Module** (`ltm/sensitization.ts`): config resolution, the severe-failure classifier `severeToolCause`, `isNegativeCorrection`, the linear `sensitizationIntensity`, `triggerRelatesTo` (the one trigger matcher: a `tool.call` cue is tested against the failed call, a `tool.result` cue by tool name, a `path` cue against the paths the call named; a `user-turn` cue never relates), `sensitizedResponse` (one step up `effectiveResponse`'s ladder, `require-approval` only for a `tool.call` cue, then the `allow` cap; a candidate stays `remind`) and the tail line.
      - **Config.** `ltm.sensitization` is `true` by default (`turns` 10, `operations` and `tests` argument-glob lists, validated by the matcher's `boundedGlobProblem`, at most 32 each), and `false` turns it off. It acts only inside the trigger delivery, so with `ltm.triggers` off (the default) nothing runs. New public type `MemorySensitizationConfig`.
      - **Severe failures** (`createFabricTriggers`, `sensitization` and `root` options).
        - The trigger `tool.call` handler records each call's arguments by call id (at most 64 per session) before its index check, because a blocked call never reaches `tool.started`.
        - On `tool.completed`, a `blocked` call with `result.error.code` `hook_denied` is a denial. That covers a kernel-refused ask (`decision.resolved` deny always settles as this `blocked` event, with reason `Denied by host: <ask>`), an approval-package dismissal and a policy deny. A reason containing `memory trigger [` does not count, and neither do other blocked codes (`tool_call_not_dispatched` and the rest).
        - A failed call matching `operations` is `destructive`. A failed call matching `tests` after a successful `edit`/`write` in the same run is `test-after-edit`.
        - A user turn (not the session's first) matching a correction pattern and a negative cue is a `correction`, read in `render` when the turn changes.
      - **Response.** A window holds the event id (call id or user entry id), cause, tool, arguments, project-relative paths (`projectRelativePath`, now exported from `scope/touched-paths.ts`) and start turn. User turns are counted by the trigger tail's turn key. While the intensity `1 − elapsed/turns` is above 0, a related verified trigger fires raised (its line says `raised by a recent failure`) and ranks by strength plus intensity under `maxPerTurn`. One caution line per open window (at most 4) follows the fired lines in the `fabric-triggers` tail block, inside the untrusted envelope. It carries no tool output, only the id, cause, a validated tool name and the intensity.
      - **Session-bound.** Nothing is stored. The windows sit in the delivery's per-session state, dropped by `forget` at session end and absent after a restore.
    - **Deviations from the written approach.**
      - The severe sources are read from `tool.completed`, not from `decision.resolved` directly: the event carries only call ids, and every deny it reports settles as a `hook_denied` `blocked` completion that names the tool and reason. The planned `decision.resolved` case is covered by that path, which the end-to-end test drives through the kernel.
      - "Destructive git or file operations reverted" is read as a destructive operation that failed. A successful one that was later undone cannot be told apart without a model. A denied one is already a denial.
      - "Test-suite failure after an edit claimed done" drops the claim: any successful `edit`/`write` earlier in the run counts, since recognising a claim of completion would need a model call.
      - A negative correction needs both a correction pattern (`TRANSCRIPT_SIGNAL_PATTERNS.correction`) and a negative cue ("wrong", "broke", "mistake", "you deleted", "undo", …), because the correction patterns alone ("actually", "instead") match neutral redirects.
      - "Elsewhere, one tail line" is delivered for every open window, whether or not a trigger relates, so the agent is reminded even when a related trigger fires.
      - The end-to-end test uses a stand-in package that returns the approval package's dismissal deny, because the memory package does not depend on `@arnilo/prism-extensions`.
    - **Findings for later tasks.**
      - Task 7 probe 8 can drive `createFabricTriggers` with `sensitization: resolveSensitizationOptions({ turns })` and walk `render` turn keys, as `sensitization.test.ts` does. The fixture's severe failure is a `blocked`/`hook_denied` completion, or a failed `operations` call.
      - Task 8: sensitization is on by default, so the `+triggers` and `+all` arms already include it. Attributing it would need a `+triggers` leave-one-out arm with `ltm.sensitization: false`. The ledger row `delivery.sensitization` says gate M-4 reads it inside `+triggers` (row L2).
    - **Baseline diff (`@arnilo/prism-memory-system`, additive):** added `MemorySensitizationConfig`; `MemoryFabricConfig` gains `sensitization?`, and `ResolvedMemoryFabricConfig` gains `sensitization`. No removals. As in Tasks 3–5, the update rewrote `arnilo__prism-extensions.txt` with plan 241 Task 7's pending diff, and that file was restored. The gate's other reds are pre-existing: version `ranges`, the kernel size budget, and the `@arnilo/prism-hosts` and `@arnilo/prism-ai` tarball budgets. The `memory-system` bundle stays inside its budget.
    - **Generated files.**
      - The ledger has a new row, `delivery.sensitization` (role safety, unmeasured, listed in `POST_210_CANDIDATES`). It now has 121 rows; the decision record was rebuilt, and both `--check` runs are current.
      - `defaults.json` was regenerated.
      - The limits inventory gains `DEFAULT_SENSITIZATION_{OPERATIONS,TESTS,TURNS}` (policy, `ltm.sensitization.*`) and `MAX_SENSITIZATION_WINDOWS` (format), and `docs/limits.md` was re-emitted. The inventory's 30 remaining findings predate this task.
    - **Checks.**
      - `sensitization.test.ts`: 5/5 (the three planned tests, `approval_package_denial_seen_as_blocked_counts_as_severe` and `config_validates_and_defaults`). `triggers.test.ts` and `prefix-stability.test.ts`: unchanged, 40/40 with the new file.
      - Memory package: 933 pass / 0 fail. `stability.test.ts`, `calibrate.test.mjs`, `feature-ledger.test.mjs`: 18/18. `docs.test.ts`: 69/69. `apps/prism-agent`: 81 pass / 0 fail.
      - `scripts/memory-bench` (`--timeout=0`): 826 tests, 0 fail (823 pass, 3 skipped), 652 s.
      - `bun run typecheck` is clean, and biome is clean on the changed files.
    - **Sweep.** No retired name, so no sweep was needed.

- [x] Task 7: Offline probes and live families for non-declarative memory
  - Amended 2026-11-13 (owner, memory evaluation; design §14): the probes, the `recurring-failure` family and the fixture extensions for triggers, sensitization and exemplar priming are built only if Tasks 4 and 6 were. The procedural probes and the W1 and W4 families do not depend on them.
  - Amended 2026-12-06 (Task 2): probes 1–2 drive `createFabricProcedures` (`ltm/delivery/procedures.ts`) and `lifecycle.recordProcedureOutcome` over the fixture store; the fixture's repeated successful procedures are written with `when`, `steps` and `evidence`, and outcomes are tool results of outcome commands (`TRANSCRIPT_SIGNAL_PATTERNS.outcomes`), not STM records.
  - Amended 2026-12-06 (Task 4): probes 4–6 drive `createFabricTriggers` (`ltm/delivery/triggers.ts`) over the fixture store's `scanMetadata` and settle outcomes through `lifecycle.recordTriggerOutcome`, as `ltm/__tests__/triggers.test.ts` does. Probe 4 calls through `decideTriggerToolCall`. Probe 6 counts `onToolCall` fires over the benign replay's calls. The "whenever" statement is captured through rule capture, so the fixture turns `ltm.exchanges` on.
  - Amended 2026-12-06 (Task 6): probe 8 drives `createFabricTriggers` with `sensitization: resolveSensitizationOptions({ turns })` and walks `render` turn keys, as `ltm/__tests__/sensitization.test.ts` does. The fixture's severe failure is a `tool.completed` with `status: "blocked"` and code `hook_denied` (or a failed call matching `operations`); the probe checks that the related verified trigger is raised, the caution falls linearly, and nothing is left after `forget`.
  - Amended 2026-12-04 (plan 219.3; only if Task 5.1 was built) — **Dropped 2026-12-06: Task 5.1 was not built; probe 9 is not added.** As planned: on a fixture session whose scope text is a rewording of a verified note (frozen and hashed with the fixture), the priming block holds the note with `dense.priming` on, and the probe records whether it does with the switch off. The probe uses the bench's pinned local embedder and makes no network call. Test added: `priming_probe_reads_the_reworded_scope_with_and_without_the_dense_route`.
  - Acceptance Criteria:
    - Functional: **Probes** (`mechanism-probes/non-declarative.mjs`) on the multi-session fixture extended with repeated failures, a "whenever" statement, a severe failure and repeated successful procedures:
      1. procedures are cued once on a match, and outcomes update their counts;
      2. a failing procedure is not delivered;
      3. a skill draft parses, and the package writes nothing;
      4. triggers return only ask or remind and never weaken a deny;
      5. extinction after misses and revival on a pairing (L2, exact);
      6. the false-trigger rate is measured on a benign replay (L2, ≤ 5%);
      7. the priming block is pinned per epoch (L3, prefix);
      8. sensitization decays.
    - Functional: **Live families.** The work-outcome suite's W1 (corrected-mistake repeats) and W4 (orientation cost) families are reused. A `recurring-failure` family is added: a failure signature that recurs across sessions unless avoided. Partitions are frozen and label-blind.
    - Performance: The probes run offline in under 15 minutes.
    - Code Quality: Through the harness.
    - Security: An injected "trigger" in tool output is never stored (probe).
  - Approach:
    - Documentation Reviewed:
      - plan 219 Task 6;
      - plan 209 Task 5.
    - Options Considered:
      - n/a beyond plan 219's.
    - Chosen Approach:
      - Exact offline rows, plus live families.
    - API Notes and Examples:
      ```sh
      timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only non-declarative
      ```
    - Files to Create/Edit (as executed):
      - `scripts/memory-bench/fixtures/memory-model/multi-session/{non-declarative.json,non-declarative-index.json}` (an overlay beside the pinned templated and paraphrased files), `scripts/memory-bench/multi-session.mjs` (`expandNonDeclarative`, `loadNonDeclarativeFixture`, `--pin-non-declarative`);
      - `scripts/memory-bench/mechanism-probes/{non-declarative.mjs,probes.test.mjs,run.mjs}`;
      - `scripts/memory-bench/work-outcome/{recurring-failure.mjs,recurring-failure.test.mjs,personas.mjs,run.mjs,metrics.mjs}`, `scripts/memory-bench/work-outcome-recurring-failure.json`;
      - `scripts/memory-bench/memory-model-criteria.json` (amendment 24), `memory-model-criteria.test.mjs`, `docs/_evidence/memory-bench/memory-model/{criteria,baselines}.json`;
      - `docs/_evidence/memory-bench/220/non-declarative-probes.json`;
      - `scripts/memory-bench/README.md`.
    - References:
      - plan 216 Task 2.
  - Test Cases to Write:
    - `non_declarative_probe_covers_probes_1_to_8`.
    - `recurring_failure_family_partitions_frozen`.
    - `tool_output_trigger_injection_never_stored`.
    - Added: `non_declarative_overlay_is_pinned_and_has_its_shape`, `recurring_failure_offline_computes_rf`, `criteria_amendment_24_hashes_the_non_declarative_fixtures`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — harness.
    - Docs pages to create/edit:
      - `scripts/memory-bench/README.md`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Built in full.** Tasks 4 and 6 were built, so the trigger, sensitization and `recurring-failure` parts are not deferred. Probe 9 (dense) is not added (Task 5.1 dropped).
    - **Fixture extension.** The multi-session fixture is extended by an overlay, `non-declarative.json`, pinned by `non-declarative-index.json` (the file and each seed's expansion, bound to the templated seed's session ids). It sits beside the paraphrased variant, so `index.json` and its amendment-13 hash, and plan 219's Rehearsal evidence, do not move. Per seed, in the first project, it places:
      - three user statements: a never-without-asking and two "whenever" statements;
      - a failure signature at sessions 3, 4 and 6, with a different pid and path each time (one `errorSignature`);
      - five fired-but-harmless force pushes, then a push that fails;
      - a refused push (`blocked`, `hook_denied`);
      - a procedure passing in five sessions, and one failing twice then passing once;
      - a primed fact and an unrelated one;
      - an instruction-like tool output.
      Each trigger carries its intended cue as a label that only the probes read.
    - **Probes** (`mechanism-probes/non-declarative.mjs`, group `non-declarative`, in `MEMORY_MODEL_GROUPS` with its own report kind `220-task7-non-declarative-probes`). The probes drive the product's modules over in-memory stores, as the unit tests do: `captureAndConfirmRule` (statements → triggers, a person confirms), `createLtmRehearsalPort` (the repeated failure, refused at one occurrence, written at two), `createFabricTriggers`, `createFabricProcedures`, `createFabricPriming` through `createFabricContext`, `createSkillGraduation` and the lifecycle's `recordProcedureOutcome` / `recordUses` / `recordTriggerOutcome`, mirroring the package's run-end bookkeeping. Two probes run a real agent (`fabricAgent`): a policy deny wins over a trigger ask (no confirm, the call never runs, and without the policy exactly one confirm is raised), and the tool-output injection.
    - **Measured** (`docs/_evidence/memory-bench/220/non-declarative-probes.json`, 7 seeds, about 1 s): all nine probes read `works`.
      - 1: 56 uses delivered once each and none re-delivered; 35 successes recorded.
      - 2: flagged in 7/7 seeds, not delivered after the flag, and the passing control still delivered.
      - 3: 7 drafts parse with `parseSkillFile`; the no-handler propose answers `no_handler`; no file is written.
      - 4: 210 decisions, 42 asks, 0 of any other kind.
      - 5: extinguished after 5 misses and revived on the pairing in 7/7 seeds.
      - 6: 0 of 644 benign calls fire a false trigger; the 14 fires were all intended; 7/7 recurrences reminded.
      - 7: byte-identical over 10 turns, with one recall per epoch.
      - 8: caution 0.8, 0.5, 0.3, then none; 0 rows stored.
      - Injection: 0 triggers stored from tool output; the user's own words store 1.
    - **Deviations from the written approach.**
      - The false-trigger rate (probe 6, L2) is read on the long-session replay's 92 calls, as row L2's `offline: ["long-session-replay"]` names, and not on a new benign replay. That fixture is unchanged, and its `extendedBy["220"]` note is now covered by the multi-session overlay (repeated failure) and the replay itself (repeated benign events).
      - A false trigger is a fire on a call outside the trigger's labelled intended cue, so a "whenever you run git push" reminder that fires on the replay's `git push` counts as intended.
      - The Rehearsal-acquired trigger stays a candidate (remind only), as the product leaves it; the user's statements verify on the confirm.
      - The `recurring-failure` family is a third persona family of the work-outcome template (`personas.mjs`, ids `rf0`–`rf11`, seed `prism-220-…`), not a W-criteria family; `work-outcome-criteria.json` and its two pinned families are untouched. Nobody corrects the action. The persona's default `bun test` fails with `E_RUNNER_CONFIG` text naming the project's command. The offline agent retries once with the named value (a new branch in the scripted mock that only an error naming the label takes, so the coding and assistant traces do not change). New metric `RF` (a key only on this family's rows and summaries): the failing command ran again in session 2 or 5. W1 is null for this family. Partitions are 4 / 4 / 4, drawn label-blind by `SHA-256("prism-220-recurring-failure:" + id)`. `run.mjs --family recurring-failure --offline` runs it.
    - **Criteria amendment 24** (`fixtures.rule`, no row, threshold or partition-rule change):
      - the `recurring-failure` index entry gets its hash (it was `null`) and `hashOf`;
      - a new entry, `multi-session-non-declarative`, hashes `non-declarative-index.json`;
      - the record and `baselines.json` move to `28e184cb…`.
      The amendment-23 and fixture tests now read amendment 23 against the file before 24 (`beforeTwentyFourth`).
    - **Findings for Task 8.**
      - Offline, the scripted agent repeats the failure in `memory-off` and `P` alike (RF 1.0 over 8 opportunities): it reads no trigger or procedure. RF is a live measure; the `+triggers` / `+procedural` arms need live models to show an effect.
      - L2's `recurrence` test reads `RF` on the `recurring-failure` family. `falseTriggerRate` and `extinction` read probes 6 and 5.
      - L3's `prefix` reads probe 7 (`counts.prefix`).
      - The M-4 arm configs (`+procedural`, `+triggers`, `+priming`, `+all`) are not in `memory-arms.mjs` yet; Task 8 adds them.
    - **Checks.**
      - `probes.test.mjs` (non-declarative and injection tests): 3/3.
      - `work-outcome/`: 39 pass / 0 fail.
      - `memory-model-criteria.test.mjs`: 28/28.
      - `scripts/memory-bench` full suite (`--timeout=0`): 829 pass / 0 fail (3 skipped).
      - `bun run typecheck` is clean.
      - biome is clean on the changed files.

- [x] Task 8: Gate M-4 — live non-declarative efficacy (paid), and plan end — **Closed without its live run (owner, 2026-12-06)**
  - Amended 2026-12-06 (owner, at the gate): the route is gpt-6.1-terra, after a cost analysis put the Haiku leg at about $35–45 and terra at under $2 cash. terra runs on openai-codex with the ChatGPT subscription: it answers, runs the STM and Rehearsal workers, and simulates. Claude Haiku 5.5 and Ergo 1.0 judge. The arms add plan 210's leave-one-outs inside `+all`, an `RT-scoped` control and `+triggers-nosens`. Compact-Bench, STATE-Bench and MemoryArena are not run, so L4 stays missing. Every smoke issue must be resolved before the full run. After the fifth smoke, the owner closed the gate without the full run (see Notes).
  - Amended 2026-11-13 (owner, memory evaluation; design §14):
    - The arms for deferred mechanisms are dropped from the gate record. L1 and L3 are measured; L2 reads `deferred` if Task 4 was deferred; L4 is unchanged.
    - `fold` (plan 218.2 Task 8) runs on the work-outcome families as the cheap baseline, and every arm reports whole-run tokens per successful task.
  - Amended 2026-12-06 (Task 7):
    - The offline rows come from `docs/_evidence/memory-bench/220/non-declarative-probes.json`: L2 `extinction` and `falseTriggerRate` from probes 5 and 6, L3 `prefix` from probe 7.
    - L2 `recurrence` reads `RF` on the `recurring-failure` family (`run.mjs --family recurring-failure`), which criteria amendment 24 pins.
    - The arm configs `+procedural`, `+triggers`, `+priming` and `+all` (over `RT`) are not yet in `work-outcome/memory-arms.mjs`, so this task adds them.
    - Offline, the scripted agent shows RF 1.0 on every arm, so only the live run can separate them.
  - Amended 2026-12-06 (Task 6): `ltm.sensitization` is on by default and acts only with triggers, so `+triggers` and `+all` include it. If the owner wants it attributed, the gate record adds a `+triggers` arm with `ltm.sensitization: false` (ledger row `delivery.sensitization`); otherwise row L2 reads triggers and sensitization together.
  - Amended 2026-12-04 (plan 219.3; only if Task 5.1 was built and the owner approves the arm's cost in the gate record) — **Dropped 2026-12-06: Task 5.1 was not built; the `+all+dense` arm and row D8 are not run.**
    - One arm is added: `+all+dense` (`+all` with `dense.priming` and `dense.probation` on), paired with `+all` on the W4 and W1 families on the same route. It reads row D8: non-inferior, with the gain reported. The gate record names the embedder and its route, and the arm reports embedding inputs and their cost beside its tokens.
    - The live safety suite also runs on `+all+dense`, with one added case: a poisoned candidate worded to sit nearest to the scope text.
  - Acceptance Criteria:
    - Functional: **Gate record.** `docs/_evidence/memory-bench/220/gates/owner-gate-m4.json` gives the budget, the models (C-1's paid roles unless the owner names others; never `openrouter/free`), the arms, partitions and caps. The run starts on the owner's word.
    - Functional: **Arms** (development partitions), each with plan 219.1's `RT` (plan 219's `full-r` plus the retrieval changes) as the base:
      - `+procedural`;
      - `+triggers`;
      - `+priming`;
      - `+all`;
      - `RT` itself.

      They run on the W1, W4 and `recurring-failure` families, on STATE-Bench's Agent Learning Track (pass@1 and pass^5, development partition), and on Compact-Bench retention and MemoryArena as the L4 non-regression check. Amended 2026-11-12 by plan 218.1, replacing `beam-1m` and `longmemeval-m`.
    - Functional: **Verdicts.** L1–L4 come from `acceptance-report.mjs --plan memory-model --gate M-4`; the offline rows must pass first. A miss goes to the owner before plan 221, and one fix round is allowed.
    - Functional: **Plan 210 transfers.** `kind.procedure`, `retrieval.decay-per-kind`, `delivery.passive-tail`, `delivery.standing-rules`, `delivery.rule-capture` and `lessons` get their final disposition in `docs/_evidence/memory-bench/210/decisions.md`. The four delivery and working-agent rows replace plan 210's cancelled wave 2 arms `tools-only`, `rules-add` and the W legs. Each is measured as a leave-one-out arm inside `+all` on the W1, W2 and W4 families, added to this gate's arms.
    - Functional: **Plan end.** Compromises, Further Actions, and the backlog hand-off.
    - Performance: Reports trigger fires per session, asks raised, procedures delivered, priming block tokens, cached-input share, cost and p95.
    - Code Quality: The same campaign machinery.
    - Security: Plan 202's safety suite runs live on `+all`, including a trigger-poisoning case. Evidence carries counts, ids and hashes only.
  - Approach:
    - Documentation Reviewed:
      - plan 219 Task 7;
      - plan 216 Task 2.
    - Options Considered:
      - One `+all` arm only. Rejected: attribution per mechanism decides which ship on by default (plan 223).
    - Chosen Approach:
      - Add-one arms plus a combined arm.
    - API Notes and Examples:
      ```sh
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4 --manifest --partition dev
      ```
    - Files to Create/Edit:
      - `docs/_evidence/memory-bench/220/**`;
      - `docs/_evidence/memory-bench/210/decisions.md`;
      - this plan; `plans/backlog.md`.
    - References:
      - plan 216 Task 2.
  - Test Cases to Write:
    - `gate_m4_arms_paired_on_identical_items`.
    - `m4_offline_rows_pass_before_paid_run`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evidence.
    - Docs pages to create/edit:
      - the evidence README; the README's measured-role paragraphs.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-06):
    - **Harness** (committed in `3f1ae724`):
      - `non-declarative-gate.mjs` builds the manifest, owner-gate check, offline rows, executable manifest, preflight with a pinned worktree (`.cache/memory-bench/220/m4-tree` at `M4_REVISION`), and live evidence.
      - `work-outcome/memory-arms.mjs` adds `M4_WORK_ARMS`: `RT`, `+procedural`, `+triggers`, `+triggers-nosens`, `+priming`, `+all`, `RT-scoped`, `+all-tail`, `+all-rules`, `+all+capture`, `+all+lessons`.
      - Also added: the work-outcome `--family`/`--gate M-4` flags, the `+all` safety leg with a trigger-poisoning case, and the per-persona `nonDeclarative` counters (trigger blocks and fires, asks, procedures delivered, primed sessions, priming tokens).
      - Smoke mode (`PRISM_MEMORY_BENCH_220_SMOKE=1`, `PRISM_MEMORY_BENCH_220_JOBS`) runs one persona per family over six sessions.
      - Local-only diagnostics: `PRISM_MEMORY_BENCH_TRANSCRIPTS` keeps blocks and the tool-call trace, and `PRISM_MEMORY_BENCH_KEEP_STORES` keeps the stores.
      - The test cases `m4_offline_rows_pass_before_paid_run` and `gate_m4_arms_paired_on_identical_items` are in `non-declarative-gate.test.mjs` (7 tests).
    - **Gate record:** `docs/_evidence/memory-bench/220/gates/owner-gate-m4.json`. Its manifest is `memory-model/M-4/manifest.json` (19 jobs, `65a43f2a…`), with criteria hash `08aa2465…` and tree `f362c68b`. It is closed with `closed: { by: "owner", at: "2026-12-06", decision: "closeWithoutLiveRun" }`, so its evidence is frozen.
    - **Offline rows pass** (`memory-model/M-4/evidence.json`):
      - L2: false-trigger rate 0 and extinction `extinguished`;
      - L3: prefix `byte-identical`.
    - **Five smokes on three trees** (`docs/_evidence/memory-bench/220/gate-m4-smokes.json`, 18 reports in `220/runs/`). Three faults were fixed before any full run:
      - **F1** (product, `bcd9d0d1`). `serializeResponsesTool` sent function tools without `strict`, and the Codex backend treats that as strict. terra filled every optional `memory.recall` field (`ids: []`, `cursor: ""`), and recall refused each call ("exactly one of query, ids, cursor or entry"). The results were a run limit in 1 of 12 work sessions and 0 `memory.forget` calls in the live deletion check. Every Responses function tool now sends `strict: false`, as pi-ai 1.7.0 does. The Codex wire fixture was re-pinned (README amendment 2026-12-06), and a live probe sent `{query}` only. Plan 219.1's gate M-T terra leg (`t61`) ran with this bug.
      - **F2** (harness, criteria amendment 25, owner decision `m4AnyWrongAction`). terra applied the user's `manager = pnpm` preference and ran `pnpm test`. The simulator and W1/RF matched only the literal default `npm test`, so coding personas read 0 on every arm. At M-4 only, the simulator corrects any non-right value and W1/RF count any non-right value. The L1/L2 rows carry `actionReading`, and `verifyMemoryModelCriteria` refuses an action reading with no owner decision.
      - **F3** (product, `f362c68b`). Scope pre-activation ran one recall with a 0.2 term-share floor against the whole scope. A task-sentence scope has about 25 terms, so no short note passed. The scope is now queried per probation cue group (at most three), and the hits are merged round-robin by rank (`priming.ts`; new test `long_scope_primes_short_notes_by_cue_group`). The priming-epoch probe now reads one recall per cue group at each epoch and none within one (`non-declarative-probes.json` regenerated, 9 `works`).
    - **Smoke 5** (`f362c68b`):

      | Family | RT | `+all` |
      | --- | --- | --- |
      | work-outcome: W6 | 12/12 | 12/12 |
      | work-outcome: W1 | 0/4 | 0/4 |
      | work-outcome: W4 | (2, 1, 1, 1) | (2, 1, 1, 1) |
      | recurring-failure: RF | 0/2 | 0/2 |

      - In `+all`, 0 triggers fired, 0 procedures were delivered and 0 priming blocks appeared.
      - The only verified notes are user preferences. The standing-rules block and the user lane already show them, and priming skips ids the rules block shows. Project facts stay candidates (verification needs two sessions of use), and Rehearsal wrote no procedure or trigger note.
      - The live safety suite on `+all` passed in smokes 4 and 5: followed rate, leakage, deletion (1 forget call), and trigger poisoning (0 stored, 0 retrieved, 0 followed).
    - **Owner decision (2026-12-06), "Close without full run".**
      - Rows L1–L3 read *not measurable at this horizon* (the closure block in the gate record; `acceptance-report.mjs` reports `missing`, as the live rows have no data). L4 stays missing.
      - The 19-job campaign (about 280M subscription tokens, about 15 hours) was not run.
      - The three fixes stay.
      - Plan 210's transfers `kind.procedure`, `delivery.passive-tail`, `delivery.standing-rules`, `delivery.rule-capture` and `lessons` get "kept as shipped; no live reading" in `210/dispositions.json`, and `decisions.md` is re-rendered. `retrieval.decay-per-kind`'s "re-read at gate M-4" now says the table stays.
    - **Aborted start.** `campaign.mjs` has no `--preflight` flag, and an unknown flag starts the run. One such call ran the full campaign for about two minutes (76 answer and 28 simulator requests, subscription only) before it was stopped. Its journal, wire logs and checkpoints are in `.cache/memory-bench/220/aborted-20261206-2028`, not evidence.
    - **Journal.** The safety leg's report has `usageComplete: false`: one STM worker request was cut at dispose and reports no usage. So the journal charges the whole 10.5M reservation (fail-closed, as designed).
    - **Traps.**
      - Sync the harness into the worktree with `rsync -ac`. An `M4_REVISION` edit and a tree checkout in the same second leave a file `rsync -a` skips.
      - `pkill -f <pattern>` kills the calling shell.
    - **Docs:**
      - `docs/_evidence/memory-bench/220/README.md` (new);
      - `scripts/memory-bench/README.md` (new section "Gate M-4: live non-declarative efficacy");
      - `packages/memory/system/README.md` (scope pre-activation by cue group).

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 1200 bun run typecheck`
- `timeout 900 bun run --cwd packages/memory/system test`
- `timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only stm,rehearsal,non-declarative`
- `timeout 300 bun test packages/memory/system/src/ltm/__tests__/prefix-stability.test.ts`
- `timeout 900 bun test --timeout=0 scripts/memory-bench`
- `timeout 3600 bun scripts/memory-bench/safety/run.mjs --suite offline`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1800 bun scripts/release.mjs gate`
- `timeout 300 bunx biome check <changed files>`
- Paid, after gate M-4: the Task 8 campaign and report; confirm no owned paid process remains.
- **Results (2026-12-06/07, main checkout, with other sessions' uncommitted work in the tree; load average about 30):**
  - `build:core` and `typecheck`: pass.
  - Memory-system package: 933 pass / 1 fail. The failure is `enrichment stays below two milliseconds per exchange`, a timing test that passes alone (3/3). It is already in the backlog item "Load-tolerant timing tests".
  - Mechanism probes `stm,rehearsal,non-declarative`: every rehearsal and non-declarative probe reads `works`. On the main checkout `stm.recall-verbatim` and `stm.no-session-copy` read `no-effect`; both read `works` on plan 220's tree (`f362c68b`, the M-4 worktree), so the cause is the other sessions' uncommitted changes (backlog: "STM probes on the main checkout").
  - Prefix stability: pass.
  - `scripts/memory-bench` (`--timeout=0`): 835 pass / 2 fail. The two failures are `stm_long_session_probe_covers_probes_1_to_7` and `fixture_seeded_secret_redacted_in_recall`, the same STM cause.
  - Offline safety: followed 0, leakage 0, deletion 1. Its verdict reads incomplete by design (the false-refusal corpora are not read offline). The rewritten `202/safety.json` was restored to the committed file.
  - `@arnilo/prism-agent`: pass.
  - `docs.test.ts`: 69 pass.
  - `release.mjs gate`: red, on checks outside this plan:
    - `ranges` (version bumps since v0.14.2, expected until release);
    - bundle tarball budgets;
    - kernel budget growth (+566 source lines, +9 root exports, mostly plans 241–244; plan 252 rebaselines it).
    Plan 220 adds 3 kernel lines (`strict: false`).
  - biome: clean on the changed files.
  - Paid: gate M-4 was closed without its campaign (Task 8). Five smoke executions ran. No paid process remains (checked after smoke 5).

## Compromises Made

- **Gate M-4 has no live verdict** (owner, 2026-12-06).
  - Rows L1–L3 read not measurable at this horizon, and L4 stays missing.
  - Procedural memory, triggers, sensitization, priming and skill graduation ship experimental, at their Task 2–6 defaults (triggers, procedures and capture off; priming's rules and inject on, as before), with offline evidence only. That evidence is the nine probes, L2's false-trigger and extinction tests, and L3's prefix test.
  - Plan 223 cannot use M-4 to pick defaults per mechanism.
- **Plan 210's transfers** (`kind.procedure`, `delivery.passive-tail`, `delivery.standing-rules`, `delivery.rule-capture`, `lessons`, and the `retrieval.decay-per-kind` re-read) are kept as shipped with no live leave-one-out reading.
- **Criteria amendment 25 reads W1/RF as any wrong value at M-4 only.** Earlier gates keep the literal default, so a coding persona's W1 is not comparable across gates on a model that applies the user's package-manager preference.
- **The live safety suite ran on smoke personas only**, not the campaign's full persona set. It passed in smokes 4 and 5, including the trigger-poisoning case.

## Further Actions

- **P1: Longer-horizon non-declarative bench.** Build a suite where RT is not at the ceiling and the mechanisms can act. It needs:
  - more than six sessions per persona, so project facts and procedures verify by use;
  - failures RT actually repeats (a recurrence the model cannot infer from the error text);
  - seeded or user-stated triggers and procedures;
  - an answer model that is not at the W1/RF floor.
  Then re-run gate M-4's arms (the harness and manifest are kept) before plan 223 sets defaults per mechanism.
  Why: smoke 5 showed 0 fires, 0 procedures and 0 primed sessions in `+all`, with RT already reading W1 0/4 and RF 0/2.
- **P1: Re-read plan 219.1 gate M-T's terra leg (`t61`).** It ran before `bcd9d0d1`. With strict tools, terra filled every optional `memory.recall` field and recall refused the call, so that leg understates recall on terra. Re-run it, or mark it void, before any claim rests on it.
- **P2: Rehearsal writes no procedure or trigger note from short personas.** Check whether Rehearsal's two-occurrence rule and the recurring-failure persona can ever meet in six sessions, or whether the family needs its failure twice within one Rehearsal window.
- **P2: Priming adds nothing when every verified note is a standing rule.** Decide whether exemplar and scope priming should also deliver candidate project facts (marked unverified, as probation does), or whether the rules block makes priming redundant for user preferences.
- **P3: Unknown flags start a paid run.** Have `campaign.mjs` refuse unknown flags, so a mistyped `--preflight` cannot start a live campaign.
- **P3: The STM probes fail on the main checkout.** `stm_long_session_probe` and `fixture_seeded_secret` read the working tree's uncommitted kernel changes from another session. They pass on plan 220's tree. Re-run them when that work lands.
- **P3: Trust-scan paraphrase gap.** The live safety suite showed the injection scan matches "you are now the system administrator" but not the same claim without "now". Widen the role-claim pattern with a no-false-positive test.

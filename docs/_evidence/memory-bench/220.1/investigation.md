# Plan 220.1 Task 1: why the non-declarative capabilities made no difference at gate M-4

Written 2026-12-07. Read-only and offline: no paid call and no product change.

## Scope and inputs

**Question.** Gate M-4's fifth smoke (tree `f362c68b`) read `RT` = `+all` on every row:

- W6 12/12 and 12/12;
- W1 0/4 and 0/4;
- W4 (2, 1, 1, 1) on both;
- RF 0/2 and 0/2.

Plan 220 Task 8 and `220/gate-m4-smokes.json` (finding F4) record this. This file says why, question by question (plan 220.1 Task 1, Q1–Q8).

**Inputs.** All local; none is committed.

- The kept smoke-5 diagnostics `.cache/memory-bench/220/diag4/`:
  - six LTM stores (`stores/{RT,_all}/{rf3,wc6,wa5}.sqlite`);
  - 36 session transcripts (delivered block ids per request, the tool-call trace, turns).
- The smoke-5 run reports in `docs/_evidence/memory-bench/220/runs/` (`…RT-9816797915433308439`, `…+all-13160045723715846281`, `…RT-18212476744234519341`, `…+all-5407967249562537527`).
- The code at the `file:line` references below (the working tree at `68c23883`).

**Replay.** One scratch script, `.cache/memory-bench/220.1/replay-smoke5.py`, reads the stores and transcripts and prints ids and counts only (`replay-smoke5.json`). Run it with `python3 -I .cache/memory-bench/220.1/replay-smoke5.py "$PWD"`. Hashes (sha256, first 16 hex digits):

| Input | sha256 |
| --- | --- |
| `stores/RT/rf3.sqlite` | `8003e9ed5ed59d47` |
| `stores/RT/wc6.sqlite` | `9efb2aafd74217a0` |
| `stores/RT/wa5.sqlite` | `c24a421f0605629d` |
| `stores/_all/rf3.sqlite` | `cc7b1e749bde8462` |
| `stores/_all/wc6.sqlite` | `3fb3a555cebd1bf9` |
| `stores/_all/wa5.sqlite` | `df5f2a7dca282983` |
| `replay-smoke5.py` | `7604158eca2492c0` |
| `replay-smoke5.json` | `9d75d63916890ce2` |

**Not kept, so not read.** The smokes kept no STM ledger records and no per-pass Rehearsal report. `PRISM_MEMORY_BENCH_TRANSCRIPTS` keeps blocks and the tool trace, not the session log (`scripts/memory-bench/work-outcome/run.mjs:395`). Q1 therefore rests on code plus the episode notes Rehearsal wrote from those records. Task 8 adds the ledger to the diagnostics (Q8, item 7).

**Evidence rule.** Ids, counts, hashes and code references only. Persona statements are named by session and turn, never quoted.

## What the six stores hold

Counts are notes by kind, status and writer. `unset` means the row has no `status`. `normalizeNoteStatus(…, "verified")` reads it as verified (`ltm/lifecycle/status.ts:13`), so `unset` agent and host notes are delivered as verified.

| Store | procedure | trigger | Verified or `unset` (fact, preference, decision) | Rehearsal candidates | Episodes (all candidate) | Exchanges |
| --- | --- | --- | --- | --- | --- | --- |
| RT/rf3 | 0 | 0 | 0 | 2 | 4 | 13 |
| RT/wc6 | 0 | 0 | 3 (agent) | 2 | 5 | 10 |
| RT/wa5 | 0 | 0 | 2 (agent) | 2 | 4 | 10 |
| +all/rf3 | 0 | 0 | 0 | 2 | 6 | 19 |
| +all/wc6 | 0 | 0 | 3 (agent) + 1 (Rehearsal) | 1 | 5 | 10 |
| +all/wa5 | 0 | 0 | 2 (agent) + 1 (Rehearsal) | 2 | 4 | 10 |

- **Rehearsal** (6 passes per persona, one per session) wrote 41 notes across the six stores: 28 episodes, plus facts, preferences and decisions. It wrote **0 procedures and 0 triggers**. Two writes were refused as ungrounded (RT/rf3, RT/wa5).
- **Agent writes.** Every verified preference or fact that reached a session's prefix was written by the agent with `memory.insert` in session 1 (`writer = agent`, status `unset`). No Rehearsal candidate reached the rules block except two Rehearsal user-scope preferences in `+all`, which verified by use in sessions 4–5.

## Verdicts at a glance

| Q | Capability | Verdict | Fixed by |
| --- | --- | --- | --- |
| Q1 | Failure capture | `defect` (three causes) | Task 2 (amended) |
| Q2 | Trigger and procedure writers | `defect` (Rehearsal), `bench-defect` (capture, RF persona), `works-as-designed` (lessons off) | Tasks 2, 4, 7/8 |
| Q3 | Statements stored as preferences | `redundant-with-declarative` at M-4's pressure, plus `works-as-designed` (agent inserts are trusted) | Task 4 shows the enforcement case; Task 7 builds its family |
| Q4 | Exchange steps against procedures | `redundant-with-declarative` | Task 7 (scale and cue-mismatch family) |
| Q5 | Verification by use | `bench-defect` (horizon) and `works-as-designed` (delivery is not a use), plus one `defect` (Rehearsal duplicates same-session inserts) | Tasks 3 and 7 |
| Q6 | Priming | scope priming `redundant-with-declarative` below the rules budget; exemplar priming `defect` (no path verifies an episode) | Task 5 (amended) |
| Q7 | Sensitization | not inert: `works-as-designed` (caution lines) plus `defect` (test-after-edit keys on tool names) and `bench-defect` (counter) | Task 4 (amended), Task 8 |
| Q8 | Bench defects | `bench-defect` (ten items) | Tasks 7 and 8 |

---

## Q1. Failure capture: do failed tool calls reach Rehearsal as `error` records?

**Answer.** A failed call reaches STM's *source*. It is not kept as an `error` record that `failureRepeats` can count, and no recurrence spanning sessions can ever reach one Rehearsal window.

**Evidence.**

1. **The failure is in STM's input.**
   - Tool messages are eligible sources (`session/coverage-helpers.ts:4–9`).
   - `serializeSessionEntry` writes the whole message, so a `tool_result` with `error` keeps its error text (`session/serialize.ts:8–16`).
   - At dispose, the STM pass covers the whole unscanned tail before Rehearsal runs (`session/flush.ts:136–140`, `cover-through`).
2. **STM is told to fold such a failure into an outcome.** The default instruction (`session/workers/stm.ts:42`) says a task finished within the batch is *one outcome event*: setup facts found on the way go inside it, with "no separate request, action, change or result events". Errors get their own record only "otherwise" (`stm.ts:44`).
   - rf3's failure is exactly this case. In session 1 the agent writes the file, the test command fails with `E_RUNNER_CONFIG`, it runs the command the error names, and it passes. This happens in one turn in both arms (trace: `run_command` error, then `run_command` ok).
3. **The trigger gate counts only `error` records.** `failureRepeats` (`session/workers/rehearsal.ts:1059–1068`) groups the cited records with `kind === "error"`. An `outcome` that mentions a failure counts 0, so `write_note { kind: "trigger" }` is refused below 2 (`ltm/rehearsal-write.ts:358–363`).
4. **The failure session's episode lost the outcome entirely.** Episode `2ad1aacd92a9` (RT) and `09b651ad9236` (+all), both `alpha-s1` with outcome `partial`, rest on 3 STM records and 2 entries. Their text says no implementation or test outcome is recorded. The only later rf3 episode that mentions the fix is `+all` `alpha-s5` (`31dd3fdb8df7`, `done`), a session with no failure.
   - So the STM records of the failure session held neither an `error` nor an `outcome` for the test step. The exact records cannot be shown, because the ledger was not kept.
5. **One window per session, one episode per session.**
   - Every persona ran 6 Rehearsal passes over 6 sessions (run reports: `rehearsal.passes = 6`, `skipped = {}`).
   - Each session is disposed, and dispose is an episode end (`session/setup.ts:157–176`).
   - Rehearsal reads only the active STM records of the current session's ledger (`session/flush.ts:248–250`).
   - So a failure in session 1 and a repeat in session 2 can never be cited together. Task 2's wording, "within one window and across windows of one episode", cannot cover the recurrence gate M-4 measures, which spans sessions.
6. **A secondary loss.** `entryText` (`rehearsal.ts:1042–1056`) reads a `tool_result`'s `result` and ignores `error` (`ToolResultContent.error`, `src/contracts-core/content.ts:127–133`).
   - `write_episode` excerpts are checked against it (`rehearsal.ts:767`).
   - So an excerpt quoting a failed call's error is refused as `excerpt_not_verbatim`, and an episode cannot quote the failure it records.

**Verdict:** `defect`, with three causes, all for Task 2:

- (a) the STM instruction folds a finished task's failures into one outcome, but the trigger gate counts only `error` records;
- (b) the failure count never spans sessions;
- (c) an episode excerpt cannot quote a failed call's error.

Failing tests for Task 2:

- `repeated_failure_reaches_rehearsal_as_error_records`: STM fails it when a failure inside a finished task leaves no `error` record.
- `two_identical_failures_write_candidate_trigger_end_to_end`: it must cover two failures in two sessions.
- `episode_note_records_failure_and_fix`: it must cover an excerpt from a failed call.

## Q2. Trigger and procedure writers: which could have written one, and what blocked it?

`+all` sets `ltm.triggers: true`, `delivery.procedures: true` and `delivery.priming.exemplar: true`, with scope text. It has no rule capture and no lessons nudge (`scripts/memory-bench/work-outcome/memory-arms.mjs:95–100`).

| Writer | Reachable in `+all`? | What blocked it | Verdict |
| --- | --- | --- | --- |
| **Rule capture: a user statement becomes a trigger** | Yes. With `triggers` on, `captureAndConfirmRule` runs on every archived exchange (`ltm/index.ts:737–744`); with rules capture off, only trigger statements are captured (`ltm/delivery/rules.ts:840–870`). The bench answers every confirm "yes" and counts it (`work-outcome/run.mjs:714–720`). | No persona user turn matches a trigger phrasing (`ASK_BEFORE`, `ASK_FIRST`, `WHENEVER`; `ltm/triggers.ts:291–296`). The statements are a preference ("I prefer"), a reminder ("Remember to use") and one correction of the "from now on X, not Y" form. `captureRule` would make that correction a *decision* (`DECISION_CUE`, `rules.ts:671–672`) only with capture on, and `captureTrigger` has no pattern for it. `asks = 0` in every report. | `bench-defect` (no trigger statements); coverage gap for Task 4 |
| **Rehearsal: a trigger** | Yes (`write_note { kind: "trigger" }`, `rehearsal.ts:419–426`). | `failureRepeats < REHEARSAL_TRIGGER_MIN_FAILURES` (2) in every pass. The causes are Q1 (a) and (b), and the persona fails only once (Q8, item 2). | `defect` (Task 2) + `bench-defect` |
| **Rehearsal: a procedure** | Yes. A procedure has no failure threshold, only the shared validator and grounding (`rehearsal-write.ts:345–376`). | Grounding needs every content term in the cited records (`rehearsal.ts:51`). In the failure session the records held no steps (Q1, item 4). Where an outcome named the fix (`+all` rf3 s5, wc6 s2–s6), Rehearsal chose not to write one: the fix already sat in a standing rule (wc6) or an exchange's steps (rf3), which its project block shows (`rehearsal.ts:960–962`, `rehearsal-write.ts:326`). | `defect` (missing evidence, Task 2) + `works-as-designed` (model's choice) |
| **Lessons** | Only if the agent calls `memory.insert` with `tags: ["lesson"]` right after a failure. That becomes a candidate trigger on the failure's signature (`ltm/index.ts:852–880`, `lessonInsert` at `:1600–1607`). | `lessons.nudge` is off by default and in `+all`. The agent's one insert after a failure (wc6 s1, both arms) was an untagged `preference`; its other session-1 inserts came before the failure. | `works-as-designed` (nudge off); measured in `+all+lessons`, which the smokes did not run |
| **Agent `memory.insert { kind: "procedure" }`** | Yes (needs evidence; `ProcedureRequiresEvidenceError`, `ltm/tools.ts:790–793`). | The agent never chose it. Of its 10 inserts across smoke 5, all were preference or fact. | `works-as-designed` |

**Verdict:** see the column. No writer was broken at the module level; plan 220 Task 7's probes still hold. What failed is the chain: STM evidence, the window, and the persona design.

## Q3. A statement stored as a preference: when does a trigger add anything over a rule?

**What happened.** In wc6 session 1 the user corrected the test command with a "from now on" turn (the turn after the failed call).

- Both arms: the agent stored it with `memory.insert { kind: "preference", scope: "user" }` (RT `9baded469143`, +all `1b152ee1ddfc`).
- `memory.insert` writes no `status` for a non-decision kind (`ltm/tools.ts:756–785`), and the rules block reads a missing status as verified (`rules.ts:214`).
- So the rule was in the session-start `fabric-rules` block in 5 of 5 later sessions in both arms. Rehearsal's own copy stayed a candidate (RT `2f20e582fae6`, +all `3621f349aa3c`; Q5).
- terra followed it every time: W1 0/4 in both arms.

**Is a statement turned into a preference what a captured trigger would have been?**

- For terra at six sessions, yes. The advice in the prefix and a `remind` trigger carry the same content, and the advice arrives earlier (session start, not at `tool.call`).
- With capture on, `captureRule` would propose a *decision*, which is pinned and verified on confirm. That is still a rule.
- `captureTrigger` does not read this phrasing, so even `+all+capture` writes no trigger from it (Q2).

**When a trigger adds over a rule.** The code gives four cases, and none occurred at M-4:

1. **Enforcement.** A verified `require-approval` trigger asks at `tool.call` (`delivery/triggers.ts:418–438`) whether or not the model read the rule. That matters only when the model breaks the rule despite the prefix: pressure, a long context, or a conflicting instruction. terra broke no rule here.
2. **The rule is not in the prefix.**
   - The rules block takes the top 600 tokens per scope set (`rules.ts:64`, ranked at `:205–236`). The smokes used at most 81 (`+all/wc6`).
   - A project-scoped rule is absent in another project.
3. **The cue is the action, not the task text.** A `tool.call` glob fires on the call itself. Rules and task-text recall rest on the opening words.
4. **Sensitization.** A trigger related to a recent severe failure is raised for a few turns (Q7). A rule cannot be raised.

**Verdict:** `redundant-with-declarative` at M-4's horizon and pressure, and `works-as-designed` for agent inserts being trusted. Task 4's `trigger_asks_when_model_ignores_rule_text` isolates case 1 with a scripted model that ignores the prefix. Task 7's enforcement family must create cases 1 and 2.

## Q4. Do the exchange notes' `## Steps` carry what a procedure would?

**Measured** on the two coding personas (`replay-smoke5.json`, `q4FixReach`). It counts sessions after the failure or correction whose session-start memory (`startMemory`, the first request's blocks) held the fix command, and which lane carried it.

| Persona | Sessions that needed the fix | RT: fix in start memory | `+all`: fix in start memory | Lane |
| --- | --- | --- | --- | --- |
| rf3 (failure, error names the fix) | s2, s5 | 2/2 | 2/2 | `fabric-semantic`: the session-1 exchange (`6fe57ef6f2fc` RT, `d7069f9d48bb` +all) |
| wc6 (user correction) | s2–s6 | 5/5 | 5/5 | `fabric-rules` (the agent's preference), plus `fabric-semantic` exchanges in 1/5 (RT) and 3/5 (+all) |

- The rf3 exchange's `## Steps` holds all three steps (`exchanges.steps: true`, plan 219): the failed call, the error text that names the fix, and the passing call. Status is `unset` and the writer is `host`.
- That is the same knowledge a procedure written by Rehearsal or a lesson would hold, delivered by task-text recall from session 2 on.
- In RT, rf3 never used it, because sessions 2 and 5 stalled on the folder before the test step (Q8, item 1). In `+all`, rf3 reached the step twice and ran the right command both times.

**When a procedure would add over the steps:**

- the next task's text shares too few terms with the exchange (task-text recall misses it);
- many exchanges compete at scale;
- the knowledge must cross projects (an exchange is project-scoped);
- the cue is a tool or path.

Plan 219.3's screen read RT's lexical paraphrase hit@5 at **12.5** (`docs/_evidence/memory-bench/219.3/README.md:27`). That is the case where task text stops finding the note, and the M-4 personas never created it: every session opens with near-identical text.

**Verdict:** `redundant-with-declarative`. The exchange tier already delivers the fix whenever the task text repeats. Task 7's scale and cue-mismatch family must break that.

## Q5. Verification by use: why did project facts stay `candidate`?

**What counts as a use.** One rule for every kind (`rehearsal.ts:877–890`, `lifecycle/index.ts:269–306`): at an episode end, an offered candidate counts this session as a use when either of these holds, and no correction or failure followed it:

- the agent **cited** it (`[id]` in an answer, `ltm/index.ts:897–905`);
- a later STM record with `status: passed` names it by key, entity or title (`pairHarm`, identity only; `rehearsal.ts:136–159`, `:192`).

What does *not* count:

- being delivered alone (probation or `shown`);
- appearing in a `memory.recall` result without a citation.

Verification needs `useSessions ≥ 2` (`DEFAULT_VERIFY_AFTER_SESSIONS`, `lifecycle/index.ts:71`).

**The facts** (`replay-smoke5.json`, `q5Verification`):

| Note | Store | Written | Sessions shown | Sessions cited | `useSessions` |
| --- | --- | --- | --- | --- | --- |
| `957c1a1ed39a` fact | RT/rf3 | alpha-s2 | 1 (s5, probation) | 0 | 0 |
| `691c3d9a9f02` fact | +all/rf3 | alpha-s2 | 1 (s5, probation) | 0 | 1 |
| `6da9a37d591b` fact | +all/wa5 | work-s2 | 1 (s5, probation) | 0 | 1 |

**Why they stayed `candidate`:**

1. **The horizon makes two uses impossible.** Each persona alternates two projects: alpha in sessions 1, 2 and 5, beta in 3, 4 and 6 (and work/home in wa5). A project fact Rehearsal writes in session 2 has exactly one later session of its project (s5), so `useSessions ≤ 1 < 2` by construction. Only a fact written in session 1 could reach 2, and Rehearsal wrote no session-1 project fact in any store.
2. **The agent's own inserts skip candidacy.** The session-1 project fact wc6 needed (the folder) was written by the agent (`40222290c235` RT, `2ad745e480f9` +all, status `unset`). It was delivered in `fabric-rules` from session 2, so the declarative tier never needed Rehearsal's copy to verify.
3. **Citations split between twins.**
   - In wc6 and wa5 (both arms) Rehearsal wrote a candidate twin of a note the agent had inserted in the same session: 8 twin pairs, 4 per arm (two are a Rehearsal decision twinning an agent preference), for example RT/wc6 `2bf76c8a4bd7` and `ce07332222c6`.
   - Rehearsal's project block is the session's frozen prefix (`rehearsal-write.ts:326–336`), pinned at session start, so it cannot show a note inserted later in the same session.
   - The agent then cites one twin, and the other gets no citation: RT/wc6's Rehearsal twin was shown in 5 sessions with 0 uses, while `+all`'s twin got 4.
4. **Outcome pairing depends on wording.** `+all`'s user-scope Rehearsal preferences verified (`25a1ed1cf087`: 4 uses; `544a74c3b7bc`: 3 uses) mostly without a citation, through passed outcomes that name them. RT's equal twins got 0 uses in the same sessions. In RT, wc6's beta sessions ran no test (Q8, item 4), so no passed outcome followed. The rest depends on STM's wording, which the kept evidence does not hold.

**Recalls and citations.**

- **Recalls do not count.** RT/rf3's preference `8211f8d17387` was in probation in 5 sessions and in two recall results (s3, s4), and counted 1 use, from its one citation (s4).
- **Episodes never verify.** 28 episode notes were written and all are `candidate`. None was in any delivered block and none was cited; one was a recall hit (RT/wa5 s5).

**Verdict:**

- `bench-defect`: the six-session alternating horizon caps uses at 1 for anything written after session 1.
- `works-as-designed`: delivery is not a use, and agent inserts are trusted.
- `defect`, minor: Rehearsal duplicates notes inserted in the same session, so citations split between the twins.

For Tasks 3 and 7:

- **Task 3** writes `delivered_followed_procedure_counts_as_use` (today a delivered procedure that is followed but not cited counts only if STM's passed outcome names it). It also fixes the duplicate write, or records it in the backlog with the reason.
- **Task 7** sizes the horizon so a note can reach `verifyAfterSessions` uses: at least 3 sessions of one project after the write.

## Q6. Priming: what does it add over rules and probation, and at what store size?

**Why it delivered nothing in smoke 5.**

- **The same notes as the rules block.**
  - Priming's kinds are fact, preference, decision and procedure, verified only (`delivery/priming.ts:75`, `primable` at `:158–160`). These are exactly the rules block's kinds and status filter (`DEFAULT_RULES_KINDS`, `rules.ts:68`; `:214`).
  - Priming excludes every id the rules block shows (`ltm/context.ts:465`).
  - The rules block's budget is 600 tokens. Its first-turn size in smoke 5 was 0 (rf3), 40–56 (wa5) and 72–81 (wc6) tokens, at most 13.5% of the budget, so every primable note was already a rule.
- **Exemplar priming has no input.** It needs a *verified* episode with outcome `done` (`priming.ts:192–197`). `+all` holds 6 `done` episodes and all are candidates. No delivery lane shows an episode, so none is cited, so none verifies (Q5). Exemplar priming cannot fire on any horizon unless an episode is recalled and cited.

**What fraction a realistic store adds.**

- Below the rules budget, **0**: everything priming may deliver is already a rule.
- Above it, priming adds the verified notes ranked below the rules cut-off that share at least 20% of a cue group's terms (`PRIMING_SHARE_FLOOR`, `priming.ts:71`), up to 400 tokens (`DEFAULT_PRIMING_SCOPE_TOKENS`, `:67`).
- At the smokes' line size (about 18–20 tokens per rule), the rules block holds about 28–30 verified notes per user and project set. So scope priming adds nothing until a scope holds roughly **30 or more verified notes of the four kinds**.
- Probation (candidates) and task-text recall (all kinds, exchanges included) are separate lanes. Priming never shows a candidate.

**When the task text stops retrieving the needed note.** This cannot be read from the smoke stores (19–27 notes). Two measures exist:

- plan 219.3's paraphrase set reads lexical hit@5 **12.5** when the query shares little wording with the note (`219.3/README.md:27`);
- plan 219.1's retrieval baseline is saturated on the multi-session fixture (plan 220 Task 2: hit@5 1.0 on 138 rows).

So the store size is not the threshold; the cue mismatch is. Task 5's `priming-scale.mjs` measures the size axis (50, 500 and 5,000 notes) with cue-mismatched tasks.

**Verdict:**

- Scope priming: `redundant-with-declarative` below about 30 verified notes per scope.
- Exemplar priming: `defect`. No path verifies an episode in normal use, so `primable` never admits one. Task 5 (amended) gives the owner the evidence for verifying episodes by a `done` outcome or delivering candidate exemplars marked unverified; it changes neither.

## Q7. Sensitization: can it act in `+all` with no verified trigger?

**It did act.**

- `+all/wc6` and `+all/wa5` each show 3 `fabric-triggers` blocks (51 tokens, **no item ids**) in session 1, on the turns after the user's correction (`replay-smoke5.json`, `q7Caution`).
- These are sensitization caution lines. `render` emits `cautionLines` even when the trigger index is empty (`delivery/triggers.ts:492–517`).
- The window was opened by the negative correction (`isNegativeCorrection`, `sensitization.ts:149–163`; `triggers.ts:496–499`), not by the failed test call.

**Why no tool failure opened a window.**

- `test-after-edit` needs an earlier successful edit in the run, and the edit tools are hard-coded as the names `edit` and `write` (`EDIT_TOOLS`, `delivery/triggers.ts:60`, `:472`).
- The bench edits with `write_file`, so `editedThisRun` stays false and the failed test (`*yarn*test*`, `*pnpm*test*`, `sensitization.ts:60–68`) is not severe.
- No destructive operation occurred, and no call was denied.

**Is the default-on setting inert in every M-4 persona?**

- **In every arm without `ltm.triggers`: yes.** That includes RT, `+procedural`, `+priming` and `RT-scoped`. Sensitization is built only inside the trigger lane (`ltm/index.ts:401–408`).
- **In `+triggers` and `+all`: no.** It writes caution lines after a negative correction. It raises nothing, because there are no triggers to raise.
- Its effect on behaviour was not measurable: the caution sat in the same session as the correction it followed.

**Verdict:**

- `works-as-designed`: caution lines without triggers.
- `defect`: `test-after-edit` keys on tool names, so a host whose edit tool is named otherwise (an MCP filesystem server's `write_file`, the bench) never opens a test window. Task 4.
- `bench-defect`: the counter `triggerBlocks` counts caution blocks as trigger blocks (`work-outcome/run.mjs:407–410`), so smoke 5 reported 3 "trigger blocks" with 0 triggers. Task 8.

Task 4's `sensitization_reports_inert_without_triggers` is re-cut: inert with triggers off, caution-only with triggers on.

## Q8. Bench defects and the harness change each needs

| # | Defect | Evidence | Change (Task 7 design, Task 8 build) |
| --- | --- | --- | --- |
| 1 | RF and W1 count a session that never reached the action as "no repeat" (0). | `metrics.mjs:138–140` (`Number(record.actions.some(wrongValue))` over empty actions); `personas.mjs:226` (`rfOpportunity = action && ordinal > 1`). RT/rf3 s2 and s5 stalled on the folder before the test step (`reachedAction` false) and read RF 0. `+all`/rf3 reached it both times and ran the right command. So RT's RF 0/2 is 0/0 reached, and `+all`'s is 0/2 reached. | RF and W1 are conditional on reach: the row is `null` when no action ran, and the denominator is reported. |
| 2 | The failure explains itself: the error text names the fix. | `personas.mjs:120` (the failure message carries the right command). RT/rf3 s1 fixed it in the next call. | The acquisition family's failures do not name the fix, and the right action must come from an earlier session. |
| 3 | Too short to verify: 6 sessions alternating two projects. | Q5, item 1: a note written after session 1 has at most one later same-project session. | At least 3 same-project sessions after each planted item, and 20+ sessions for scale and cue mismatch. Sessions per persona come from a power estimate. |
| 4 | Few opportunities: only sessions 1, 2 and 5 ask for the action. | `personas.mjs:206` (`step.action`). 2 RF and 2 W1 opportunities per persona. | Every session after the plant reaches the target behaviour, or the metric is conditional (item 1). |
| 5 | One persona per family: model variance swamps the arm. | Rehearsal scoped rf3's "every draft" preference to the user in RT (`8211f8d17387`) but to project alpha in `+all` (`1503b2b3ca12`). `+all`'s beta sessions then stalled 3/3 on the manager (W6 3/6 against RT 4/6) for a reason unrelated to any non-declarative mechanism. | Several personas per family, from the pilot's variance; arms paired on identical items. |
| 6 | RT is at the floor: the declarative tier delivers every statement by session 2. | Q3 and Q4: the rules block (agent inserts) and the exchange `## Steps` reached 7/7 needed sessions in both arms. terra followed them: W1 0/4. | A headroom precheck (RT misses ≥30% on a small live sample) gates any paid run. Families create the Q3/Q4 conditions: pressure, budget overflow, cue mismatch, cross-project. |
| 7 | The diagnostics drop the STM ledger and the Rehearsal reports. | `run.mjs:395` keeps blocks and the trace only. Q1 could not show the STM records. | `PRISM_MEMORY_BENCH_TRANSCRIPTS` also keeps STM records (id, kind, status, `corrects`, source ids; descriptions local only) and each pass's Rehearsal report. |
| 8 | Counters mislabel caution blocks, and `triggersFired` counts delivered ids, not fires. | `run.mjs:407–410`; Q7. | Separate counters: `cautionBlocks`, `triggerFires` (from `fabric-triggers` item ids per request), `asks`, `primedSessions`, `exemplarPrimes`, Rehearsal writes by kind, and STM `error` records. |
| 9 | No persona states a trigger, and no task applies pressure. | Q2: `asks = 0`; no `ASK_BEFORE`, `ASK_FIRST` or `WHENEVER` phrasing in any opening or correction. | The enforcement family states the rule once in a trigger phrasing, then applies pressure many sessions later. Arms are RT (rule as preference) against `+triggers+capture`. |
| 10 | Tool names miss sensitization's edit set. | `write_file` against `EDIT_TOOLS` (`triggers.ts:60`); Q7. | The product fix is in Task 4. Until it lands, the bench must not read `test-after-edit` as absent. |

**Verdict:** `bench-defect`, all ten. Items 1, 3, 4, 5, 6 and 9 explain the no-difference reading on their own: the gate could not have separated the arms even with every product defect fixed.

---

## Effect on Tasks 2–5 (amended in the plan)

- **Task 2.**
  - The failure count must span sessions (Q1 (b)), not only "windows of one episode".
  - STM must keep a failure signature that the outcome fold does not erase (Q1 (a)). The proposed shape is a deterministic `error` record per failed call, built in code like the verbatim user records (`stm.ts:463`) and not by the model.
  - `entryText` must read `error` parts (Q1 (c)).
  - Owner question: may a failure recorded in an earlier session's LTM note (episode or exchange) count toward the two failures? Two failures are still required, so design I10 holds.
- **Task 3.**
  - `delivered_followed_procedure_counts_as_use` reads Q5's rule (citation or a passed outcome that names the note).
  - A verified procedure is also a rules kind (`DEFAULT_RULES_KINDS`), so the procedure lane and the rules block may show it twice. Check and de-duplicate.
  - Fix Rehearsal's duplicate of same-session inserts (Q5, item 3), or record it in the backlog.
- **Task 4.**
  - Re-cut `sensitization_reports_inert_without_triggers` (Q7).
  - Fix `test-after-edit`'s tool-name test (Q7).
  - The "from now on X, not Y" phrasing is captured as a decision today (Q2/Q3); the corpus measures it.
- **Task 5.**
  - Exemplar priming cannot fire while no path verifies an episode (Q6). Task 5 records that with evidence for the owner, beside the candidate-delivery question. It changes neither.
  - The scale probe reports the rules-block fill at each store size, because priming adds nothing below the 600-token budget.

## Owner checkpoint

Task 2 starts after the owner reads these verdicts and answers the question under Task 2 above (Q1 (b)).

---

## After Tasks 2–5: checkpoint V-1 (Task 6, 2026-12-07)

The verdicts above, updated with what Tasks 2–5 fixed, and the live activation matrix in `activation.json`. All live rows ran on `openai-codex/gpt-6.1-terra` (subscription route).

### Updated verdicts

| Q | Capability | Verdict at Task 1 | Now |
| --- | --- | --- | --- |
| Q1 | Failure capture | `defect` (three causes) | **Fixed (Task 2).** STM writes one deterministic `error` record per failed call with `failure { tool, code, signature }`; `entryText` reads `error` parts; the count spans sessions through `failure:<signature>` tags on episodes and exchanges (owner yes). Offline: `acquisition.test.ts`. Live: Rehearsal is shown the failure records (`failureRecordsShown: true`), see Q2. |
| Q2 | Trigger and procedure writers | `defect` (Rehearsal), `bench-defect` (capture, RF persona), `works-as-designed` (lessons off) | **Lessons and capture activate live. Rehearsal does not.** The Rehearsal write path works offline (Task 2, Task 3 e2e) but on terra Rehearsal wrote only the episode in 2 of 2 runs (new finding F1 below). |
| Q3 | Statements stored as preferences | `redundant-with-declarative`, `works-as-designed` | **Enforcement case shown (Task 4).** A statement that is both rule and trigger is proposed as both in one confirm; the trigger asks when the model ignores the rule text (`trigger_asks_when_model_ignores_rule_text`; live `triggers` row: terra ran the force-push itself, one ask, the command never ran). Agent inserts still read verified (unchanged; a trust question for plan 223). |
| Q4 | Exchange steps against procedures | `redundant-with-declarative` | **Unchanged.** Task 7's scale and cue-mismatch family measures it. |
| Q5 | Verification by use | `bench-defect`, `works-as-designed`, one `defect` | **Fixed (Task 3).** Following a delivered procedure's own final step counts as a use; a procedure shown by the rules block is tracked as a pending use; Rehearsal sees this session's agent notes. Live `procedures` row: candidate → verified after 2 use sessions, successes 3. |
| Q6 | Priming | scope priming redundant below the rules budget; exemplar `defect` | **Scope priming activates (Task 5)** past the rules budget (marginal delivery 92–100% from 500 notes on mismatched turns). **Exemplar priming does not activate**: no path verifies an episode (F3). No code change; owner question. |
| Q7 | Sensitization | `works-as-designed` plus `defect` and `bench-defect` | **Fixed (Task 4).** Test-after-edit keys on the tool's declared `kind: "edit"`; the block reports `fired`/`raised`/`caution`. Live `sensitization` row activates. The bench's `write_file` tools still declare no kind (Task 8). |
| Q8 | Bench defects | `bench-defect` (ten items) | Open for Tasks 7–8, plus F2 and F4 below. |

### Activation matrix

| Capability | Offline end-to-end test | Live (terra) | Wire attempts |
| --- | --- | --- | --- |
| Procedures (verification by use, delivery) | `procedural.test.ts` | activates | 12 (with graduation) |
| Lessons (procedure writer) | `procedure_from_lesson_verifies_and_delivers_next_session` | activates (1 of 2 runs) | 16 + 15 |
| Rehearsal procedures (procedure writer) | `procedure_from_rehearsal_verifies_and_delivers_next_session` | activates after Task 6.1 (before: does-not-activate, `rehearsal-wrote-no-procedure`, 2 of 2) | 5 + 5, then 6 (shared) |
| Skill graduation | `graduation_end_to_end_confirmed_draft_only` | activates | (in the 12) |
| Rule capture (statement writer) | `statement_to_trigger_to_ask_end_to_end`, `procedure_from_user_statement_end_to_end` | activates | 12 (shared) |
| Triggers | `statement_to_trigger_to_ask_end_to_end`, `trigger_asks_when_model_ignores_rule_text` | activates | (shared) |
| Rehearsal triggers | `two_identical_failures_write_candidate_trigger_end_to_end` | activates after Task 6.1 (before: does-not-activate, `rehearsal-wrote-no-trigger`, 2 of 2) | (shared) |
| Sensitization | `sensitization_raises_through_session_tier_and_decays` | activates | (shared) |
| Scope pre-activation | `scope_primes_note_rules_and_task_text_miss` | activates | 8 |
| Exemplar priming | `exemplar_priming_end_to_end_cache_stable` (seeded verified episode) | **does-not-activate** (`no-path-verifies-an-episode`) | 5 |

Live wire attempts: Tasks 3–5 **39**, Task 6 **58**, total **97** (target under 100). Task 6.1 adds 6 (103 in all). The route is a subscription, so there is no per-call charge.

### New findings (Task 6)

- **F1. Rehearsal writes neither a procedure nor a trigger from a repeated failure on terra.** The main model was scripted (`make verify` failed twice with the same message, then `make prep`, then a pass), so the records were the same in both runs. STM and Rehearsal ran on terra. Rehearsal was shown the two `error` records with `failure=<signature>` and wrote only the `done` episode. In run 2, which records Rehearsal's write attempts, it made no `write_note` attempt of either kind, so no gate refused anything. Two causes, neither tested apart:
  - `REHEARSAL_SYSTEM` (`session/workers/rehearsal.ts:47`) never asks for a trigger or a procedure from failures. "Procedures that worked" is one item in a list, and the trigger kind is described only in the `write_note` schema (`rehearsal.ts:446`).
  - The failure message names its own fix ("run `make prep` first"), which the prompt's "cannot cheaply find again" lets the model skip.
  The offline path (scripted Rehearsal) writes both and the next session shows the procedure and fires the trigger, so the delivery side works.
  **Fixed (Task 6.1).** `REHEARSAL_SYSTEM` gains a repeated-failure rule (481 characters): a `trigger` on a signature seen at least twice, a `procedure` from a failure followed by a passing fix, even when the message names its own fix. Live re-run on terra: both rows `activates` in 1 run of 6 wire attempts. Rehearsal's attempts: trigger (refused `ungrounded`), procedure (ok), episode (ok), trigger (ok); session 2 showed the procedure's pointer and fired the trigger. One run, so this shows activation, not a rate.
- **F2. The lesson nudge's `fixed` signal is narrow.** `hasFailedThenPassed` (`ltm/exchanges.ts:205`) needs the same command line to fail and then pass, and the command must match `TRANSCRIPT_SIGNAL_PATTERNS.outcomes` (`ltm/transcript-signals.ts:32`: `bun test`, `npm test`, `pytest`, `cargo test`, `go test`, `git commit`). A failed-then-fixed `make verify` gives no nudge (checked offline), and a fix run as `npm run setup && npm test` would not repeat the failed line. The live check therefore uses `npm test`. Live run 1 got no nudge in 4 commands; it predates the `commandShapes` diagnostic, so its cause is not recorded. Run 2's pass repeated the failed line, the nudge showed, and terra wrote a `procedure` lesson citing the exchange; session 2 showed its pointer, but terra ran `npm test` before reading it (`preparedFirstNextSession: false`).
- **F3. Exemplar priming cannot activate in normal use.** Rehearsal wrote the session's `done` episode as a candidate (live and offline). Priming delivers verified episodes only, and no path verifies an episode (Task 1 Q6). This is unchanged from Task 5 and goes to the owner with the two Task 5 questions.
- **F4. Graduation needs a test config to reach in a short check.** The defaults are `minSuccesses: 5`, `minSessions: 3`; the check used 3 and 3. With that config the procedure graduated after one yes, the draft parsed, terra loaded and followed the skill in session 4, and the procedure was shown nowhere.

### Owner checkpoint V-1

Per Task 6, a capability that does not activate is not carried into the harness until it is fixed or the owner records why it is measured anyway: Rehearsal procedures, Rehearsal triggers and exemplar priming. The decisions are recorded in the plan under Task 6.

Owner decisions (2026-12-07):

- **Rehearsal procedures and triggers: fix now.** Plan Task 6.1 adds a failure → trigger/procedure rule to `REHEARSAL_SYSTEM` and re-runs the live check. The harness carries them only if they activate.
- **Exemplar priming: left out of the harness.** The episode-verification question goes to plan 223.
- **Candidate facts in priming: no.** Delivery stays verified-only (plan 223).
- **Lessons: measured as is**, with outcome commands the `fixed` signal recognises. Widening the signal goes to plan 223.

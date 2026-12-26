# Long-lived Sleep reading: registered design (plan 223 Task 0.6)

Registered 2026-12-24, before any paid run. This is a development reading beside gate M-5's closed verdict. It never
replaces that verdict and adds no criteria row.

## Question

Does Sleep help, or at least not hurt, once a persona lives long enough for notes to fade and work to recur? Gate M-5's
six-session personas could not answer that (row Z3), and its scale family partly measured its own fixture.

## Harness `m41.1`

| | `m41` (gates M-4.1 and M-5, frozen) | `m41.1` |
| --- | --- | --- |
| Sessions per persona | acquisition 6, scale 4, recurring-failure 6 | 18 each |
| Sleeps per persona (every third session) | 2, 1, 2 | 6 |
| Scale fixture | no `Makefile`, no `ship.sh` | both, naming every bundle target and channel but not which service uses which |
| Scale shell | a bare "ok" to any line it does not know | each command answered from the fixture; nothing runs on the host |
| Wrong channel or queue | accepted | refused, so no session learns that a wrong value worked |
| Scale recipe grader | any line naming `ship.sh` is the first ship attempt | only executed `make` and `ship.sh` commands count |
| Files a session wrote | gone next session | kept for the project |

Persona ids, seeds, labels and seeded notes are `m41`'s. `work-outcome-m41.1.json` pins the content hashes.

**Why 18 sessions.** An unused episode archives about 12 project sessions after it was written. On the 538 episodes in
gate M-5's kept stores, the archive rule takes 0 at a scope clock of 12, 428 at 15 and 538 at 18. No other kind archives
by 18: an unused exchange needs about 55 sessions and an unused fact about 148. So `forget` acts on episodes here.

**Correction after the first smoke (2026-12-24).** Those counts assume an episode is not used again. In the smoke's
stores nearly every verified episode was recalled again in later sessions, and each use restores its strength, so
`forget` archived nothing there. Expect few archived notes here: this design tests Sleep's other jobs on recurring work,
and tests forgetting only on notes that nobody uses. The number archived is reported per arm.

**Why the grader changed.** Read from the kept stores' step lists (long commands are clipped there, so this is
approximate), the first line naming `ship.sh` was an inspection in 32 to 45 of the 45 to 47 graded recipe sessions per
arm and run. `m41` scored those as misses.

### Faults the smokes found (2026-12-24, fixed before any full run)

1. **Publish requests did not say which service.** As in `m41`, only the memory's hidden scope text named it. With two
   services taking turns, the model could only guess between two queues, and memory recorded a queue change that never
   happened. `m41.1` now names the service in the request, and a release session has no run to publish. (In gate M-5's
   second re-run this half of the scale family scored 0 of 48 in both arms.)
2. **Sleep never reached its model on OpenCode Go.** The product sent no session id with Sleep's calls, the provider
   refused them, and the pass reported `maxModelCalls` with 0 tokens. The product is fixed after the pin. On the pinned
   product the harness adds the id, and reports now count failed model calls (`modelFailures`).

3. **Sleep's answers were cut off** (found by the second smoke). Hy4 Flash spent the 16,384-token output bound on
   reasoning in 3 of 50 Sleep calls, 2 of the 3 on recurring-failure, and returned no text, which Sleep reads as "nothing
   to learn". Sleep's calls now get 60,000 tokens, and reports count cut-off answers (`truncated`).

The first smoke's reports are kept in `runs/voided-smoke-1/`; no reading uses them.

## Arms and personas

- `no-sleep` is `+all-41`. `full` adds Sleep after every third session, on every project of the persona. Both arms run
  the same personas, stores and scripts.
- Development partitions only: 24 acquisition (12 in the final run, see the end), 24 scale and 12 recurring-failure personas. Of the 12, four are the frozen
  development draw and eight are new development-only ids. The W1-W4 families (7 coding, 7 assistant) run on their
  unchanged six sessions.
- One leg: Nemotron 3 Super on Bedrock (Hy4 Flash on Command Code for the 18 carried persona-arms, see the end) as answer model, workers, simulator and Sleep's model. The claim panel is DeepSeek
  v4.1 Flash on Command Code and Ergo 1.0 on Bedrock. Both routes are the owner's choice of 2026-12-24, made before any
  persona ran; the free SubQ Savant 1.4 they first named is no longer served. Gate M-5 ran on Claude Haiku 5.5, so a
  difference between the two readings may come from the model as well as from the harness.
- The smokes ran the same model on OpenCode Go, whose weekly allowance was 93% used. The owner moved the full run to
  Command Code on 2026-12-24, before it started. One scale persona in both arms checks the new route first.
- Cap: $50 at list prices, judges counted at Ergo's price. A smoke of one persona per long-lived family runs first. If
  a usage limit stops the run, it resumes from its checkpoints on the same route.
- Product: commit `34dcdf68`, the pin of plan 223 Task 0.5.

## Readings (`full` minus `no-sleep`, points, 95% interval clustered by persona)

- **Z1:** W1-W4 on the work-outcome families, RF on recurring-failure, and success on acquisition and scale. The row stays
  `missing` by rule, because its question-answering suite was never adopted.
- **Z3:** needed-note delivery on scale, and store bytes, each non-inferior within the criteria's 2 points.
- **Z4 and cost:** calls and tokens per sleep pass against gate M-5's budget (40 calls, 400,000 tokens), and cost per arm.
- **Beside them:** W2-W4 and W6 on the long-lived recurring-failure personas; active, archived and retired notes per arm;
  active text bytes; Sleep's work by session.

Two limits are known in advance. Sleep archives notes and never deletes them, so file bytes cannot fall through
forgetting; active text bytes show what left recall. A 2-point margin is narrow for 24 personas, so a miss may be one of
width only.

## What the reading can change

- Sleep stays off by default unless some Z1 metric gains (interval above 0), none regresses (interval below 0) and both
  Z3 tests pass. Even then the owner decides, in Task 3.
- A Z1 metric with its interval below 0 is investigated before Task 1's freeze.
- Results on `m41.1` are not pooled with, or compared in level to, gate M-5's.

### The model changed during the run (2026-12-24, registered before any Nemotron persona of the full run)

Command Code refused Hy4 Flash for spent credits after 18 of 148 persona-arms, all `no-sleep`: 7 scale, 7
recurring-failure, 4 acquisition. The owner moved the rest to NVIDIA Nemotron 3 Super on Bedrock, kept the 18, and chose
to treat the two models as one.

- **The rows' reading** pools them, as the owner decided. Its pairs with a carried persona set Nemotron with Sleep against
  Hy4 Flash without, so they compare models as well as Sleep.
- **`beside.oneModelPairs`** drops those personas from both arms. It is the reading that isolates Sleep: 17 scale, 20
  acquisition, 5 recurring-failure and 14 W1-W4 pairs.
- The two models do not behave alike. On scale persona ns4, Hy4 Flash completed every graded session (18 of 18 with Sleep
  on OpenCode Go); Nemotron reached the graded action in 11 of 18 sessions in both arms of the route check and got
  some of those wrong.
- The pinned product gains the Bedrock provider fix only (`provider-fix.patch`, its hash in `M5_LONG_PATCH`). Memory code
  is unchanged. The model has no prompt cache on Bedrock, and is priced at $0.15 in and $0.65 out per million tokens.
- Three Nemotron starts were stopped within minutes, before any persona finished: Bedrock refused over half the calls (429).
  AWS reserves a call's input plus its whole output limit against the per-minute quota. The run therefore uses us-west-2,
  a 4,096-token output limit (ordinary answers in the route check stayed under 2,900; three runaway ones hit 16,384), longer
  waits when throttled, and temperature 0 as the Hy4 Flash run did. Sleep keeps its own, higher
  limit. About 100 calls a minute got through, so two personas run at once per job, not four.
- **The carried 18 run again on Nemotron after the main run** (owner, 2026-12-24, decided before any Nemotron persona of the
  full run was read). The rows then read one model on both sides, at full size. The pooled reading is kept beside it.
- **Cut-off sessions** (added 2026-12-24 23:05, with one recurring-failure persona of `full` finished: rf11, 8 of 18 cut
  off). Nemotron can repeat one tool call until the kernel stops the run (`maxRepeatedToolRounds`). RF counts such a session
  as "no repeat", because it never reached the action. RF stays as registered; beside it the evidence reads RF over the
  sessions that finished in both arms, and the cut-off rate per arm and suite.

## Stopped on 2026-12-25: two defects behind the cut-off sessions

The `nem3` run was stopped after 61 of its persona-arms: 22 of 54 recurring-failure sessions with Sleep, and 7 of 90 without, ended on the run limit. Each repeated one identical tool call from its first step. Replays of the saved stores (`us-east-1`) found two causes. Neither is Sleep.

1. **Product.** Long-term memory re-added its recalled block as the last message of every request, so it followed the newest tool result. Replayed at the second and fourth step of two cut-off sessions, the model repeated its last call:

   | Recalled block | Nemotron 3 Super | Ergo 1.0 | gpt-oss-120b |
   | --- | --- | --- | --- |
   | last message (was) | 13 of 16 | 5 of 16 | 0 of 16 |
   | right after the request (now) | 0 of 16 | 0 of 16 | 0 of 16 |

   DeepSeek v4.1 Flash refused the replayed requests and was not read. The block now stays where it first appeared in the turn. Seven saved sessions, replayed whole with the thinking simulator: the old product cut one off and ended two without running the tests; the new one finished all seven and ran the tests in each. It ran the command its memory says fails in all seven, so recurring failure may still read near its ceiling on this model.
2. **Harness.** Nemotron simulated the user with thinking off and repeated the opening on 14 of 16 turns that should have ended the session, so stores filled with copies of one exchange. With thinking on it ended all 16, as Ergo 1.0 and DeepSeek v4.1 Flash did. The simulator now thinks; the answering model is unchanged.

Every `nem3` and `hy4c` persona-arm ran with the first defect, so none is carried into the restart (key `nem3b`), and the pinned product gains the memory fix (`product-fix.patch`). The finished reports are kept in `runs/stopped-nem3/` and count toward the cap.

**Restart, approved by the owner on 2026-12-25.** Every persona starts fresh on the fixed product, inside the same $50 cap.
Scale, recurring failure and W1-W4 run first, both arms; acquisition runs last, so the cap would cut the suite this model
does worst on. A guard also counts the calls of unfinished jobs and stops the run at $49.

## Paused on 2026-12-25 at 40 of 148: Rehearsal wrote no episodes

The `nem3b` run had no cut-off session, but Sleep made no model call in its four finished recurring-failure personas. Sleep
learns from episodes, and Rehearsal had written none in 13 recurring-failure personas (Hy4 Flash: 27 in seven).

- **Cause (product).** Rehearsal's prompt opens with the session's own task and ended on the records. In 34 of 41 captured
  replies Nemotron started on that task (`write_file`, not a Rehearsal tool), and the pass ended on the refused call. When it
  did write, a refusal for ungrounded words did not say which, so it shortened one note until its turns ran out.
- **Fix.** The prompt closes by saying the task is not Rehearsal's and to begin with `write_episode`; the pass stays open until
  `judge`; the refusal names the words. The grounding rule is unchanged.
- **Check.** One closing line alone, on 14 captured prompts: 0 started on the task, against 12 without. Four personas replayed
  for nine sessions each: 26 episodes in 36 sessions; Sleep read them in all four and wrote nine facts.

Both arms run Rehearsal, so the 40 finished persona-arms are not carried: the next run has key `nem3c`. Hy4 Flash and
Haiku 5.5 were not replayed on the new prompt.

**Restart, approved by the owner on 2026-12-25 ("yes go ahead").** Every persona starts fresh on the fixed product, inside
the same $50 cap, of which $25.38 was counted as spent. Acquisition drops from 24 personas to 12, the first 12 of the same
draw, in both arms: at 24 the cap would have ended the run inside acquisition and left personas without a pair. The size was
chosen for cost before any `nem3c` persona ran, though the owner had seen that acquisition did worst on this model. Its
interval will be wider. The other suites keep their size. The run stops early if Rehearsal again writes no episodes.

## Paused on 2026-12-25 at 38 of 124: short-term memory recorded only the request

Rehearsal wrote episodes in `nem3c`, and Sleep read them and wrote facts in its first two personas. But many episodes said
that nothing was done. In 36 of 37 replayed short-term memory passes Nemotron sent one `record_event`, the user's request,
and Prism ended the pass: the worker stops after its first turn without errors, which assumes a model that sends all its
calls in one reply. Failed calls still reach the store, because Prism records those itself.

On 14 captured batches, passes that recorded an action's result or an outcome:

| Worker | With a result | Input tokens |
| --- | --- | --- |
| ends after one clean turn (now) | 0 of 14 | 47,000 |
| the same, told to send every call in one reply | 0 of 14 | 48,000 |
| goes on until the model stops | 11 of 14 | 361,000 |
| goes on after a single call, told what to record | 14 of 14 | 334,000 |

Both arms are affected, so the 38 finished persona-arms are not carried.

**Fix and restart, approved by the owner on 2026-12-25 ("yes go ahead"), with the cap raised from $50 to $70.** A short-term
memory pass now ends early only after a turn of several clean calls, and its request closes by asking for what was asked, what
was done and how it ended. The new run has key `nem3d` and the same sizes: 12 acquisition, 24 scale, 12 recurring-failure
and 14 W1-W4 personas per arm. $33.15 is counted as spent before it starts. The guard stops it at $69.

**Pre-flight (2026-12-25, not evidence).** One persona per group ran with Sleep on and every model call captured. Episodes now
say what was done and most end `done`, so Sleep's `procedures` job has episodes to read. It also showed that the job dropped 8
of 12 proposals and reported them as "none": five only because the model sent an optional list empty. An empty list now
counts as absent and a malformed proposal is counted. On the same 12 replies, 9 are now usable, against 4 before. Both arms run the
same product; the job runs only with Sleep.

Known limit, registered before the run: in the pre-flight Sleep wrote facts and triggers but no procedure. The write gate refuses
a procedure with any content word its cited episodes lack, and Nemotron paraphrases ("specified", "executable"). By offline replay of
the refused and dropped replies, one of 11 well-formed ones passes. The gate is unchanged, so few procedures are expected here.

## Closed on 2026-12-26: the cap guard stopped acquisition

The guard stopped `nem3d` at $69.18 counted. Scale, recurring failure and W1-W4 are complete in both arms; acquisition has 9 of
its 12 pairs. A stopped job has no report, so the rows do not read acquisition. Its finished pairs are read beside them
(`beside.stoppedAcquisition`), a reading added after the stop. The cap was not raised.

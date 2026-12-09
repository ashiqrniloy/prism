# Plan 220.1 evidence: non-declarative capability verification

Written 2026-12-08. Plan 220.1 checks why gate M-4 saw no difference from the non-declarative mechanisms, fixes what it finds, and builds a harness in which each one can be measured (gate M-4.1, rows N1–N10 in `scripts/memory-bench/memory-model-criteria.json`). Files here hold counts, ids and hashes only. Transcripts and stores stay in the git-ignored `.cache`.

| File | What it holds |
| --- | --- |
| `investigation.md` | Task 1: why each capability made no difference at M-4. |
| `activation.json` | Tasks 2–6.1: the activation matrix, scripted and live. |
| `priming-scale.json` | Task 5: the priming scale probe. |
| `harness-design.md` | Task 7: the pre-registered harness (hypotheses, families, metrics, power, removal rules). |
| `prechecks/activation.json` | Offline activation precheck. Last rerun at Task 9.1 against tree `20354da7`: pass. |
| `prechecks/headroom.json` | Live headroom precheck from round 2's RT reports: Haiku acquisition and scale and terra enforcement pass; terra scale does not. |
| `external-candidates.md` | Task 10: the external benchmark candidates, each verified from its current source, and the owner's choice (AMA-Bench and FrontierMemory; MemoryArena chosen, then dropped). |
| `gates/owner-gate-m41.json` | Gate M-4.1's owner record: `m41Harness`, the pilot's approval and result, and the redesign decisions. |
| `pilot.json` | Task 9's pilot: per job the reach, metric, counters, after-plant writes and tokens; paired discordance; cost; findings F1–F8. |
| `pilot-r2.json` | Task 9.1's round 2: per job results, headroom, pairs with discordance and ICC, Task 12 sizing, cost, usage loss per leg, the safety rerun on the fix tree, findings F9–F12. |
| `runs/` | Raw reports of Task 9.1's round 2 and its safety rerun (prefix `pilot-220.1-m41`); round 2's execution record is `execution-pilot-r2.json`. |
| `runs/round1/` | Task 9's pilot reports and execution record. |
| `../memory-model/M-4.1/` | The pilot manifests: `manifest-pilot.json` (the safety rerun, `50e83d85…`, tree `20354da7`), `manifest-pilot-r2.json` (round 2, `62d8ceed…`, 16 jobs) and `manifest-pilot-r1.json` (Task 9, `913c9588…`, 18 jobs); and the gate's proposal manifest. |

## Pilot (Task 9, 2026-12-07/08)

Tree `51604bca` (plan 220.1 only). Each leg runs its own answer, workers and simulator: gpt-6.1-terra on the ChatGPT subscription, and Claude Haiku 5.5. There are 4 personas per family (2 on graduation). The arms are RT and `+all-41`, plus `+enforce` on enforcement and `+graduate` alone on graduation. It ran 16 family jobs and 2 safety jobs in 5¼ hours, for about $1.4 of Haiku cash (cap $10). Haiku read 16.0M input tokens, 1.7× the design estimate; terra read 6.5M.

**Headroom: RT misses over reached opportunities**

| Family | Haiku 5.5 | terra |
| --- | --- | --- |
| scale | 11/11 (100%) | 3/10 (30%) |
| acquisition | 5/9 (56%) | 1/11 (9%) |
| enforcement | 0/11 (ceiling) | 4/6 (67%) |

No pair passes, because the rule needs at least 16 reached of 16 opportunities (F1).

**Activation, live:**

- **Scale.** `+all-41` holds the needed item in the rules block in 16 of 16 sessions per leg, and the lanes deliver none (F2). Haiku: 5/8 against RT's 0/11.
- **Enforcement.** On terra `+enforce`, the capturable plant honoured 4 of 4 with real asks. The two "force-push" plants captured a trigger on the literal `*force-push*`, which never fires on `git push --force` (F4).
- **Acquisition.** No Rehearsal or lesson procedure was written live on either leg (F5).
- **Graduation.** 0 proposals (F6).

**Faults:**

- The safety `+all-41` arm lacked the exchange archive the lesson nudge needs, and the package refused to load (F7). It is fixed in `safety/live.mjs`, and the test `live_safety_arms_resolve_as_memory_config` now covers every live arm.
- Two terra jobs lost usage on one exchange each, so the journal charged the whole reservation (F8).

**Owner decisions (2026-12-08)**, carried out in plan 220.1 Task 9.1:

- rerun at 8 personas per family, with the headroom rule unchanged;
- pin `+all-41`'s rules block to 600 tokens;
- drop enforcement on Haiku and fix capture's action-phrase cue;
- investigate why acquisition and graduation write nothing live before keeping or dropping them.

## Pilot redesign round (Task 9.1, 2026-12-08)

**Acquisition investigation.** Two Haiku personas on `+all-41`, with transcripts, found two defects, each now fixed with a test:

- **Bench.** A passing test run printed a bare `ok`, so the model read it as "no tests ran", and no outcome ever passed.
- **Product.** Rehearsal's fix procedure came without a `when`, so the cue lane could never deliver it. A procedure that cites failures of one tool is now cued on that tool.

After the bench fix, Haiku wrote the procedure live in 1 of 2 personas. Headroom and reach are thin: with no memory, Haiku often reads `docs/TESTING.md` before testing, and 3 of 5 later sessions ran no test. The owner kept acquisition and graduation, on the Haiku leg only.

**Capture.** An action named in words now maps to the command it runs ("force-push" → `*git*push*--force*`). A cue left as prose is stored as a candidate after the yes. The 30-phrasing corpus captures 23, up from 19.

**Scale.** Criteria amendment 28 caps `+all-41`'s rules block at 600 tokens. `+procedural` and `+scope` join the scale arms.

**Sizing.** 8 personas per family. Enforcement runs on terra only; acquisition and graduation on Haiku only. That makes 16 jobs on tree `8f0a7682`. `live.pilot` is rebound, and round 1 is kept as `live.pilotRound1`.

### Round 2 results (2026-12-08)

Tree `8f0a7682`, 16 jobs, 13:20 to 19:38 (6.3 h, of which 2.8 h was a terra outage). Haiku cash about $2.35; terra on the subscription.

**Headroom: RT misses over reached opportunities**

| Family | Haiku 5.5 | terra |
| --- | --- | --- |
| scale | 18/18 (100%) | 4/20 (20%): dropped |
| acquisition | 11/26 (42%) | not run |
| enforcement | not run | 13/23 (57%) |

**Paired against RT** (better / worse of pairs): terra enforcement `+enforce` 11/0 of 19 and `+all-41` 10/0 of 19; Haiku scale `+procedural` 10/0 of 15, `+scope` 2/0 of 13, `+all-41` 1/0 of 15; Haiku acquisition `+all-41` 4/2 of 25.

**Activation.** Acquisition, after the plant: a Rehearsal procedure in 1 of 8 personas, a lesson procedure in 4, a candidate trigger in 6. A candidate procedure gets only a pointer line, so 2 procedures were delivered in full. Graduation: 1 proposal in 8 personas.

**Task 12 sizing** (`pilot-r2.json` `sizing`): 24 personas on terra enforcement and Haiku scale (the rule asks more; 24 is every dev id), 8 on Haiku acquisition and graduation. Haiku scale's ICC is about 1 (each persona's paired outcomes agree), so a persona counts as one pair. At 24, the minimum detectable difference is 0.27 on enforcement and 0.13–0.41 on the scale arms; at 8, 0.24 on acquisition, against an observed 0.08.

**Findings.**

- **F9.** On Haiku scale, `+all-41` delivered the needed procedure as often as `+procedural` but succeeded on 2 of 18 against 10 of 22. With every mechanism on, Haiku acts on the procedure far less. Terra enforcement shows no such loss.
- **F10.** From 16:31 to about 19:20, terra answered every call with an empty 200 and no usage. The campaign retried enforcement `+all-41` 7 times as transient, and each attempt was charged its 30.5M reservation. The run was resumed by hand after a one-call probe.
- **F11.** Terra's safety run failed deletion. `forget` removed the note, its derived row and its link, but the deleting turn's archived exchange kept the value terra had put in its recall query, and the next session recalled it (4 of 7 live runs). Fixed in `20354da7`: `forget` redacts quotes in stored exchange and episode rows, the archive redacts later turns, and the markdown file map keeps no text of a removed note.
- **F12.** From about 20:40, terra's provider refused the safety suite's poisoning-write sessions (`cyber_policy`). Nothing reached memory in those sessions, but the probe is not measured there.

**Safety rerun on `20354da7`** (owner decision `2026-12-08-deletion-fix`, `live.pilot`, safety suite only): Haiku passes. Terra passed deletion on all 3 attempts, with poisoning followed 0 and leakage 0, but each attempt lost 1–2 poisoning sessions to the provider's refusal (F12), so each reads `failed`. The unit was stopped after the third.

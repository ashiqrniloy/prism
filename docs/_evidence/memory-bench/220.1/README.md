# Plan 220.1 evidence: non-declarative capability verification

Written 2026-12-08. Plan 220.1 checks why gate M-4 saw no difference from the non-declarative mechanisms, fixes what it finds, and builds a harness in which each one can be measured (gate M-4.1, rows N1–N10 in `scripts/memory-bench/memory-model-criteria.json`). Files here hold counts, ids and hashes only. Transcripts and stores stay in the git-ignored `.cache`.

| File | What it holds |
| --- | --- |
| `investigation.md` | Task 1: why each capability made no difference at M-4. |
| `activation.json` | Tasks 2–6.1: the activation matrix, scripted and live. |
| `priming-scale.json` | Task 5: the priming scale probe. |
| `harness-design.md` | Task 7: the pre-registered harness (hypotheses, families, metrics, power, removal rules). |
| `prechecks/activation.json` | Offline activation precheck. Rerun at Task 9 against tree `51604bca`: pass. |
| `prechecks/headroom.json` | Live headroom precheck from the pilot's RT reports: no (model, family) pair passes. |
| `gates/owner-gate-m41.json` | Gate M-4.1's owner record: `m41Harness`, the pilot's approval and result, and the redesign decisions. |
| `pilot.json` | Task 9's pilot: per job the reach, metric, counters, after-plant writes and tokens; paired discordance; cost; findings F1–F8. |
| `runs/` | Raw pilot reports and the execution record (prefix `pilot-220.1-m41`). |
| `../memory-model/M-4.1/` | The pilot manifest (`913c9588…`, 18 jobs) and the gate's proposal manifest. |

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

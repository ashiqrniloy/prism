# Plan 223 Task 0.5: gate M-T's deferred agent-work rows

Development evidence, 2026-12-23/24. Files hold counts, ids, rates and hashes only; held-out partitions were not read.

| File | What |
| --- | --- |
| `owner-gate.json` | The owner's models, cash cap and pin, the approved manifest hashes, and the choices the assistant made |
| `manifest.json`, `manifest-smoke.json` | The 20 jobs (19 deferred by gate M-T, plus the work-outcome comparator) and the six-job smoke |
| `runs/` | Per-job reports, execution manifests and campaign summaries |
| `evidence.json` | Every pair, the stage dispositions, the lifecycle summaries, tokens and cost (`deferred-mt.mjs --evidence`) |

**Setup.** Claude Haiku 5.5 answered, worked and simulated in every arm; the tiered arm's Rehearsal ran on DeepSeek v4.1 Flash. 70 development personas (420 sessions) per work-outcome arm, seven seeds per lifecycle arm. Product: local snapshot `34dcdf68` (tag `dmt-pin-34dcdf68`), product hash `26d6f212`. All 20 jobs completed on their first attempt with no failed session. `RT` and `full-r` are one configuration on this product, so `full-r` is every pair's comparator.

## Stage verdicts

Points, arm minus `full-r`, with 95% intervals; negative means removing the stage is worse. R1 is the lifecycle's use-verified share. W6 (task success) sits beside and decides nothing.

| Arm (stage removed) | W1 | W2 | W3 | Lifecycle R1 | W6 | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `RT-cues` (cue field) | -2.14 [-6.43, 2.14] | -5.29 [-10.86, 0.43] | +1.2 [-5.93, 8.03] | -0.07 [-9.86, 9.74] | -7.38 [-14.52, -0.48] | keep |
| `RT-time` (time cue) | -1.43 [-5, 2.86] | +0.57 [-5, 6.14] | -1.2 [-8.63, 5.95] | -0.43 [-7.87, 7.61] | -1.43 [-8.57, 5.48] | keep |
| `RT-context` (context cue) | -0.71 [-4.29, 3.57] | -0.14 [-5.43, 5.14] | +3.2 [-3.16, 9.43] | -3.07 [-13.54, 7.59] | -5.71 [-12.62, 1.19] | keep |
| `RT-assoc` (association) | +0.71 [-2.14, 4.29] | -5 [-9.86, -0.14] | +2 [-5.1, 9.2] | +10.36 [0.04, 20.59] | -5 [-11.67, 1.9] | owner |
| `RT-modes` (recall modes) | -1.43 [-5, 2.86] | +2.43 [-4.14, 8.86] | +2 [-5.65, 9.8] | +0.69 [-8.96, 12.92] | +0.24 [-9.29, 10] | keep |
| `RT-meta` (metamemory) | 0 [-2.86, 3.57] | +2 [-4.29, 8.43] | -0.8 [-6.8, 5.49] | +1.03 [-7.64, 10.24] | +1.43 [-6.43, 9.52] | keep |
| `RT-strength` (strength priors) | +0.71 [-2.14, 4.29] | +2.14 [-4.29, 8.57] | +2.8 [-4.78, 10.32] | -10.09 [-20.13, 4.14] | +3.33 [-4.05, 10.71] | keep |

- **No default changes.** Gate M-T had switched no stage off, so no stage comes back on. `RT-assoc` goes to the owner and stays on until they decide.
- **`RT-assoc` points both ways.** Removal is worse on W2 and better on R1. Both intervals barely exclude 0, and the permutation test gives p = 0.057 and p = 0.125. Among 28 intervals, one or two would exclude 0 by chance.
- **"Keep" means "not shown safe to remove".** The margin is 2 points and these intervals are about ±3 to ±14 wide.
- **What this run could not decide.** Six of the seven stages already missed the margin on AMA-Bench at gate M-T, so no result here could switch them off. `RT-context` is the exception, and its LoCoMo row was never run.

## Probation and tiered pairs

| Arm | W1 | W2 | W3 | Lifecycle R1 | W6 | D (needed notes delivered) |
| --- | --- | --- | --- | --- | --- | --- |
| `full-r-noprobation` | -1.43 [-5, 2.86] | +4.57 [-1.43, 10.43] | +0.4 [-5.74, 6.75] | -23.24 [-31.59, -14.6] | +5.24 [-3.1, 13.1] | -12.93 [-16.52, -9.31] |
| `full-r-tiered` | -2.14 [-5.71, 0.71] | +3.43 [-2.72, 9.71] | -1.6 [-9.68, 6.48] | -12.91 [-21.84, -4.29] | +4.05 [-3.81, 11.67] | +0.9 [-2.57, 4.26] |

Verified / written semantic notes, by kind and by how a later session was shown the note:

| Arm | Kind | Probation | Recall only | Not shown |
| --- | --- | --- | --- | --- |
| `full-r` | preference | 6/16 | 0/3 | 0/7 |
| `full-r` | fact | 21/49 | 0/2 | 0/23 |
| `full-r` | decision | 0/3 | - | 0/6 |
| `full-r` | procedure | 0/1 | - | 0/2 |
| `full-r-noprobation` | fact | - | 1/16 | 0/63 |
| `full-r-noprobation` | preference | - | 2/21 | 0/28 |
| `full-r-noprobation` | decision | - | 0/3 | 0/4 |
| `full-r-noprobation` | trigger | - | - | 0/1 |
| `full-r-noprobation` | procedure | - | 0/1 | 0/3 |
| `full-r-tiered` | fact | 18/79 | 0/16 | 0/48 |
| `full-r-tiered` | decision | 1/10 | 0/2 | 0/5 |
| `full-r-tiered` | preference | 5/15 | 0/10 | 0/19 |
| `full-r-tiered` | procedure | 0/3 | - | 0/1 |

- **Probation is what verifies notes.** Without it 3 of 140 notes verify, against 27 of 112 with it, and `D` falls. W1-W3 do not move detectably.
- **DeepSeek writes more notes and a smaller share verify**: 24 of 208 against 27 of 112. The verified counts are about equal. Its work-outcome rows show no detectable difference.
- The lifecycle store snapshots of both arms are kept outside git in `.cache/memory-bench/219/full-r/223-dmt.h55.multi-session-lifecycle.<arm>/<seed>/`; their hashes are in `evidence.json` (`lifecycle.<arm>.snapshots`).

## Tokens and cost

Tokens per success are the arm's own (judges excluded). USD is list price: Haiku for the arm, Ergo 1.0 at $1 / $3 per million for the panel (third-party price lists; the Bedrock bill is authoritative).

| Arm | Successes of 420 | Tokens per success | Work-outcome USD | Judges USD | Lifecycle USD |
| --- | --- | --- | --- | --- | --- |
| `full-r` | 212 | 133,844 | 2.80 | 3.57 | 0.92 |
| `RT-cues` | 181 | 152,181 | 2.70 | 1.35 | 0.90 |
| `RT-time` | 206 | 131,932 | 2.67 | 1.33 | 0.90 |
| `RT-context` | 188 | 145,744 | 2.68 | 1.31 | 0.89 |
| `RT-assoc` | 191 | 142,628 | 2.75 | 3.33 | 0.89 |
| `RT-modes` | 213 | 127,770 | 2.72 | 1.36 | 0.92 |
| `RT-meta` | 218 | 122,486 | 2.57 | 1.32 | 0.89 |
| `RT-strength` | 226 | 118,054 | 2.63 | 1.23 | 0.90 |
| `full-r-noprobation` | 234 | 109,329 | 2.46 | 1.35 | 0.90 |
| `full-r-tiered` | 229 | 115,118 | 3.30 | 1.06 | 1.12 |

The run and its smoke cost about $51.71 from the wire logs, under the $75 cap. `evidence.json`'s `spendUsd` (54.79) is an upper bound: it also prices the two subscription routes, DeepSeek and gpt-6.1-terra.

## Limits

- **R3 is unread for `full-r` and `RT-assoc`.** Every gpt-6.1-terra call failed in those two jobs, so none of their 200 sampled claims has a verdict. W1-W3, W6, D and the lifecycle use no judge. The cause is not confirmed; a token refresh inside the job or a keyring timeout under load are the candidates. From 02:04 on 2026-12-24 a helper refreshed the grant from outside, and every later job judged all 200.
- **The built-in cash check under-priced the judges during the run**, at Haiku's rate. Real cost was tracked from the wire logs, and the check now prices them apart. That edit changes the harness hash, so a rebuilt manifest no longer equals the approved one.
- The laptop slept from 20:03 to 00:01. The jobs in flight resumed, with no failed or retried session.
- Lifecycle `factRecall` is not read here (a known harness artefact, see the backlog).

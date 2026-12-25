# Gate M-3, row R3: the re-read on the calibrated panel (plan 222 Task 2.1)

Gate M-3 is closed, and its `verdicts.json` stays as written: there, R3 reads `missing`, because its panel was uncalibrated (development reading 0.34, on gate M-3's measurement). Plan 222 Task 2.1 re-read R3 once, on 2026-12-21.

- **Panel:** Claude Sonnet 5.5 + Amazon Ergo 1.0, calibrated by plan 222 Task 2 (kappa 0.815, assistant labels; `222/audit/claim-calibration.json`).
- **Measurement:** plan 219.2 Task 19's. Each Rehearsal write's claim is judged against the STM records it cites. A claim whose panel lost quorum is re-judged once, then reported apart.
- **Run:** `full-r` on gate M-3's seven development personas (`wc6`, `wc10`, `wc1`, `wc4`, `wa5`, `wa3`, `wa7`). One route, `opencode-go/deepseek-v4.1-flash` (owner, 2026-12-21).
- **Reading:** 25 of 29 judged claims supported, **0.862** (Wilson 95% [0.694, 0.945]). Of the 33 claims sampled, 4 are unresolved. Labels: 25 supported, 4 partially supported, 0 unsupported, 0 contradicted.
- **Verdict:** R3's test (supported ≥ 0.9) is **missed**. As plan 222 Task 2.1 requires, the miss goes to the owner before plan 223. This is development evidence on one route; plan 223 reads R3 held out.

Evidence: `docs/_evidence/memory-bench/222/r3/r3-reread.json`; the run, manifest and owner approval are under `docs/_evidence/memory-bench/222/r3/` and in `222/gates/owner-gate-k1.json` (`task2_1`).

## Post-fix 40-persona rerun (2026-12-21, `task2_1_rerun`)

After the miss-investigation product and harness fixes (`22806a57`, `97d5d3e1`), R3 was re-read on 40 development personas (23 coding + 17 assistant, including gate M-3's seven) on the same route and calibrated panel (`docs/_evidence/memory-bench/222/r3/r3-reread-rerun.json`, `222/gates/owner-gate-k1.json` `task2_1_rerun`):

- **Reading:** 147 of 163 judged claims supported, **0.902** (Wilson 95% [0.847, 0.939]). Of 176 claims sampled, 13 are unresolved and 0 uncited. Labels: 147 supported, 15 partially supported, 0 unsupported, 1 contradicted.
- **By type:** `episode` 67/81 supported (0.827; 14 partially supported, 4 unresolved, 96 `citedNotes`); `semantic` 80/82 supported (0.976; 1 partially supported, 1 contradicted, 9 unresolved, 49 `citedNotes`). `droppedCites: 3`.
- **Judge failures:** Amazon Ergo 1.0 **0 failures** (down from 13/45; raising `CLAIM_JUDGE_MAX_TOKENS` to 16,384 resolved its truncation); Claude Sonnet 5.5 had **13 `verdict_json`** failures (all 13 unresolved claims; Ergo called all 13 `supported`).
- **Verdict:** **pass** (`0.902 ≥ 0.9`), narrowly (Wilson interval spans 0.9, episodes still carry 14/15 partials). Whether R3 blocks plan 223 remains the owner's call. Spend: under $7.25 for the rerun (under $9.80 combined for Task 2.1 of its $15 share).

# Task 15 powered sample sizes (T2)

Executed 2026-12-02 with zero live model calls. Counts, ids, hashes and USD estimates only.

## Rates (`opencode-go/hy4-flash`)

Derived from the paid gate M-3 `opencode-go/hy4-flash` wire logs (`rawUsage.opencode.list_cost` and `allowance`, max error <= 5e-9 across 1,005 exchanges):

- Uncached input: `$0.07` / 1M tokens
- Cache read: `$0.003` / 1M tokens
- Output (including reasoning): `$0.281` / 1M tokens
- OpenCode Go subscription allowance: `60%` of list cost (`allowanceFactor = 0.6`)

## Prospective sizing for gates M-T to A (`alpha = 0.05` two-sided, `power = 0.80`)

Status: `proposed-awaiting-owner-approval` (recorded in `memory-model-criteria.json` amendment 14 and `task15-powered-sizing.json`).

| Row | Suite | M-3 measured | Current dev | Sized dev | Achieved MDE | `hy4-flash` list USD | OpenCode Go allowance USD |
| --- | --- | --- | --- | --- | --- | ---: | ---: |
| `R6` | LoCoMo temporal (`full-r` vs `P`) | +16.67pp (12/12 vs 10/12) | 12 q / 7 conv (MDE 25.67pp) | 60 q / 10 conv (`n_eff = 40` at ICC 0.10) | 13.89pp (ICC 0) / 16.53pp (ICC 0.10) | `$1.86` (shared ingest) / `$10.30` (unshared) | `$1.12` (shared) / `$6.18` (unshared) |
| `W1` (`R2`, `L1`, `Z1`) | Work-outcome (`full-r` vs `session`) | +7.14pp (0/14 vs 1/14) | 7 personas / 14 W1 rows (MDE 16.02pp) | 70 personas / 140 W1 rows (40 coding, 30 assistant; `n_eff = 112` at ICC 0.25) | 6.16pp (ICC 0) / 6.84pp (ICC 0.25) | `$7.19` | `$4.31` |
| `R1` | Multi-session lifecycle (`full-r`) | 23.48% (27/115; seed mean 23.64%, SD 4.93pp) | 7 seeds / 115 writes (point-estimate floor = 7 seeds) | 15 seeds (~246 writes; seed-level two-sided) | 3.57pp (seed-level vs 20% bar) | `$5.10` | `$3.06` |
| `AMA-Bench` (beside `R5`) | AMA-Bench (`full-r` vs `P`) | +3.13pp (12 ep / 144 q; episode SD 11.25pp, ICC 0.0211) | 12 ep / 144 q (MDE 9.10pp) | 102 ep / 1,224 q (40 ep at +5pp target) | 3.12pp (episode-level) | `$14.26` (`$5.59` at 40 ep) | `$8.55` (`$3.36` at 40 ep) |
| **Total (shared LoCoMo ingest)** | | | | | | **`$28.41`** | **`$17.05`** |

Notes and supply constraints:
- **R6:** LoCoMo10 has 10 conversations total (321 temporal questions: 12 dev, 6 heldout-a, 6 heldout-b, 297 residual pool). If within-conversation ICC reaches 0.25, effective pairs asymptote at `K / ICC = 40`. Shared per-conversation ingest (Task 23) cuts the 60-question pair cost from `$10.30` to `$1.86`. `heldout-a` and `heldout-b` stay untouched.
- **W1:** Extended `work-outcome-coding.json` (+36 dev personas, `wc12`–`wc47`) and `work-outcome-assistant.json` (+27 dev personas, `wa9`–`wa35`) in label-blind `SHA-256(seed:id)` order, preserving the 4:3 family ratio (`40` coding + `30` assistant = `70` dev personas, `140` W1 rows). The original 12/9 three-way draw (`baseIdsHash` `0afe60bd…`, `bfb4907b…`) and `heldout-a` / `heldout-b` are byte-identical to plan 209 Task 5.
- **R1:** `minWrites = 32` (against baseline 0) stays unchanged. At M-3's 23.48% pooled share, 7 seeds sits right at the point-estimate clearance floor (106 writes -> 7 seeds). Seed-level two-sided 80% power to clear 0.20 needs 15 seeds (`$5.10`); unclustered binomial sensitivity needs 66 seeds (`$22.44`).
- **AMA-Bench:** 184 eligible episodes <= 100k tokens across 6 domains (24 reserved in `heldout-a` + `heldout-b`, 160 available for `dev`). `OPENWORLD_QA` has only 7 eligible total (max 3 dev), so scaling past 12 dev episodes draws proportionally from the remaining 5 domains. Costs cover `hy4-flash` answer + worker routes; separate judge routes (`muse-spark` / `deepseek`) are billed apart.

## Criteria pins updated

| File | Previous hash | New hash | Held-out untouched |
| --- | --- | --- | --- |
| `work-outcome-coding.json` (`idsHash`) | `0afe60bde67d5bd5a6e0c316a96d90f4e7a48033a7b6aa75a929b7565c82a016` (`baseIdsHash`) | `a5182e79ec481d191aa4ee206d45a2347a1060103891ac5169773afeac76895c` | yes (`wc3, wc5, wc11, wc7`; `wc9, wc8, wc0, wc2`) |
| `work-outcome-assistant.json` (`idsHash`) | `bfb4907b13aa27c2e1148a0939371f220550948de2f6f9ba9cec4ee962ea0984` (`baseIdsHash`) | `13da54ddf7ad32b6175f5337b73da97a74f276e66968b149bab6650a84bf6b98` | yes (`wa4, wa6, wa1`; `wa8, wa0, wa2`) |
| `work-outcome-criteria.json` | `d30681ec13dfd1e9f01ce9fdfe8ad2caa674b97182210c12788bd0bc77717bd2` | `bddeb7b39e7d86f29e9e76b2ff23bd77f7bcee3de515fce5f8f3a7d81edf276f` | yes |
| `memory-model-criteria.json` (amendment 14) | `ec6358497d3568bd1931fa7e52e3b60226b885b7795b65f0c099924d189d8e73` | `74f1e8f74e20fe636f936918a2dc3487a0a80a94fb1260bbaf1c16e8c90e6ebb` | yes (closed gates M-1 `1a768299…` and M-3 `ec635849…` unchanged) |
| `cleanup-criteria.json` (closed) | `ee1a7b5840477e69fff2b43dc4a908c96de4f8e0b3ca2c441eaadc304c934c80` | unchanged | yes (`verifyCleanupCriteria` accepts recorded `work-outcome-criteria.json` amendment hashes) |

## Verification

- `bun test` on 12 affected suites (`power`, `memory-model-criteria`, `cleanup-criteria`, `decision-record`, `rehearsal-gate`, `work-outcome`, `screen`, `stats`, `stm-gate`, `re-plan`, `long-session`, `robustness`): 102 pass, 1 skip, 0 fail.
- `bun scripts/memory-bench/robustness.mjs --verify-criteria memory-model-criteria.json`, `--verify-criteria cleanup-criteria.json`, and `work-outcome/metrics.mjs --verify-criteria`: pass.
- `bun run typecheck`: pass.
- `src/__tests__/docs.test.ts`: 69 pass, 0 fail.
- `bunx biome check` on changed scripts and `git diff --check`: pass.

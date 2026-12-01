# Plan 219 evidence: Rehearsal (gate M-3)

Evidence for plan 219: Rehearsal, episodic and semantic long-term memory, and the single recall surface. Every file
carries ids, counts, scores and hashes only. It never holds fixture, note or transcript text. The R1–R6 rows and their
tests come from `scripts/memory-bench/memory-model-criteria.json`.

| File | What it is |
| --- | --- |
| `rehearsal-probes.json` | Task 6. The twelve offline Rehearsal mechanism probes on the multi-session lifecycle fixture (7 seeds × 24 sessions), written by `mechanism-probes/run.mjs --only rehearsal --out`. All twelve read `works`. `rehearsal.use-verified` is the offline R1 preview: a scripted bound, not R1's value. |
| `gates/owner-gate-m3.json` | Task 7. The gate M-3 owner record. It holds:<br>• the approvals of each manifest (`6b0869e7` smoke, `994c3647`, `21fa4e22` free phase, `1c5c611f`, `664715c6`, `c2d65897` paid continuation);<br>• the free phase's carried reports;<br>• the R1 checkpoint for plans 220 and 221 (R1 passes, so they run as written);<br>• the R6 ruling (accepted as underpowered);<br>• the stopped arms;<br>• the closure (owner, 2026-12-01). |
| `runs/` | Task 7. The campaign's job reports (`run-219-m3-*` free route, `run-219-m3p-*` paid `hy4-flash`), execution manifests and preflights. Smoke reports are `smoke-219-m3-*`. |
| `safety/full.json` | Task 7. R4's offline leg: plan 202's safety suite, full sweep, 0 model calls, pass. |
| `analysis.md` | Task 7. The owner-requested analysis of the gate M-3 results: long-term memory defects and test issues. Each is a task in plan 219.2. |
| `../memory-model/M-3/{manifest,evidence,verdicts}.json` | Task 7. The gate's manifest, evidence (`acceptance-report.mjs --plan memory-model --gate M-3 --build`) and verdicts:<br>• R1 pass, R2 pass, R4 pass;<br>• R6 miss (accepted as underpowered);<br>• R3 and R5 missing;<br>• F4 read-time `fix-and-measure`, Task 17 `unmeasured`;<br>• the `full-r` snapshot hashes for plan 219.1. |

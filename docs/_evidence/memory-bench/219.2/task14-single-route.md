# Task 14 one route per gate and unrun arms

Executed 2026-12-02 with zero live model calls.

| Check | Offline result |
| --- | --- |
| Manifest single-route check | `assertGateRoutes` accepts a manifest naming one `answer`, one `worker` and one `simulator` route (with `full-r-tiered` varying only `rehearsalModel`). Missing roles, multi-route arrays/lists, or any job disagreeing with the gate's routes throw `GateRoutes`. `assertM3Paired` also refuses differing worker routes within a suite. |
| Cross-route pair refusal | `assertPairRoutes`, `m3WorkPair`, `m3QaPair` and `buildM3Evidence` refuse any pair whose two arms ran on different answer, worker or simulator routes, or pooled multiple routes across items (`GateCrossRoute`). Assistant-signed records or records without a reason are refused. |
| Owner-recorded cross-route pairs | When recorded by the owner (`{ recordedBy: "owner", reason }`), `buildM3Evidence` reports the pair with `crossRoute: true, decisive: false` and both routes. `memoryModelGateVerdict` evaluates cross-route decision rows (`R2`, `R6`) as `missing` (never `pass` or `miss`), and `m3Task17Disposition` leaves `no-regression` `unmeasured`. Same-route pairs remain decisive (`pass`). |
| Route preflight probe | `preflightM3` checks the catalog and probes every unique route via `probeOpenCodeGoRoute`. Using an offline `fetch` stub, HTTP 200 SSE succeeds and HTTP 400 `"isn't included"` throws before any job starts. |
| Mid-gate route disappearance | `permanentFailure` / `routeUnavailableFailure` matches HTTP 400 `"isn't included"` in both `failure.message` and `failure.cause.message` as `"model-unavailable"`; `transientFailure` and `freeRouteInterruption` return `false`. Running `runCampaign` end-to-end offline on 2 `m3-script` jobs with `freeRouteRetries: true` and `haltOnRouteUnavailable: true` recorded 1 `failed-permanent` attempt (`cause: "model-unavailable"`), set `journal.status = "route-unavailable"`, and never launched job 2. |
| Plan 219.1 amendments | Amended plan 219.1 Task 2 (no `full-r-tiered` snapshots from plan 219 Task 7; side-by-side cue-quality reading waits for gate M-T's single-route snapshots) and Task 9 (gate M-T re-runs both the probation pair and the `tiered` pair on work-outcome and lifecycle on one route under the single-route gate pattern). |

## Verification

- Affected `scripts/memory-bench` suites (`rehearsal-gate`, `campaign-robustness`, `campaign`, `baseline`, `memory-model-criteria`, `stm-gate`, `robustness`, `multi-session-live`, `ama-bench`, `work-outcome/`): 127 pass, 1 skip, 0 fail.
- `bun run typecheck`: pass.
- `src/__tests__/docs.test.ts`: 69 pass, 0 fail.
- `bunx biome check` on changed scripts and `git diff --check`: pass.

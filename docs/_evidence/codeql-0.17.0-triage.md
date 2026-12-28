# CodeQL alert triage — release 0.17.0

Snapshot taken 2026-12-28 from the GitHub code-scanning API before candidate dismissals:

- `refs/heads/main` at `ccf6a6444d21653918f456cd2e1e39deea1def1a`: **105 open alerts** (85 high, 20 medium).
- `refs/heads/release/0.17.0` candidate: **31 new alerts** compared with `main` (numbers above 274 and moved locations).
- Dismissals applied through `PATCH /repos/ashiqrniloy/prism/code-scanning/alerts/{number}` with the reasons and comments recorded below.

Main snapshot by severity: 85 high, 20 medium.
Main dispositions: 43 fixed on the release branch, 62 dismissed with a reason.
Candidate new dispositions: 1 fixed, 30 dismissed with a reason.

## Main alerts (105)

| Alert | Severity | Rule | Location | Disposition | Reason / dismissal comment |
| ---: | --- | --- | --- | --- | --- |
| #106 | high | `js/file-system-race` | `scripts/e2e-coverage-gate.mjs:236` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #114 | medium | `js/file-access-to-http` | `src/pinned-fetch.ts:216` | dismissed (false positive) | Pinned fetch forwards the caller-supplied request body; no filesystem read feeds this HTTP request. |
| #119 | medium | `js/http-to-file-access` | `scripts/vendor-hermes-skills.mjs:113` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #144 | high | `js/insufficient-password-hash` | `scripts/provider-login.mjs:211` | dismissed (false positive) | Fingerprint is a truncated SHA-256 of public client/host IDs for comparison only; no password hashing or credential storage. |
| #146 | high | `js/clear-text-logging` | `scripts/provider-login.mjs:340` | dismissed (false positive) | Logs only public grant metadata (ref, status, expiry, scope, fingerprints); no token or secret is printed. |
| #147 | medium | `js/prototype-polluting-assignment` | `packages/tools/work/src/documents/patch.ts:171` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #148 | medium | `js/prototype-polluting-assignment` | `packages/tools/work/src/documents/patch.ts:193` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #149 | high | `js/insecure-randomness` | `src/contracts-core/session.ts:492` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #150 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:134` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #151 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:737` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #152 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1003` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #154 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1028` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #155 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1029` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #158 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1062` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #159 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1068` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #160 | high | `js/insecure-randomness` | `src/session-stores.ts:898` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #161 | high | `js/incomplete-url-scheme-check` | `packages/tools/web/src/obscura/__tests__/web.test.ts:237` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #163 | high | `js/incomplete-url-substring-sanitization` | `packages/providers/kilo/src/__tests__/kilo.test.ts:245` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #164 | high | `js/incomplete-url-substring-sanitization` | `packages/tools/web/src/obscura/__tests__/web.test.ts:224` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #165 | high | `js/incomplete-url-substring-sanitization` | `packages/tools/work/src/diagrams/xml.ts:53` | dismissed (false positive) | Forbidden-format guard looks for literal Visio namespace strings in input; this is format detection, not URL host validation. |
| #166 | high | `js/incomplete-url-substring-sanitization` | `packages/tools/work/src/diagrams/xml.ts:54` | dismissed (false positive) | Forbidden-format guard looks for literal Visio namespace strings in input; this is format detection, not URL host validation. |
| #167 | high | `js/incomplete-url-substring-sanitization` | `scripts/retired-providers.test.mjs:101` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #168 | high | `js/incomplete-sanitization` | `scripts/litellm/free-models.mjs:172` | dismissed (false positive) | Developer inventory/benchmark or maintenance script matches generated labels or repo manifests; not untrusted input validation. |
| #169 | high | `js/incomplete-sanitization` | `scripts/registry-deprecate.mjs:35` | dismissed (false positive) | Developer inventory/benchmark or maintenance script matches generated labels or repo manifests; not untrusted input validation. |
| #176 | high | `js/polynomial-redos` | `packages/providers/kilo/src/auth.ts:228` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #177 | high | `js/polynomial-redos` | `packages/providers/ollama-cloud/src/native.ts:313` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #178 | high | `js/polynomial-redos` | `packages/providers/openrouter/src/models.ts:89` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #179 | high | `js/polynomial-redos` | `src/provider-kit/systemone.ts:185` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #180 | high | `js/polynomial-redos` | `src/provider-kit/tool-names.ts:19` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #181 | high | `js/redos` | `src/__tests__/package-config.test.ts:173` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #184 | medium | `js/unsafe-code-construction` | `src/testing/scripted-cli.ts:159` | dismissed (false positive) | new Function only parses a caller-provided function's own source to verify it is self-contained; it is never invoked and not attacker-controlled runtime input. |
| #185 | medium | `js/missing-origin-check` | `packages/tools/coding/src/agent/grep-worker.ts:40` | dismissed (false positive) | Dedicated Node worker_threads entry; messages arrive only from its parent Worker, not a cross-origin window. |
| #187 | high | `js/regex/missing-regexp-anchor` | `packages/tools/web/src/__tests__/domains.test.ts:22` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #188 | high | `js/file-system-race` | `apps/prism-agent/src/evals/suite.ts:98` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #190 | high | `js/file-system-race` | `packages/memory/core/src/fabric/lock.ts:49` | dismissed (false positive) | Lock contention retry reads the lock and handles EEXIST/missing files; stale reclamation is bounded by owner pid and mtime checks; manual lock protocol covered by tests. |
| #191 | high | `js/file-system-race` | `packages/memory/core/src/fabric/index.ts:646` | fixed | fixed in commit 26a1a860 (plan 278 Task 16) with open-handle/fstat reads or anchored matcher |
| #197 | high | `js/file-system-race` | `scripts/cache-parity/provider-probe.test.mjs:307` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #198 | high | `js/file-system-race` | `scripts/memory-bench/journal.mjs:309` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #200 | high | `js/file-system-race` | `src/__tests__/host-surface-gate.test.ts:64` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #201 | high | `js/file-system-race` | `src/driver-kit/git-exclude.ts:43` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #202 | high | `js/file-system-race` | `src/testing/driver-conformance.ts:677` | dismissed (false positive) | Testing helper probes atime in a private mkdtemp directory it alone creates; no untrusted concurrent file access. |
| #206 | medium | `js/http-to-file-access` | `scripts/context-rot/history.mjs:56` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #207 | medium | `js/http-to-file-access` | `scripts/litellm/up.mjs:65` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #208 | medium | `js/http-to-file-access` | `scripts/memory-bench/audit/zero-score.mjs:245` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #209 | medium | `js/http-to-file-access` | `scripts/memory-bench/coding.mjs:277` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #210 | medium | `js/http-to-file-access` | `scripts/memory-bench/datasets.mjs:189` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #211 | medium | `js/http-to-file-access` | `scripts/wire-proxy.mjs:584` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #212 | medium | `js/http-to-file-access` | `scripts/wire-proxy.mjs:615` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #213 | high | `js/polynomial-redos` | `packages/extensions/hooks-json/src/handlers/mcp.ts:39` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #214 | high | `js/polynomial-redos` | `packages/knowledge/rag/src/connectors/google-drive.ts:53` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #215 | high | `js/polynomial-redos` | `packages/knowledge/rag/src/connectors/google-drive.ts:92` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #216 | high | `js/polynomial-redos` | `packages/knowledge/rag/src/connectors/google-drive.ts:131` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #217 | high | `js/polynomial-redos` | `packages/knowledge/rag/src/connectors/google-drive.ts:199` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #218 | high | `js/polynomial-redos` | `packages/memory/system/src/ltm/scope/identity.ts:32` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #219 | medium | `js/bad-code-sanitization` | `packages/extensions/hooks-json/src/__tests__/compile.test.ts:461` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #220 | high | `js/incomplete-sanitization` | `scripts/memory-bench/work-outcome/long-session.test.mjs:127` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #221 | high | `js/incomplete-url-substring-sanitization` | `packages/extensions/context-engineering/src/__tests__/fold.test.ts:47` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #222 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1021` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #223 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1036` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #224 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:1039` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #225 | medium | `js/file-access-to-http` | `scripts/registry-deprecate.mjs:170` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #227 | high | `js/insecure-temporary-file` | `packages/extensions/store-jsonl/src/jsonl-store.ts:386` | dismissed (false positive) | Store writes use randomBytes temp names with exclusive create beside the configured session file; the flagged lines are read-only opens in the configured store directory. |
| #228 | high | `js/insecure-temporary-file` | `packages/extensions/store-jsonl/src/jsonl-store.ts:578` | dismissed (false positive) | Store writes use randomBytes temp names with exclusive create beside the configured session file; the flagged lines are read-only opens in the configured store directory. |
| #229 | high | `js/insecure-temporary-file` | `scripts/memory-bench/work-outcome/long-session.mjs:289` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #232 | high | `js/file-system-race` | `packages/hosts/host-builder/src/check/runner.ts:151` | fixed | fixed in commit 26a1a860 (plan 278 Task 16) with open-handle/fstat reads or anchored matcher |
| #233 | high | `js/file-system-race` | `packages/hosts/host-builder/src/lookup/docs.ts:65` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #234 | high | `js/file-system-race` | `packages/hosts/host-builder/src/install/install.ts:164` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #235 | high | `js/file-system-race` | `packages/knowledge/wiki/src/ingest.ts:111` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #236 | high | `js/file-system-race` | `packages/memory/core/src/fabric/index.ts:486` | fixed | fixed in commit 26a1a860 (plan 278 Task 16) with open-handle/fstat reads or anchored matcher |
| #238 | high | `js/file-system-race` | `packages/memory/system/src/ltm/files.ts:154` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #239 | high | `js/file-system-race` | `packages/memory/system/src/ltm/scope/identity.ts:104` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #240 | high | `js/file-system-race` | `scripts/cache-parity/live.mjs:154` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #241 | medium | `js/http-to-file-access` | `scripts/memory-bench/cleanup-campaign.mjs:991` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #242 | medium | `js/http-to-file-access` | `scripts/memory-bench/stm-gate.mjs:531` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #243 | high | `js/regex/missing-regexp-anchor` | `packages/extensions/guardrail-packs/src/packs/coding-standard.ts:9` | fixed | fixed in commit 26a1a860 (plan 278 Task 16) with open-handle/fstat reads or anchored matcher |
| #244 | high | `js/regex/missing-regexp-anchor` | `scripts/memory-bench/stm-gate.mjs:416` | dismissed (false positive) | Developer inventory/benchmark or maintenance script matches generated labels or repo manifests; not untrusted input validation. |
| #245 | high | `js/file-system-race` | `scripts/memory-bench/external/compact-bench/fetch.mjs:110` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #246 | high | `js/redos` | `packages/tools/coding/src/security/__tests__/command-rules.test.ts:51` | dismissed (used in tests) | Test deliberately supplies a catastrophic regex to assert the compiler rejects nested quantifiers. |
| #247 | high | `js/insecure-randomness` | `src/testing/state-concurrency-conformance.ts:291` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #248 | high | `js/incomplete-url-substring-sanitization` | `packages/hosts/a2a/src/codec.ts:254` | dismissed (false positive) | Checks exact extension identifier membership in a string array; no URL host validation or sanitization. |
| #249 | high | `js/file-system-race` | `packages/extensions/context-files/src/skills.ts:98` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #250 | high | `js/file-system-race` | `scripts/memory-bench/external/compact-bench/screen.mjs:245` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #252 | high | `js/file-system-race` | `scripts/memory-bench/external/compact-bench/screen.mjs:397` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #253 | high | `js/file-system-race` | `scripts/memory-bench/external/loca-bench/pilot.mjs:179` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #254 | high | `js/file-system-race` | `scripts/memory-bench/external/loca-bench/pilot.mjs:377` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #255 | high | `js/file-system-race` | `scripts/memory-bench/external/loca-bench/pilot.mjs:471` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #256 | high | `js/file-system-race` | `scripts/release.mjs:157` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #257 | high | `js/insecure-temporary-file` | `packages/extensions/store-jsonl/src/jsonl-store.ts:474` | dismissed (false positive) | Store writes use randomBytes temp names with exclusive create beside the configured session file; the flagged lines are read-only opens in the configured store directory. |
| #258 | high | `js/regex/missing-regexp-anchor` | `scripts/limits-inventory.mjs:36` | dismissed (false positive) | Developer inventory/benchmark or maintenance script matches generated labels or repo manifests; not untrusted input validation. |
| #259 | high | `js/file-system-race` | `scripts/memory-bench/session-bench-long/pressure.mjs:530` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #260 | high | `js/polynomial-redos` | `packages/tools/work/src/skills/load.ts:42` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #261 | high | `js/insecure-randomness` | `src/testing/store-conformance.ts:777` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #262 | high | `js/unvalidated-dynamic-method-call` | `scripts/memory-bench/external/frontiermemory/adapter.mjs:403` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #263 | high | `js/file-system-race` | `packages/extensions/hooks-json/src/compile.ts:136` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |
| #264 | high | `js/file-system-race` | `packages/extensions/keyring/src/__tests__/store-concurrency.test.ts:154` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #265 | high | `js/file-system-race` | `packages/extensions/store-jsonl/src/jsonl-store.ts:235` | dismissed (false positive) | Store writes use randomBytes temp names with exclusive create beside the configured session file; the flagged lines are read-only opens in the configured store directory. |
| #266 | high | `js/file-system-race` | `packages/memory/core/src/fabric/index.ts:507` | fixed | fixed in commit 26a1a860 (plan 278 Task 16) with open-handle/fstat reads or anchored matcher |
| #267 | high | `js/file-system-race` | `scripts/memory-bench/session-bench/stm-check.mjs:113` | dismissed (won't fix) | Single-process developer/benchmark script reads or writes files in its own private workspace; operator-run tooling, not shipped runtime. |
| #268 | medium | `js/http-to-file-access` | `scripts/memory-bench/dense/embedders.mjs:151` | dismissed (won't fix) | Operator-run developer/benchmark script writes chosen outputs from operator-configured endpoints or local fixtures; not shipped runtime. |
| #269 | medium | `js/bad-code-sanitization` | `packages/hosts/driver-process/src/__tests__/line-limit.test.ts:281` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #270 | medium | `js/bad-code-sanitization` | `packages/hosts/driver-process/src/__tests__/line-limit.test.ts:294` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #271 | high | `js/file-system-race` | `packages/extensions/context-files/src/__tests__/package.test.ts:79` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #272 | high | `js/file-system-race` | `packages/extensions/hooks-json/src/__tests__/failure-policy.test.ts:178` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #273 | high | `js/file-system-race` | `packages/tools/work/src/connectors/__tests__/upload-source.test.ts:41` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #274 | high | `js/file-system-race` | `src/driver-kit/materialize.ts:203` | fixed | fixed on release/0.17.0 branch (present on main ccf6a644; absent from candidate analysis) |

## New alerts on the release candidate (31)

These are alerts whose numbers did not exist in the main snapshot; they were introduced by 0.17.0 work or moved to new locations on the release branch and are listed separately from main as the plan requires.

| Alert | Severity | Rule | Location | Disposition | Reason / dismissal comment |
| ---: | --- | --- | --- | --- | --- |
| #275 | high | `js/insufficient-password-hash` | `packages/tools/web/src/__tests__/pdf-fixtures.ts:99` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #276 | high | `js/reflected-xss` | `packages/tools/browser/src/__tests__/live.test.ts:932` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #277 | high | `js/useless-regexp-character-escape` | `src/__tests__/docs.test.ts:148` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #278 | high | `js/incomplete-url-substring-sanitization` | `packages/hosts/channels/src/__tests__/email.test.ts:62` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #279 | high | `js/incomplete-url-substring-sanitization` | `packages/hosts/channels/src/__tests__/twilio.test.ts:184` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #280 | high | `js/incomplete-url-substring-sanitization` | `packages/tools/browser/src/__tests__/live.test.ts:1350` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #282 | high | `js/incomplete-sanitization` | `packages/tools/coding/src/agent/__tests__/code-nav-tool.test.ts:673` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #284 | high | `js/clear-text-logging` | `scripts/provider-login.mjs:341` | dismissed (false positive) | Logs only public grant metadata (ref, status, expiry, scope, fingerprints); no token or secret is printed. |
| #285 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:56` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #286 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:57` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #287 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:58` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #288 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:64` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #289 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:82` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #290 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:83` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #291 | medium | `js/prototype-polluting-assignment` | `packages/tools/openapi/src/normalize-3-0.ts:84` | dismissed (false positive) | Only deletes own schema keys and assigns fixed literal schema fields; parsed OpenAPI __proto__ own keys are never assigned to, so Object.prototype is not mutated. |
| #296 | high | `js/file-system-race` | `packages/memory/core/src/fabric/lock.ts:48` | dismissed (false positive) | Lock contention retry reads the lock and handles EEXIST/missing files; stale reclamation is bounded by owner pid and mtime checks; manual lock protocol covered by tests. |
| #297 | high | `js/file-system-race` | `packages/memory/system/src/ltm/__tests__/erase.test.ts:36` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #298 | high | `js/file-system-race` | `packages/tools/coding/src/agent/__tests__/notebook-edit.test.ts:291` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #300 | high | `js/file-system-race` | `scripts/memory-bench/ontology-audit.mjs:158` | dismissed (won't fix) | Developer benchmark/audit script reads files it wrote in its own workspace; operator-run tooling, not shipped runtime. |
| #301 | high | `js/file-system-race` | `scripts/release.mjs:161` | dismissed (won't fix) | Single-process release CLI reads and rewrites version files under the repo checkout; operator-run build tooling. |
| #302 | high | `js/file-system-race` | `src/__tests__/manifest-trust-store.test.ts:128` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #306 | high | `js/regex/missing-regexp-anchor` | `src/__tests__/codec-server-tools.test.ts:305` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #307 | medium | `js/missing-origin-check` | `packages/tools/coding/src/agent/document-readers/pdf-worker.ts:51` | dismissed (false positive) | Dedicated Node worker_threads entry; messages arrive only from its parent Worker, not a cross-origin window. |
| #309 | high | `js/insecure-temporary-file` | `packages/extensions/store-jsonl/src/jsonl-store.ts:282` | dismissed (false positive) | Store writes use randomBytes temp names with exclusive create beside the configured session file; the flagged line is a read-only open in the configured store directory. |
| #310 | high | `js/insecure-temporary-file` | `packages/tools/coding/src/__tests__/shell-spill.test.ts:294` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #311 | high | `js/insecure-temporary-file` | `packages/tools/coding/src/__tests__/shell-spill.test.ts:301` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #312 | high | `js/insecure-temporary-file` | `packages/tools/coding/src/agent/__tests__/shell-background-release.test.ts:165` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #313 | high | `js/insecure-temporary-file` | `packages/tools/coding/src/agent/__tests__/shell-background-release.test.ts:168` | dismissed (used in tests) | Test-only fixture or assertion using synthetic inputs; not shipped runtime code. |
| #314 | high | `js/insecure-temporary-file` | `packages/tools/coding/src/agent/output-accumulator.ts:200` | dismissed (false positive) | Spill file name is randomBytes(16) under os.tmpdir and created with open(..., "wx", 0o600); this read opens the same handle-owned path. |
| #315 | medium | `js/file-access-to-http` | `src/pinned-fetch.ts:230` | dismissed (false positive) | Pinned fetch forwards the caller-supplied request body; no filesystem read feeds this HTTP request. |
| #316 | high | `js/file-system-race` | `packages/tools/coding/src/checkpoints.ts:103` | fixed | fixed in commit `26a1a860` (open-handle/fstat reads in checkpoints). |

## Verification state

- Main open alerts after dismissals: **43** — all fixed on the release branch, awaiting merge to main so CodeQL closes them there. No unresolved main findings remain.
- Candidate open alerts after dismissals and the fixes in `26a1a860`/`7ce6bfe5`/`e606ce24`: **0**. Verified after the CodeQL job succeeded in release run `52248270536` on `e606ce24`; the six alerts still listed until that analysis were the fixed locations 191, 232, 236, 243, 266, 316. Main's remaining 43 are the fixed locations awaiting merge in Task 17.
- Dismissal reason categories: `false positive` = rule does not match the actual dataflow/contract with the proof in the comment; `used in tests` = test-only fixture/assertion; `won't fix` = operator-run developer/benchmark script outside the shipped runtime.
- `new alerts on the candidate are listed separately` is satisfied by the second table above; all 31 received a disposition.

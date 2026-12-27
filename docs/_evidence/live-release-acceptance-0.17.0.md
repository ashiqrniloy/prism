# Live release acceptance, 0.17.0 (plan 278 Task 15)

- **Run:** Task 15, owner-gated live acceptance under D6.
- **Date:** 2026-12-27 22:04–22:16 UTC (2026-12-28 +06:00).
- **Commit:** `d29d1e8a` (the Task 14 release SHA, one plan-note commit after gate commit `99e6202a`) plus this task's live-test route selector and Graph reply fix. No provider, kernel or version change.
- **Operator:** repository owner authorized the paid run in the 2026-12-28 task instruction; executed by the Pi assistant. Credentials came only from `~/.config/prism/live.env` (mode `0600`, outside the repository); no key was requested, printed or committed.
- **Raw runs:** [`live-release-acceptance-0.17.0/`](live-release-acceptance-0.17.0/) holds the matrix report and logs for every run and feature check below. All files passed the secret-leak check against every env-file credential value.

## Owner scope (D6, 2026-12-28)

- **One model only:** `opencode-go` / `hy4-flash` (gateway display name "Hy4.1 flash", canonical `tencent/hy4-flash`). No other provider or model id was called.
- **Purpose:** product acceptance, not provider benchmarking. Provider-only rows, provider-specific wires needing another vendor's model, and a provider quality comparison are out of scope.
- **Accounts:** no Microsoft 365, Google Workspace, Google shared-drive, Confluence Cloud or hosted-CDP test account/recipient was named. No live connector write was made. Untested live paths are named in the package READMEs (`packages/tools/work`, `packages/knowledge/rag`, `packages/tools/browser`); local real-process/real-wire checks ran where possible.
- **Spending:** no explicit numeric ceiling was supplied beyond the one-model approval. All calls used `hy4-flash` at its live catalog rates ($0.07/M input, $0.281/M output, $0.003/M cache read). Logged usage across T1, T2 and the small diagnostic probes is under 25k input and under 10k output tokens: estimated total **under $0.01**. No spending anomaly occurred.

## Preflight

```sh
export PRISM_LIVE_ENV_FILE="$HOME/.config/prism/live.env"
timeout 120s bun scripts/live-preflight.mjs --suite providers/opencode-go --probe
```

`pre-flight passed` (rc 0): env file exists, mode 0600, outside repo; `PRISM_LIVE_PROVIDER_TESTS`, `OPENCODE_GO_API_KEY` present; 1 credential checked not committed; `probe opencode-go (GET /models)` 42 models. No generation call in preflight.

## T1 — provider row (`providers/opencode-go`), strict

The live test now registers only the routes the configured models belong to, so overriding all three model variables with `hy4-flash` exercises the supported chat route (the metric displays Hy4.1 flash on the OpenAI Chat Completions route; its catalog entry advertises `structured_output: true` and implicit cache).

```sh
PRISM_LIVE_STRICT=1 PRISM_LIVE_FILTER=providers/opencode-go \
PRISM_LIVE_OPENCODE_GO_CHAT_MODEL=hy4-flash \
PRISM_LIVE_OPENCODE_GO_MESSAGES_MODEL=hy4-flash \
PRISM_LIVE_OPENCODE_GO_RESPONSES_MODEL=hy4-flash \
timeout 1800s bun run test:live
```

| Run | Tests | Duration | Result | Failures and classification |
|---|---|---|---|---|
| 1 — full strict matrix run | 7: 5 pass, 2 fail | 29.14 s | **failed** (exit 1) | `live_structured_output_with_tool_calls`: `structured tool-loop run executed no tool call`; `live_warm_prefix_cache_probe`: `Warm chat-route replay reported no cached tokens` |
| 2 — rerun of both failed tests, same prompts | 2: 0 pass, 2 fail | 11.73 s | **failed** (exit 1) | Both reproduced deterministically. Both classified **`provider-behavior`**, not `prism` |

Per scenario in run 1:

| Scenario | Status | Usage / duration |
|---|---|---|
| `live_text_generation_streams_and_leaks_no_secret` | pass | 27 in / 90 out; 3.14 s |
| `live_two_turn_tool_loop_with_thinking_replay` | pass | turn 1 215/163, turn 2 405/134; 5.98 s |
| `live_structured_output` (native JSON Schema) | **pass** | 31 in / 767 out; 9.01 s; schema validated |
| `live_structured_output_with_tool_calls` | **fail — provider-behavior** | 2.54 s (rerun 3.93 s). Wire probe (`probe-structured-tool.log`) shows the gateway received both the tool definition and `response_format: json_schema`; the model returned a JSON object (`{"location":"Tokyo","temperature":"22"}` / `??` variant) and reasoning but **no `tool_calls` chunks at all**. Prism decoded the response correctly; no Prism assertion about encoding/codec failed. |
| `live_abort_signal_is_observed_before_first_request` | pass | 1.16 ms |
| `live_error_response_leaks_no_secret` | pass | 1.21 s |
| `live_warm_prefix_cache_probe` | **fail — provider-behavior** | 7.08 s (rerun 7.53 s). Both turns reported `cacheReadTokens: 0`; the follow-up probe (`probe-cache-header.log`) confirms Prism sent the same `x-opencode-session` affinity header on both turns and no response_format, while the gateway reported no cached tokens. The catalog advertises implicit cache; this is gateway/model reporting, not a missing Prism request field. |

No `transport` or `prism` failure occurred. The strict row is recorded as **failed due to 2 provider-behavior scenarios**, not green.

## T2 — SDK journey (`release/journey-*` equivalent for the D6 model), strict

The manifest's two T2 rows are Command Code and Ollama Cloud; both use other models and were out of D6 scope. The shared journey file's supported ad-hoc provider path was run for `opencode-go` with `hy4-flash`:

```sh
cd apps/prism-agent
PRISM_LIVE_PROVIDER_TESTS=1 PRISM_LIVE_RELEASE_JOURNEY=1 \
PRISM_LIVE_JOURNEY_PROVIDER=opencode-go \
PRISM_LIVE_OPENCODE_GO_JOURNEY_MODEL=hy4-flash \
timeout 1800s bun test --timeout=0 src/__tests__/live-provider-journey.test.ts
```

**Result: 13 pass, 0 fail** (3 hermetic + 10 live scenarios), 127 assertions, 164.03 s. Budget: **31 / 36 requests**, **21,707 / 80,000 input tokens**, 1 catalog request. Leak scan passed on every scenario; scenario 2 confirmed `thinking=replayed`.

| Scenario | Requests | Input tokens | Duration |
|---|---:|---:|---:|
| 1 stream contract | 1 | 543 | 2.94 s |
| 2 tool loop (thinking replayed) | 2 | 1,183 | 4.00 s |
| 3 approval suspend/resume across processes | 2 | 1,235 | 6.33 s |
| 4 gate integrity | 2 | 1,242 | 7.58 s |
| 5 rewrite re-gate | 6 | 7,949 | 36.96 s |
| 6 ownership isolation | 2 | 1,114 | 8.86 s |
| 7 limits | 3 | 1,748 | 7.26 s |
| 8 compaction | 9 | 4,919 | 30.46 s |
| 9 remote, two principals | 2 | 1,219 | 4.44 s |
| 10 abort | 2 | 555 | 53.04 s |

## T2c — cache parity

**Not run.** `release/cache-parity` has two enabled cells (Command Code and Ollama Cloud), both outside D6; the OpenCode Go parity cell is deferred to after 0.13.0 by the owner decision of 2026-11-08 and D6 approved no other model. No parity verdict is claimed. The only cache attempt was T1's warm-prefix probe above, which failed provider-behavior with `cacheReadTokens: 0`.

## Provider behavior added since 0.16.1

| Check | Result | Evidence |
|---|---|---|
| `opencode-go` structured output | **pass** (single-turn native JSON Schema); structured+tool loop **provider-behavior fail** | T1 `live_structured_output` pass; failure and wire probe recorded above |
| Anthropic `count_tokens` | **not run live — D6 model scope** | requires an Anthropic model; offline `count-tokens.test.ts` passed in the 84-pass provider offline run |
| Web search with citations on both wires (unit of OpenAI citation indexes) | **not run live — D6 model scope** | requires Anthropic Messages and OpenAI Responses models; offline `codec-citations`, `codec-server-tools`, `codec-refusal` passed; OpenAI citation-index unit remains live-unverified |
| LiteLLM response headers | **not run live — no local proxy; D6 scope** | `docker compose`/daemon unavailable; `LITELLM_API_KEY` present but no running pool (live suite skips "LITELLM_API_KEY is not set" only because the direct test invocation did not load the env file; proxy at 127.0.0.1:4000 absent). Offline LiteLLM provider tests passed; live headers remain unverified |

Offline provider command: `bun test --timeout=0 packages/providers/anthropic/src/__tests__/count-tokens.test.ts src/__tests__/codec-citations.test.ts src/__tests__/codec-server-tools.test.ts src/__tests__/codec-refusal.test.ts packages/providers/litellm/src/__tests__` → **84 pass, 2 skip, 0 fail** (skips are the two LiteLLM live suites).

## Connector and feature checks

| Check | Result | Detail |
|---|---|---|
| **Graph reply (`toRecipients` semantics)** | **live not run — no test account; leak risk fixed fail-closed** | Graph docs (message: reply/createReply) say `message` properties update the reply and the example calls `toRecipients` adding a recipient; with `/reply` the default sender/replyTo can be combined with `toRecipients`. D6 supplied no Microsoft 365 account, so the live question could not be answered. `packages/tools/work` now uses `createReply` → PATCH approved subject/body/To → GET `$select=toRecipients,ccRecipients,bccRecipients` → require exact approved set (delete + refuse on any extra/unknown/CC/BCC recipient) → send. Named offline tests `graph_reply_reaches_only_approved_recipients` and `graph_reply_refuses_a_draft_that_keeps_an_unapproved_recipient` pass. Live account check named untested in work README. |
| Guest-list update | **offline only** | no Microsoft 365/Google test account named; `calendar-body.test.ts` and connector suites pass (54 pass / 1 skip across work connector run; skip is gws live); README names live unverified |
| `gws` / `m365` command-line paths (`--upload`, `--userName`) | **offline only** | no `gws`/`m365` binary or signed-in account on host; `gws-live.test.ts` skipped; fake-CLI argv/upload/user tests pass; README names untested |
| Google shared drive: remove member, folder permission | **offline only** | no `PRISM_TEST_DRIVE_ACCESS_TOKEN`; `google-drive-live.test.ts` skipped; `connector-recovery.test.ts` includes `removed_member_loses_every_file_with_the_next_sync`, `access_drive_does_not_report_is_found_by_a_full_listing`, `file_missing_from_a_repeated_listing_is_deleted` and passed; rag README names live untested |
| Confluence Cloud | **offline only** | no Confluence credential/account; `confluence-connector.test.ts` passed (withholding, restrictions, throttling, pagination); rag README names live untested |
| One MCP server with resources and prompts | **pass, real local process** | Real `@modelcontextprotocol/server` `McpServer` over stdio subprocess through `@arnilo/prism-extensions/mcp`; `mcp_resources_list`, `mcp_resource_read` (untrusted envelope), prompt command `mcp:docs:review`, and `mcp:status` connected passed (`mcp-resources-prompts.log`) |
| One proxy allowing CONNECT to an IP address | **pass, local real CONNECT proxy** | `egress-proxy.test.ts` 8/8 pass; opens a real CONNECT tunnel to pinned `93.184.216.34:443` with TLS target; includes auth-redaction and denied-target checks. No external enterprise proxy was available to test. |
| Remote browser | **pass, local Chromium over CDP** | `PRISM_TEST_PLAYWRIGHT=1 bun test ... -t 'remote browser'` → 4/4 pass (browsing, hop guard, back/forward cache, reconnect, proxy/upload/download); no hosted vendor endpoint was supplied, named in browser README |
| Public `web_crawl` | **pass** | `https://example.com/` → 1 page, 200, `robots.txt` 404 check; `https://www.iana.org/` → 3 pages (home/about/domains), `robots.txt` 200, truncated at `maxPages: 3`, all 200. Logs committed; `web` README records the run. |

## Offline suites run for the untested paths

- Work connectors: `connector-ops.test.ts`, `calendar-body.test.ts`, `connector-ops-package.test.ts`, `gws-live.test.ts` → **54 pass, 1 skip, 0 fail**.
- RAG connectors: `connector-recovery.test.ts`, `confluence-connector.test.ts`, `google-drive-live.test.ts` → **31 pass, 1 skip, 0 fail**.
- Provider product checks: **84 pass, 2 skip, 0 fail** (above).

## Failure classification summary

| Class | Count | Items |
|---|---:|---|
| `prism` | 0 | No product assertion/defect failure; no task reopened |
| `transport` | 0 | none |
| `provider-behavior` | 2 | T1 structured tool loop returned JSON without tool call; T1 warm cache reported 0 cached tokens; both reproduced on the allowed one rerun |
| out of D6 scope / no accounts | — | other providers' T1 rows, T2c cells, provider-specific live wires; live connector writes, hosted remote browser and enterprise proxy |

## Security

- Credentials read only from `~/.config/prism/live.env`; key values never entered argv, logs, reports or this evidence.
- No live connector writes, no recipients outside named accounts were used (none were named).
- Graph HTTP reply fix removes reliance on `/reply` recipient semantics and verifies the outgoing draft; live Graph verification remains an owner follow-up in `plans/backlog.md`.

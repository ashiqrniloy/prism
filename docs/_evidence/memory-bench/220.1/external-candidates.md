# Plan 220.1 Task 10: external benchmark candidates for the non-declarative capabilities

Written 2026-12-08. Every row below was checked on 2026-12-08 against its current source: the arXiv page, the repository README and LICENSE, the dataset card or the leaderboard. Where a claim could not be checked it says **unverified**. A candidate that cannot be verified, or that has no licence we can use, is listed but **not offered**. Nothing was downloaded or cloned in this task. AMA-Bench was read from the copy plan 219 already pinned (`.cache/memory-bench/219/ama-bench/`, sha256 `45c36052…`).

**Capabilities.** The four families are:

- **P**: procedures (procedural memory, lessons as a procedure writer, skill graduation);
- **R**: triggers and rules (conditioned responses, rule capture, sensitization, i.e. enforcement);
- **Pr**: priming (scope pre-activation, exemplar priming);
- **A**: acquisition (learning from the agent's own earlier sessions, then applying it later).

**Cost basis.** These are the models the owner chose for gate M-4.1 (`ownerDecisions.m41Harness`):

- **Claude Haiku 5.5:** $0.10/M input, cache reads at about 0.1×, $0.50/M output. This is the pilot's basis in `pilot-r2.json`.
- **gpt-6.1-terra:** runs on the ChatGPT subscription, so $0 cash, but it is rate-limited.

Cost per task is an **estimate**. It scales the upstream token figure, where one is published, to Haiku's prices. Simulator and judge models fixed by the suite are priced separately.

## Summary

| Candidate | Verified | Licence (code / data) | Moves | Agent tasks across sessions? | RT headroom likely? | Adapter effort | Offered |
| --- | --- | --- | --- | --- | --- | --- | --- |
| STATE-Bench, Agent Learning Track | yes | MIT / in the MIT repo (synthetic) | P (core), A (offline only), R (indirect) | agent tasks, but learning is offline from the train split; test tasks are independent | yes (best about 59 pass@1), but memory gain is small (+3–5 against a run-to-run std of 1–3) | medium: a Python `BaseAgent` proxy; the simulator and judge are locked to GPT-5.4 | **yes** |
| τ²-bench (tau2-bench, "τ-bench 2.0") | yes | MIT (code; the data has no separate licence) | A, P (train→test experience reuse); R only through our own cross-session wrapper | agent tasks with a DB end-state check; cross-session only as our protocol | yes on a held-out split (EDV: no memory 76.4 → 85.1) | medium: a Python agent class or gym loop that proxies to TS; the LLM user simulator can be one of our models | **yes** |
| SkillsBench | yes | Apache-2.0 | P, Pr (curated skills), A (self-generated condition) | coding and tool tasks in Docker; independent unless we order them as a stream | yes (Haiku 4.5: 11.0 → 27.7 with skills) | medium–high: Docker/Harbor, no documented custom-agent hook | **yes** |
| ALFWorld (text) as an Evo-Memory-style stream | yes | MIT (TextWorld MIT; bundled Fast Downward GPL-3.0) | P, A, Pr (exemplar retrieval) | text-environment agent tasks in a stream (household, not coding) | strong (Memp +35–40 points; Evo-Memory 0.18 → 0.74–0.92) | low–medium: pip install, turn-by-turn Python env | **yes** |
| TravelPlanner | yes | MIT / CC-BY-4.0 | P, weakly | planning tasks, independent | mixed (Memp: hard constraints *fall* with memory) | medium | yes (weak) |
| MemoryArena | yes | **code: none stated** / data CC-BY-4.0 | declarative carry-over; not P or R | agent tasks across dependent sessions | near the floor (SR 0.09–0.20; the oracle adds ≤0.16) | high: preview code, missing submodule, JDK/pyserini/FAISS | **no** (no code licence; declarative) |
| AMA-Bench | yes (pinned) | MIT / MIT | none of the four | QA over one episode's own trajectory | n/a | done | **no** (no procedural items; see below) |
| LifelongAgentBench | yes | **none shown** | P, A | shell/SQL task stream, deterministic | strong (Llama-3.1-8B DB 0.19 → 0.78) | high (Docker; no custom-agent doc) | **no** (no licence) |
| EvoMemBench | yes | **no LICENSE** | P, A; R in QA form | cross-episode tool and ALFWorld subsets | finding: long context competes | medium | **no** (no licence) |
| Evo-Memory (protocol) | paper only | no code released | P, A, Pr | stream protocol over ALFWorld, BabyAI etc. | strong | rebuild | **no** (no code); its protocol is reused in the ALFWorld row |
| EvoLink-Bench (arXiv 2611.34400) | abstract only | no code listed | P (claimed) | office/SWE streams | unverified | n/a | **no** (unverified) |
| StreamBench | partly | paper CC BY-SA 4.0; code licence **unverified** | Pr, A (exemplar streams) | single-turn tasks, not stateful sessions | small–medium (+2 to +22) | medium | **no** (code licence unverified; not this product's work) |
| MemoryAgentBench | yes | MIT | declarative only | QA over injected context | n/a | n/a | **no** (QA) |
| WebArena / Mind2Web | yes | Apache-2.0 / CC-BY-4.0 | P, A | browser tasks | WebArena +5–12; Mind2Web success 2–5% (too low to read) | very high (7 self-hosted sites; browser) | **no** (browser agent, cost) |
| SWE-bench Verified | yes | MIT (repo) / HF card none | P, A | coding tasks | small (+3.4 to +4.6, ReasoningBank) | high (Docker, 120 GB) | **no** (cost per point gained) |

**No verified suite measures R directly.** No suite carries standing rules or triggers from one session to a later one. The τ-bench family is the closest. Its policy is a rule set with a deterministic end-state check. The Compaction Cliff (arXiv 2608.22752, CIKM 2026, code Apache-2.0) measures rule survival under compaction within one run, not across sessions. An enforcement reading on an external suite would therefore need **our own protocol**: the policy, or the lessons from it, arrives in an earlier session and is withheld from the scored session's prompt. That makes the reading an adaptation, not the suite's published measure.

## Per-candidate notes

### STATE-Bench, Agent Learning Track (offered)

- **Sources.** Repo: `github.com/microsoft/STATE-Bench`, HEAD `9f947e10` (2026-12-02), version 0.8.1. Track doc: `docs/AGENT_LEARNING_TRACK.md`. Blog: opensource.microsoft.com, 2026-05-19. Leaderboard: `microsoft.github.io/STATE-Bench/leaderboard/`. No arXiv paper exists.
- **Licence.** LICENSE is "MIT License, Copyright (c) 2026 STATE-Bench contributors". The data ships in the repo with no separate data licence. The README says the data is "synthetically generated … intended for research purposes".
- **Size.** 450 tasks: travel, customer support and shopping, 150 each. The learning track adds 100 train trajectories per domain (300) and 50 held-out test tasks per domain (150). Each task runs 5 times. Tokens per task are not stated.
- **Structure.**
  - One conversation per task, with a sandbox DB, domain tools and a GPT-5.4 user simulator.
  - Learning is offline: an artifact is built from the train trajectories and served at test time only through a read-only `retrieve_learnings(query, top_k=3)` tool.
  - Nothing is written during the test, and the system prompt is locked and hashed.
- **Moves.**
  - P: the core target; the pyproject calls it "evaluating procedural memory".
  - A: offline only. The learnings come from other agents' trajectories, not from our own earlier sessions.
  - R: indirect, because the policy is already in the system prompt.
  - Pr: only through the pull tool.
- **Scoring.** A task completes only if two checks pass:
  - a deterministic state diff against `state_requirements`;
  - a "task requirements" check by an LLM judge.

  The scorer is public (`state_bench/scoring.py`). The simulator and judge are locked to GPT-5.4 with high reasoning, and their prompts are hashed.
- **Cost on our models.**
  - The answer side is cheap on Haiku: by analogy with τ-bench's per-task volume, an estimated $0.01–0.03 per task.
  - **Every run also needs paid GPT-5.4 calls** for the simulator and judge, through Azure or the OpenAI API. That cost is not on our chosen models and is unverified. 150 test tasks × 5 runs × 2 arms = 1,500 conversations.
  - Swapping in our own simulator or judge breaks comparability with the leaderboard.
- **Headroom.** GPT-5.4 scores 51.3 pass@1 with no memory and 54.5 with Foundry Memory; GPT-5.1 goes from 53.3 to 58.3. That is a +3–5 point gain against a run-to-run std of about 1–3. No small models are on the leaderboard.
- **Product fit.** These are agent tasks with state, but not across our own sessions. It is the only verified suite built for procedural memory.
- **Adapter.** A thin Python `BaseAgent.generate_next_turn` that proxies each turn to the Prism agent. The harness executes the tools. A Prism LTM store, filled offline from the 300 train trajectories, would serve `retrieve_learnings`.

### τ²-bench / "τ-bench 2.0" (offered)

- **Sources.**
  - Repo: `github.com/sierra-research/tau2-bench`. The README names "τ-bench 2.0" as current and τ³-bench v1.0 as the previous release. The v1.0.1 changelog is dated 2026-07-15.
  - Papers: arXiv 2506.07982 (τ²) and 2603.04370 (τ-Knowledge).
  - The original `sierra-research/tau-bench` README warns that its tasks are not updated and points to this repo, so **τ²-bench supersedes τ-bench**.
- **Licence.** LICENSE is "MIT License, Copyright (c) 2025 Sierra Research". It covers the Software and documentation. No separate data licence is stated (**unverified** whether MIT covers the task data). Task 11 records this before fetching anything.
- **Size.** `split_tasks.json` gives:

  | Domain | Train | Test |
  | --- | --- | --- |
  | Airline | 30 | 20 |
  | Retail | 74 | 40 |
  | Telecom | 74 | 40 |

  Telecom is dual-control: the user has tools too. Banking (τ-Knowledge) has about 97 public tasks (**unverified**).
- **Structure.**
  - Each task has a domain policy, tools, a DB and an LLM user simulator.
  - Reward is gated by `reward_basis`. In τ-bench the reward was the DB end state equal to the ground truth × required outputs; its carry-over to τ² is **unverified**.
  - Agents plug in in-process through `HalfDuplexAgent` (`generate_next_message`) or through a Gymnasium env (`--extra gym`). Requires Python ≥3.12 with uv.
- **Published experience-reuse protocol.** EDV (arXiv 2606.24428):
  - Protocol: per domain, memory is built on one half of the tasks, frozen, and scored on the other half; the folds are then swapped; 3 repeats.
  - With MiniMax-M2.1: no memory 61.5 / 82.2 / 85.5 against EDV 71.0 / 87.0 / 97.2 (airline / retail / telecom).
  - MemComposer (arXiv 2610.21091) builds memory only from the train split and scores on test, with pass^k.
- **Moves.**
  - A and P: the train→test protocol. Our version: train-split sessions write memory through the real STM → Rehearsal → LTM path; test sessions read it.
  - R: only through our cross-session wrapper. For example, the policy is taught in a session-1 conversation and withheld from the test session's system prompt.
  - Pr: priming delivers learnings before the first turn.
- **Cost on our models.** τ-bench reports about $0.38 of gpt-4o agent cost per retail task, which is roughly 120k input tokens. On Haiku that is an estimated **$0.01–0.02 per task** for the agent, and about the same again if Haiku plays the user simulator. The τ² test split is 100 tasks, so one arm-pass costs about $2–4. On terra it is $0 cash.
- **Headroom.** The public leaderboard shows only the top 3 (85–88% pass^1 on text). Banking peaks at 55%. No Haiku-class rows are visible (**unverified**). Retail and telecom may sit near the ceiling for terra, so the pilot's headroom precheck decides.
- **Product fit.** These are tool-using agent tasks with state and policy. They become "across sessions" only through the train→test protocol.

### SkillsBench (offered)

- **Sources.** arXiv 2602.12670 and `github.com/benchflow-ai/skillsbench`.
- **Licence.** LICENSE reads "Apache License, Version 2.0, January 2004".
- **Size.** 86 tasks in 11 domains (84 used in the paper). Deterministic pytest verifiers.
- **Environment.** Docker on Harbor, through the BenchFlow CLI. The paper ran Claude Code, Codex CLI and Gemini CLI. A custom agent is not documented.
- **Conditions.** No skills / curated skills / self-generated skills.
- **Results.** No skills 24.3% → curated 40.6%; Haiku 4.5 11.0 → 27.7. Self-generated skills come to about −1.3. Software engineering gained only +4.5.
- **Moves.** P and Pr through curated skills. A through our own stream, in which skills are written from earlier tasks; that is the paper's self-generated condition, which found no gain. Graduation (skill proposals) is the closest product match.
- **Cost.** Not stated. A multi-step coding task at an assumed 0.2–1M input tokens comes to an estimated $0.02–0.10 per task on Haiku.
- **Product fit.** Coding and tool work in a sandbox is the closest to Prism's own work. It is cross-session only if we order the tasks as a stream.

### ALFWorld, text, run as a stream (offered)

- **Sources.** `github.com/alfworld/alfworld`. The licence is MIT; TextWorld is MIT; the bundled Fast Downward is GPL-3.0, which is not needed for the text environment (**unverified** that it is never imported).
- **Size.** The README does not state the eval split. The 134 unseen / 140 seen counts are **unverified**.
- **Environment.** pip install, Python ≥3.9. No Docker and no GPU for the text environment.
- **Headroom.**
  - Memp (arXiv 2508.06433): GPT-4o 42.1 → 77.9; Claude-3.5-Sonnet 35.0 → 74.7.
  - Evo-Memory (arXiv 2511.20857): Claude 3.7 Sonnet 0.18 → 0.74 (ExpRAG) / 0.92 (ReMem).
- **Moves.** P, A and Pr, strongly. It is the cleanest published procedural signal.
- **Cost.** Short text episodes, about 25 steps. At an estimated 50–150k input tokens per episode that is about **$0.01 per episode** on Haiku.
- **Product fit.** Agent tasks in a stream, but household text games, not coding.

### TravelPlanner (offered, weak)

The repo is MIT and the dataset is CC-BY-4.0: 1,225 queries (train 5, validation 180, test 1,000). Scoring runs locally with `eval.py`. In Memp, hard-constraint pass rates *fell* with memory (GPT-4o 12.9 → 9.8), so the evidence that it moves P is weak.

### MemoryArena (not offered)

- **Sources.** arXiv 2602.16313 (ICML 2026). Repo `ZexueHe/MemoryArena`: one commit `6cd9de14`, 2026-06-01, a "preview version". The HF data is CC-BY-4.0.
- **Why not offered.**
  - **No code licence**: GitHub reports none.
  - The submodule MemActBench returns 404.
  - Its dependency across sessions is on earlier *facts and outcomes*, not on procedures or rules.
  - All systems sit near the floor (SR 0.09–0.20), and even the oracle adds at most 0.16.
- **Fit elsewhere.** It fits the declarative rows (R5, T7, Z1), not this plan.

### AMA-Bench (not offered for these capabilities)

Read from the pinned copy: 208 episodes and 2,496 questions. By type: A recall 839, B causal inference 596, C state updating 647, D state abstraction 414.

Every question asks about the episode's own trajectory. A keyword scan (lesson, strategy, procedure, rule, policy, avoid, …) hits 120 questions, but they concern game-world "rules" blocks and counterfactual moves inside that trajectory. **0 items ask the agent to reuse a procedure on a new task.** It stays the declarative suite of plans 219, 219.1 and 223.

### Not offered: no licence, no code, or unverified

- **LifelongAgentBench** (arXiv 2505.11942): no licence on the repo. It is the strongest native shell/SQL stream (DB 0.19 → 0.78 with replay), so it is worth asking the authors for a licence.
- **EvoMemBench** (arXiv 2605.18421): no LICENSE file.
- **Evo-Memory**: no code released.
- **EvoLink-Bench** (arXiv 2611.34400): no code, and its scoring is unverified.
- **StreamBench** (arXiv 2406.08747): code licence not checked, so unverified. Its tasks are single-turn.
- **MemoryAgentBench**: QA over injected context only.
- **WebArena / Mind2Web**: browser agents and self-hosted sites. Mind2Web success of 2–5% is too low to read.
- **SWE-bench Verified**: gains of about 4 points do not justify the cost per task.

**Not checked:** ExpeL, Synapse, AgentKB and Dynamic Cheatsheet as separate suites. They run on the benchmarks above, and their numbers appear only inside the AWM and ReasoningBank papers.

## Owner reframing (2026-12-08): general memory suites where prominent systems are scored

The owner's answer to the first pick: the external suites should not target the mechanisms this plan built. They should be **real-world workflow benchmarks on which other prominent memory systems have been tested**. The aim is to show that the system and its method do better as a general memory system, even if some of its functions are never used on the suite.

The second sweep was checked on 2026-12-08, the same way as the first. It covers which benchmarks the prominent systems report on: Mem0/Mem0g, Letta/MemGPT, Zep, Supermemory, Cognee, A-Mem, MemOS, Memobase, LangMem, MIRIX, Hindsight, Honcho, Foundry Memory, ReasoningBank, AWM, and Anthropic's memory tool.

| Suite | Kind | Prominent systems scored (who ran it) | Licence (code / data) | Scoring | Adapter | Offered |
| --- | --- | --- | --- | --- | --- | --- |
| **MemoryArena** (arXiv 2602.16313, ICML 2026) | live agent tasks; each session depends on earlier ones | Letta 0.14, Mem0 0.13, MIRIX 0.13, Mem0g 0.12, ReasoningBank 0.12 avg SR; long context 0.16 (gpt-5.1-mini). Run by third parties (the paper's authors). | **none stated** / CC-BY-4.0 | travel deterministic; shopping exact match plus an optional judge; search and math by LLM judge | retrieve/update memory API over HTTP; preview code, missing submodule | yes, but only as **our own harness re-implemented from the paper on the CC-BY data**, since the code cannot be reused |
| **DolphinBench** (Mem0; arXiv 2609.24971, not read) | 600 tool actions on simulated apps (Notion, Gmail, GitHub…) after ingesting 3 personas × about 500K tokens | Mem0, Honcho, Hindsight, Supermemory, built-in, on Hermes and Claude Code harnesses. Run by the vendor (Mem0). | Apache-2.0 / **data not stated** | pass/fail grading checks | Python `my_harness.py` with 5 methods; apps over local MCP | yes, if Task 11 confirms the data ships under the repo's Apache-2.0 |
| **AMA-Bench** (already pinned) | QA over agent trajectories (6 domains) | MemoRAG 0.46, HippoRAG2 0.45, MemGPT 0.33, A-Mem 0.32, Mem0 0.21 (Qwen3-32B); long context 0.72. Third party. | MIT / MIT | LLM judge | **done** (`scripts/memory-bench/ama-bench/`) | yes |
| **LOCA-Bench** (already adapted) | live tool tasks in long context | Anthropic memory tool (GPT-5.2 38.7 → 44.0), context editing, compaction. Third party. | MIT | deterministic | **done** (`scripts/memory-bench/external/loca-bench/`) | yes |
| **STATE-Bench** | live enterprise tasks; offline learning track | Foundry Memory "about 5%" only, vendor-run; no other system | MIT | deterministic plus a locked GPT-5.4 judge | `retrieve_learnings` hook | yes, but nothing to compare against yet |
| **MemoryAgentBench** (ICLR 2026) | QA over chunked contexts | HippoRAG-v2 41.6, MemGPT 28.3, MIRIX 26.2, Zep 24.0, Mem0 21.1, Cognee 20.6; long context 42.2. Third party. | MIT / CC BY 4.0 (paper) | exact match, plus a GPT-4o judge in parts | per-system folders, no adapter API | yes (QA) |
| LoCoMo / LongMemEval / BEAM | QA over chat | many, self-reported and disputed (the Zep–Mem0 LoCoMo dispute, github.com/getzep/zep-papers/issues/5) | LoCoMo terms not shown / LongMemEval data licence not stated / BEAM CC BY-SA 4.0 | LLM judge | LoCoMo already in use (R6) | LongMemEval and BEAM were dropped by the owner on 2026-11-12; LoCoMo is already read |

### Coding suites (owner, 2026-12-08: coding must be one of the domains covered, beside others)

MemoryArena has no coding domain. A third sweep, checked on 2026-12-08, looked for coding suites on which prominent memory systems are scored.

| Suite | Kind | Systems scored (who ran it) | Licence (code / data) | Scoring | Adapter | Offered |
| --- | --- | --- | --- | --- | --- | --- |
| **VibeMemBench** (arXiv 2609.23570, Alibaba Tongyi; `AlibabaResearch/DAMO-ConvAI/VibeMemBench`; HF `Tongyi-ConvAI/VibeMemBench`) | live repo coding in per-target Docker; 111 SWE-bench-format targets from 90 repos; 3,634 earlier trajectories from the same repo (causal filter) | memory off vs Mem0, SimpleMem, MemoryOS, A-MEM on 3 solvers. 11 of 12 pairings are at or below memory off (deepseek-v4-pro 67.1 vs Mem0 62.8). Third party. | Apache-2.0 / apache-2.0 card, plus a per-row upstream repo `license` column | FAIL_TO_PASS / PASS_TO_PASS tests (deterministic) | one file implementing the `MemorySystem` ABC (`add`, `search`); mini-swe-agent pinned at `bc85a456`. The history is pre-made and retrieval is top-1 before the run, so there is no recall during the run. | **yes** |
| **FrontierMemory** (Letta; `letta-ai/frontiermemory`, frontiermemory.com) | 15 coding and analytics tasks; a memory agent learns from about 700–800 PASS/FAIL trajectories, then a fresh agent solves | harness leaderboard: Letta Dream 71.1, Hermes 71.1, Claude Managed Agents 64.4, OpenAI Agents SDK 17.8. Vendor-run. No no-memory number; Mem0 and Zep absent. | Apache-2.0 / per-task upstream licences | verifiers; 3 use a gpt-5.6-sol judge | a Harbor agent (`module:Class`); Docker or Modal | yes (small: one error ≈ 6.7 points) |
| SWE-Bench-CL (`thomasjoshi/agents-never-forget`) | 273 chronological SWE-bench Verified tasks over 8 repos | no memory system scored | MIT | tests | SWE-bench Docker | yes (no published comparison) |
| MemDev-Bench (arXiv 2610.27524) | sequential self-built history, then frozen-memory base tasks; harm set | NoMem 35.3 vs Claude-Mem 41.6, Supermemory 40.6, A-Mem 40.4, Mem0 40.1, MemOS 36.8; plus 29 more systems (Hindsight, Cognee…). Third party. | **no release found** | tests | Claude Code hooks plus MCP | **no** (unreleased); its protocol is the best design |
| SWE-ContextBench (arXiv 2602.08316) | base pool, then related tasks | Supermemory 30.3, Mem0 24.2 (Lite) | **no release found** | tests | n/a | **no** |
| AMA-Bench SWE / Text2SQL domains | QA over 36 SWE and 51 Spider 2.0 trajectories | only cross-domain averages published | MIT / MIT | LLM judge | **done** | yes (QA, not live coding) |

Published coding results put memory systems at about −5 to +7 points against no memory. A coding suite therefore tests the "no harm, some gain" bar as much as a gain.

**A note for the comparison.** The published numbers use other answer models, judges and harnesses, so they cannot be set beside ours as they stand. The bench already runs **Mem0 as an arm** (`work-outcome/baseline-arms.mjs`, Session-Bench). A fair reading therefore runs Prism and Mem0 (and long context, the strongest control in MemoryArena, AMA-Bench and MemoryAgentBench) **on the same models in our harness**, and cites the published table only as context.

## Owner decision (2026-12-08)

The decision is recorded as criteria amendment 29, `ownerDecisions.m41ExternalSuites`, which moves the criteria hash from `f0d586b0…` to `a430a798…`. It is also in the gate record `gates/owner-gate-m41.json`, under `2026-12-08-external-suites`.

**Suites.** These are general memory suites, chosen so Prism can be compared with prominent memory systems. They are not aimed at the plan 220 mechanisms.

| Suite | Domains | Why |
| --- | --- | --- |
| **AMA-Bench** | 6 agent domains, including software and Text2SQL; QA over trajectories | Already pinned. Published third-party scores exist for MemGPT, A-Mem and Mem0. |
| **FrontierMemory** | coding and analytics | Learn-from-past-sessions coding. Apache-2.0. Letta's leaderboard. |

**MemoryArena was dropped.** Its math and physics domains were chosen first. The owner then dropped the suite as too much hassle:

- the code states no licence;
- the repo is a one-commit preview with a missing submodule (MemActBench returns 404);
- math and physics are scored by an LLM judge.

**What dropping it costs.**

- It was the only verified suite in which a third party scored prominent systems (Letta, Mem0, MIRIX, ReasoningBank) on **live multi-session agent tasks**.
- What remains is FrontierMemory, which has live tasks but a vendor leaderboard with no Mem0 or memory-off row, and AMA-Bench, which is QA over trajectories.
- Non-coding domains are now covered only by AMA-Bench's QA.
- Our own Mem0 and memory-off arms still give a third-party-style comparison on both suites.
- DolphinBench is the nearest replacement: live tool actions on mock apps, with Mem0, Honcho, Hindsight and Supermemory scored, though run by the vendor. It was offered and not chosen.

**The other suites not chosen:** STATE-Bench, τ²-bench, SkillsBench, ALFWorld, VibeMemBench, DolphinBench and MemoryAgentBench.

**Arms.** Memory off and Mem0 run beside RT and `+all-41`, all on the gate's own answer models.

**Sample.** Task 12 runs a small paid pilot per suite first. Only then does the gate record fix n.

**Row L4 is kept missing, explicitly.** Its `awaitingSuite` now says that no suite is adopted, and names `m41ExternalSuites`. R5, T7 and Z1 are untouched.

**For Task 11.** Each of the following must be confirmed before anything is fetched:

- **FrontierMemory**
  - every task's upstream licence (`THIRD_PARTY_NOTICES.md`: HarborIndex, DeepSWE, SkillsBench);
  - how to run it on Harbor/Docker locally, without Modal;
  - the gpt-5.6-sol judge on 3 APEX verifiers, which is a cost and comparability question.
- **AMA-Bench**
  - the existing adapter gains the memory-off and Mem0 arms.

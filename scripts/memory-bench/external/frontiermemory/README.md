# FrontierMemory adapter (plan 220.1 Task 11)

[FrontierMemory](https://github.com/letta-ai/frontiermemory) (Letta, v1.2) measures whether memory learned from past
agent trajectories helps a fresh agent on 15 coding and knowledge-work tasks. A memory agent reads 800 trajectories, each
ending with the requester's verdict; a task agent then attempts each task with that memory; the task's own verifier
grades it (strict pass: reward 1). Gate M-4.1 runs it as a general-memory reading (owner decision `m41ExternalSuites`,
criteria amendment 29) with the arms `RT`, `+all-41`, `memory-off` and `mem0`.

Upstream is untrusted code and data. Everything lives in `~/.cache/prism/frontiermemory/` (`$PRISM_CACHE_DIR`), nothing
upstream is vendored here, and reports hold ids, counts, rewards and hashes only.

## Licences

| What | Licence | Checked |
|---|---|---|
| The code (`letta-ai/frontiermemory` at `e3fb91b7…`) | Apache-2.0 | `LICENSE` sha256 `c71d239d…` |
| The 15 tasks (Harbor Hub `letta-ai/frontier-memory@v1.2`) | each task its source's: APEX-Agents v1.1 (CC BY 4.0), AutomationBench (MIT), EnterpriseOps-Gym (Apache-2.0), deep-swe (Apache-2.0) with awilix and cattrs (MIT) and httpx (BSD-3-Clause), Harbor Index / BigCodeBench (Apache-2.0; Harbor Index has no licence file), SkillsBench (Apache-2.0) | `THIRD_PARTY_NOTICES.md` sha256 `4c7a6546…` |
| The corpus (Hugging Face `letta-ai/frontier-memory-corpus`, tag `v1.2`) | CC BY 4.0, gated: evaluation only, never trained on, never republished outside a gated repository | digest `5ae336b7…` (800 files) |

## Files

| File | Role |
|---|---|
| `fetch.mjs` | Clones the code at the pinned commit and checks `LICENSE`, `THIRD_PARTY_NOTICES.md` and `tasks.json` by hash (another tree, local changes or a `.env` are refused). Builds a Python 3.12 venv from `lock/requirements.lock` (`--require-hashes`, resolved as of the commit date): Harbor 0.24.0 as upstream pins it, `huggingface_hub`, `podman-compose`; a `.pth` puts the checkout's `src` on the venv's path. Downloads the tasks and checks every folder against the pinned Harbor task checksum (dirhash sha256; upstream's `tasks.json` `release` map), none missing or extra. `--corpus` fetches the gated corpus with upstream's `fetch_corpus` (needs `HF_TOKEN` from an account that accepted the terms) and re-checks every file against `SHA256SUMS` and the pinned digest. A re-fetch re-verifies and refuses a changed file. |
| `adapter.mjs` | Prism as memory system and task agent. **Learn:** one session per trajectory on one shared store; the trajectory rendered to role-tagged lines (bookkeeping fields dropped, a string over 8,000 characters keeps its head and tail) and replayed as user messages of at most ~3,000 tokens, acknowledged by the agent (AMA-Bench's ingest protocol); Rehearsal ends each episode; Mem0 adds each exchange; memory off learns nothing. **Tasks:** a fresh agent on a copy of the post-learn store (Rehearsal off: memory is fixed), a `bash` tool run in the task container and the task's MCP tools proxied into it, one run of the instruction; it returns an ATIF trajectory (the APEX graders read `/logs/agent/trajectory.json`), its usage and the mechanism counters. **Score:** upstream's `score.py`, ported (`scoreFrontierMemoryJobs`): a trial with no reward is an infrastructure failure, kept apart. |
| `prism_harbor_agent.py` | The Harbor agent (`prism_harbor_agent:PrismTaskAgent`, `--ak socket=…`): sends the trial's instruction and MCP servers to the adapter's Unix socket and serves its `exec`, `mcp` and `upload` requests until `done`. Every `exec` and `mcp` call runs non-interactive (`PAGER=cat`, `GIT_PAGER=cat`, `MANPAGER=cat`, `GIT_TERMINAL_PROMPT=0`) and is answered within its `timeoutSec` plus 30 s even when the environment never returns (exit 124): gate M-4.1 run 1 had a `git log` pager hang 1h42m in a podman exec that Harbor's own timeout did not end. `python3 -I prism_harbor_agent.py self-check` asserts the Harbor API it relies on (including `exec`'s `env`). |
| `prism_mcp_client.py` | Copied into the agent container: one streamable-HTTP MCP request per run (standard library only). |
| `podman_compose_shim.py`, `shim/podman-compose` | Harbor's compose frontend, first on its `PATH`. Harbor 0.24.0 hands podman-compose a task's `docker-compose.yaml` twice, to anchor build contexts, and podman-compose extends lists on merge. A sidecar's `healthcheck.test` would then double, the check would never pass, and the trial would hang at `podman wait --condition=healthy`. The shim makes merging a list into an equal list a no-op. |
| `run.mjs` | One job: per arm, learn, then `harbor run -e podman` on the tasks with the Prism agent, then score. Harbor runs with a scrubbed environment (no provider key: several task compose files forward keys into the containers). `--offline` only; the live run waits for gate M-4.1's record (Task 12). |
| `lock/` | The environment lock. A new lock is a new environment directory; the pins change only by a criteria amendment. |

## Offline validation

```sh
timeout 3600 bun scripts/memory-bench/external/frontiermemory/fetch.mjs     # code, env, tasks (no corpus)
timeout 1800 bun scripts/memory-bench/external/frontiermemory/run.mjs --offline --arms RT,+all-41,memory-off,mem0
timeout 1800 bun scripts/memory-bench/external/frontiermemory/run.mjs --offline --arms RT --mode nothing
env -u CLAUDECODE bun test --timeout=0 scripts/memory-bench/external/frontiermemory
```

The offline run learns from the checkout's one-trajectory smoke corpus (`smoke/corpus`, pinned digest `8af6564e…`) with
scripted models, then plays each sample task's reference steps through the Prism agent: the MCP task replays upstream's
recorded tool calls (`solution/calls.jsonl`) as Prism tool calls through the proxy
(`automationbench-marketing-content-gap-analysis`); the shell task stages `solution/` and runs `solve.sh` with the `bash`
tool (`dapt-intrusion-detection-workflow-learning`: pinned image and packages, a pytest verifier). The task's own verifier must give reward 1 (`--mode oracle`) or 0
(`--mode nothing`, the agent finishes at once). The three APEX tasks grade with an LLM judge and never run offline.

Needs rootless Podman with its socket (`systemctl --user enable --now podman.socket`). The first build of a task's images
is slow; later runs reuse the layer cache. `build-word2vec-pipeline` installs r-base, every NLTK corpus and an unpinned
requirements file from bigcodebench `main`. Its build did not finish in 50 minutes, so it is no offline sample, and a
live run should build its image once before the job starts.

Usage and validation results: `scripts/memory-bench/README.md`, section "External suites for gate M-4.1".

# Amendment 1 to gate A-dev: another model, and what the cash may leave unread

**Status: proposed, 2026-12-26. The gate phase does not start before the owner approves this text** (`owner-gate.json`, `amendment`). Written before any call of the new models. The smokes run on the owner's choice of models alone.

`design.md` stays as registered: same arms, same development items, same pairs, same margin, same verdict rule, same $45 cap. This changes four things.

## 1. The model

The gate ran on Claude Haiku 5.5 until the Anthropic credit ran out, at $7.31 of $45. Amazon Bedrock refuses Claude and GPT-6 Luna for this account. The owner, 2026-12-26:

> "Use nemotron 3 super and gpt-oss-120b whichever works"
>
> "glm 4.7 flash if it is cheaper that the ones mentioned"

GLM 4.7 Flash is cheaper, so it goes first. One model answers, works for the memory and plays the user in every arm of a leg. The judges stay GPT-6.1 Terra and Ergo 1.0.

| Leg, in order | Model | Input / output, USD per 1M | Context / output limit |
|---|---|---|---|
| `glm-flash` | `zai.glm-4.7-flash` | 0.07 / 0.40 | 203K / 128K |
| `nemotron` | `nvidia.nemotron-super-3-120b` | 0.15 / 0.65 | 256K / 32K |
| `gpt-oss` | `openai.gpt-oss-120b-1:0` | 0.15 / 0.60 | 128K / 16K |

- **Prices:** the AWS price list for us-west-2, on demand, Standard tier, published 2026-12-23. It shows no cache price for these models and the routes report no cached tokens, so every input token is paid in full.
- **Flex tier:** half the price, for work that can wait longer. It is not used: AWS promises no speed, and a slow or refused call costs a retry. Switching it on is the owner's choice.
- **GLM is a Legacy model on Bedrock** since 2026-09-30, and it ends on 2027-03-30. This check can use it. A later repeat may not.
- **Legs never mix.** Each has its own job ids, stores, answers, checkpoints, wire logs, journals and manifests. A report compares arms inside one leg. Haiku's finished jobs are kept as records and are in no new report.

## 2. Which leg runs the gate

Fixed here, before any call. It reads mechanical health and the baseline `P`, never a gain of a memory arm.

GLM runs its smoke first. If it passes every line, it runs the gate and no other leg is tried. If it fails one, Nemotron runs its smoke, then gpt-oss. There is no other tie-break. If none passes, the question goes back to the owner.

| Line, over the leg's smoke | Passes when |
|---|---|
| Smoke jobs | all complete, inside $2.50 for the leg |
| Tool calls that parse, name an offered tool and carry its required fields | at least 95%, of at least 50 |
| Empty or cut replies; one with only reasoning counts as empty | at most 5% |
| Reasoning or tool markup left in the text | at most 2% |
| Provider errors other than 429 | at most 5% |
| 429 replies (retried patiently) | at most 50% |
| Sessions and questions stopped by a run limit | at most 10% |
| STM, Rehearsal, Sleep | each has at least one accepted write (Rehearsal: beside its session episodes); at most half of Sleep's calls fail |
| Prompts | the largest fits the window beside the output limit; none is refused as too long |
| `P`'s conventions kept (W2) and success (W6) | 10% to 95% |
| `P`'s repeated errors (W1) and re-asked facts (W3) | at most 90% |
| Projected price of the decision jobs, times 1.2 | fits what the $42 ceiling leaves |

**W1 and W3 fail only at the bad end.** They are error shares over about 8 and 14 items in a smoke. A healthy small baseline often makes no error there: Haiku's `P` repeated 2% over 41 personas. A zero is printed as a note.

**One smoke per leg:** two personas of each family for the three work-outcome arms, one LoCoMo conversation (two questions), one AMA-Bench episode whose prompts reached 136K tokens on Haiku, one lifecycle seed, and the first five tasks of one long session. Two things are left out: the claim audit (LoCoMo and AMA-Bench call both judges, for less), and the BEAM-100K and MemoryAgentBench-CR probes (they already ran on this product, and they decide nothing).

## 3. What the cash may leave unread

Everything fits on GLM at the expected price. On the two others it does not.

| Expected USD | GLM | Nemotron | gpt-oss |
|---|---|---|---|
| Smoke | 1.2 | 2.4 | 2.3 |
| **Decision jobs:** `P` and `agent-sleep` on 70 personas, LoCoMo, AMA-Bench | **11.7** | **20.1** | **19.8** |
| `agent` on 70 personas | 3.9 | 7.5 | 7.3 |
| Lifecycle, 7 seeds | 1.3 | 2.5 | 2.4 |
| session-bench-long, 3 sessions | 10.4 | 21.6 | 21.4 |
| Whole gate | 27.3 | 51.7 | 51.0 |

Available: $45, less $7.31 spent, less $3 kept for a bisection, is **$34.69**. After GLM's smoke about $33.5 is left, and after a second leg's smoke about $31. The volumes were measured on Haiku and may be off: Task 0.5's gate ran 1.4 times over its estimate.

**Proposed rule, the same for every leg.** The decision jobs run first, at full size. The others follow in the order of the table. The gate stops at $42 spent in all. **A job outside the decision that the ceiling cuts is reported "not read" and does not make the verdict `incomplete`.** Any other gap still does, and a missing decision job always does.

Reductions, by the decision power each one costs, least first:

| Reduction | What the owner gives up |
|---|---|
| 1. session-bench-long | A second look at a direction already shown on held-out sessions (`1651acc7`). No verdict reads it |
| 2. Lifecycle | R1 beside Task 0.5's value. No verdict reads it |
| 3. `agent` on work-outcome | Whether Sleep alone changes anything, and the first step of a bisection |
| 4. The claim audit | W5, about $2. Published, not decided on. **Not proposed** |
| 5. Personas, 70 to 50 | A true gain of 4 points passes 72% of the time, not 84%. **Not proposed** |
| 6. LoCoMo or AMA-Bench questions | The guard rows, already the weakest. **Not proposed** |

- **On GLM:** nothing is expected to be cut. If prices run 1.2 times over, part of the long sessions goes.
- **On Nemotron or gpt-oss:** the decision jobs fit even at 1.4 times. `agent` fits at the expected price. The long sessions do not.

## 4. Settings of the routes

The same for every arm of a leg, and set in one place (`dev-check-legs.mjs`).

| | GLM | Nemotron | gpt-oss |
|---|---|---|---|
| Temperature | 0 | 0 | 0 |
| Reasoning | no field sent; the model card names none | as the caller asks; high for the simulated user | low unless the caller asks for more |
| Output limit of a job's calls | 16,384 | 4,096 (lifecycle 16,384) | 16,000 |
| Compaction starts from | 203K less 32K | 256K less 32K | 128K less 16K |

gpt-oss has the smallest window. An AMA-Bench episode that reached 136K tokens on Haiku may be compacted there, or refused; the "Prompts" line decides that.

Parallel tool calls stay the model's own choice, except in the long sessions, where the runner allows one per turn. 429 and 5xx replies are retried for up to four minutes.

## What this check then says

It says whether the full product is as good as `P` on **one cheap model**, not on Haiku. The product was tuned on other models. A weaker model may use the memory less, so `not-decided` is more likely than it was. The nine conversations and the 2-point margin stay as weak as `design.md` says.

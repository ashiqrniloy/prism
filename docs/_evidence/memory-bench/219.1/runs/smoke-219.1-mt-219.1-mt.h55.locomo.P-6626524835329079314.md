# Memory benchmark: locomo / fabric-x-tools

Status: running. Input: 11001; cache read: 0; ratio: 0.0000.
Attempt: 219.1-mt.h55.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 0 (0.00/q); recall calls: 1; snippet tokens: 1132; recall@k: 0.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: not recorded.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation 0.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| temporal | 1 | n/a | n/a | 0.0000 | 0 | 0 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

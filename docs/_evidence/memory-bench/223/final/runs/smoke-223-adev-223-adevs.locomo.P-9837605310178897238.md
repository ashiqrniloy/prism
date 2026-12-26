# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 21552; cache read: 5892; ratio: 0.2734.
Attempt: 223-adevs.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 1 (0.50/q); recall calls: 3; snippet tokens: 3429; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 29192 ms at concurrency 4 (initial 4); end-to-end questions p50 18204.7 ms / p95 24398.3 ms; ingestion n=2 p50/p95/mean 8098.7/8131.5/8115.1 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 2788.3/4619.4/3703.9 ms; evaluation n=2 p50/p95/mean 6835.4/9816.7/8326.1 ms; judge 4x p50 2450ms, solver 3x p50 1839.8ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.0625 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 1.0000 | 0.3333333333333333 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

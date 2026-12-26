# Memory benchmark: locomo / full-r

Status: completed. Input: 967275; cache read: 700233; ratio: 0.7239.
Attempt: 223-adevs.locomo.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 1 (0.50/q); recall calls: 3; snippet tokens: 3694; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 678061.5 ms at concurrency 4 (initial 4); end-to-end questions p50 666752.5 ms / p95 673165.8 ms; ingestion n=2 p50/p95/mean 642113.9/647719.1/644916.5 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 3478.6/6979.2/5228.9 ms; evaluation n=2 p50/p95/mean 5947.5/6930.7/6439.1 ms; judge 4x p50 1628.2ms, rehearsal 87x p50 2938.8ms, solver 3x p50 2025.5ms, stm 73x p50 5143.2ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.0625 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 1.0000 | 0.046511627906976744 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

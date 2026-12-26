# Memory benchmark: memoryagentbench-cr / full-r

Status: completed. Input: 179950; cache read: 119000; ratio: 0.6613.
Attempt: 223-adevs.probe-memoryagentbench-cr.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 6 (1.50/q); recall calls: 10; snippet tokens: 8813; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 79305.7 ms at concurrency 4 (initial 4); end-to-end questions p50 76001.1 ms / p95 77867 ms; ingestion n=4 p50/p95/mean 45342.8/47244/40094.9 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 5983.1/6866.4/6256.4 ms; evaluation n=4 p50/p95/mean 0/1.7/0.5 ms; rehearsal 10x p50 2580.5ms, solver 9x p50 1488.4ms, stm 6x p50 4622.4ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation 0.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 4 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

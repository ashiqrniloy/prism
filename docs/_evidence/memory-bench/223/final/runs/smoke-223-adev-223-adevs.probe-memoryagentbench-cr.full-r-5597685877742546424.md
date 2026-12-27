# Memory benchmark: memoryagentbench-cr / full-r

Status: completed. Input: 179149; cache read: 116706; ratio: 0.6514.
Attempt: 223-adevs.probe-memoryagentbench-cr.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 8 (2.00/q); recall calls: 12; snippet tokens: 7446; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 78080.5 ms at concurrency 4 (initial 4); end-to-end questions p50 74867.1 ms / p95 76018.5 ms; ingestion n=4 p50/p95/mean 27311.2/28140.4/27523.5 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 8695.8/10558.4/9132.4 ms; evaluation n=4 p50/p95/mean 0.1/1.4/0.4 ms; rehearsal 9x p50 2356.8ms, solver 12x p50 1484.3ms, stm 4x p50 7714.2ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation 0.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 4 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

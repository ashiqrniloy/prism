# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 586525; cache read: 342656; ratio: 0.5842.
Attempt: 222-screen.ltm.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 86 (4.30/q); recall calls: 105; snippet tokens: 80522; recall@k: 0.8000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 249562.3 ms at concurrency 4 (initial 4); end-to-end questions p50 38581.8 ms / p95 72255.2 ms; ingestion n=20 p50/p95/mean 10329.4/45762.4/17986.6 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=20 p50/p95/mean 16971.7/35109.1/18629.8 ms; evaluation n=20 p50/p95/mean 0.1/0.3/0.1 ms; solver 70x p50 2980.1ms.
USD: campaign 0.03984; product measured/cold/warm 0.03984/0.086847/0.03984; evaluation 0.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 1.0000 | n/a | 0.6000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

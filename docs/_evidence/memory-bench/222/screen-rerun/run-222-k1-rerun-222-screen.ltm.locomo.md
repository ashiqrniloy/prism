# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 1748112; cache read: 904448; ratio: 0.5174.
Attempt: 222-screen.ltm.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 187 (3.12/q); recall calls: 202; snippet tokens: 295546; recall@k: 0.8500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 503578.1 ms at concurrency 4 (initial 4); end-to-end questions p50 31981.7 ms / p95 50062.3 ms; ingestion n=60 p50/p95/mean 1383.1/2910.2/1592.6 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=60 p50/p95/mean 8623.2/31611.7/12389.4 ms; evaluation n=60 p50/p95/mean 17629/28204.3/17753.5 ms; judge 120x p50 1205.3ms, solver 179x p50 3287.1ms.
USD: campaign unknown; product measured/cold/warm 0.127267/0.251356/0.127267; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 12 | 0.6667 | 0.21663452180630272 | 1.0000 | 0.7787698412698414 | 0.5833333333333334 | 0.0000 |
| temporal | 12 | 0.8333 | 0.09875205443104114 | 0.9167 | 0.8888888888888888 | 0.8333333333333334 | 0.0000 |
| open-domain | 12 | 0.5833 | 0.04381360995608793 | 0.5000 | 0.3125 | 0.16666666666666666 | 0.0000 |
| single-hop | 12 | 1.0000 | 0.1845662526810962 | 1.0000 | 1 | 1 | 0.0000 |
| adversarial | 12 | 0.8333 | 0.5 | 0.8333 | 0.8333333333333334 | 0.8333333333333334 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

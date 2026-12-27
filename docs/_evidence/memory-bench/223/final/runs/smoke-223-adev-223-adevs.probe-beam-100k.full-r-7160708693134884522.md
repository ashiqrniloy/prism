# Memory benchmark: beam-100k / full-r

Status: completed. Input: 969426; cache read: 534428; ratio: 0.5513.
Attempt: 223-adevs.probe-beam-100k.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 3 (0.60/q); recall calls: 7; snippet tokens: 25978; recall@k: 0.7500.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 468019 ms at concurrency 4 (initial 4); end-to-end questions p50 444437.7 ms / p95 457645.9 ms; ingestion n=5 p50/p95/mean 392087.6/392161/311218.1 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=5 p50/p95/mean 4998.9/12490.3/6736.7 ms; evaluation n=5 p50/p95/mean 15783/22494.9/16179.9 ms; judge 10x p50 2413.2ms, rehearsal 33x p50 4672.4ms, solver 8x p50 2874.5ms, stm 26x p50 11106.6ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| abstention | 1 | 1.0000 | n/a | n/a | n/a | n/a | 0.0000 |
| instruction_following | 1 | 1.0000 | n/a | 0.0000 | 0 | 0 | 0.0000 |
| information_extraction | 1 | 0.0000 | n/a | 1.0000 | 1 | 1 | 0.0000 |
| multi_session_reasoning | 1 | 0.0000 | n/a | 1.0000 | 1 | 1 | 0.0000 |
| contradiction_resolution | 1 | 0.0000 | n/a | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

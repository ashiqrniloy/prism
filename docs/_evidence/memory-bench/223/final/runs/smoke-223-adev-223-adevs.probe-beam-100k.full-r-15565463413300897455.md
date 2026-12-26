# Memory benchmark: beam-100k / full-r

Status: completed. Input: 216681; cache read: 112369; ratio: 0.5186.
Attempt: 223-adevs.probe-beam-100k.full-r@1; usage complete: true; resumed results: 0.
Tool calls: 4 (0.80/q); recall calls: 8; snippet tokens: 24456; recall@k: 0.7500.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 65655.9 ms at concurrency 4 (initial 4); end-to-end questions p50 40369.1 ms / p95 56392.9 ms; ingestion n=5 p50/p95/mean 7008.4/7063.6/6309.2 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=5 p50/p95/mean 6274.6/13747.8/6495.7 ms; evaluation n=5 p50/p95/mean 8009.3/18940.2/10953.6 ms; judge 10x p50 2079.7ms, rehearsal 10x p50 2232.9ms, solver 9x p50 2466.4ms, stm 7x p50 3847.2ms.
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

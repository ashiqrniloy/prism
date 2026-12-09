# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 25408; cache read: 10773; ratio: 0.4240.
Attempt: 219.1-mt.h55.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 2 (1.00/q); recall calls: 3; snippet tokens: 2814; recall@k: 0.5000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 28047 ms at concurrency 2 (initial 2); end-to-end questions p50 16320.3 ms / p95 24663.3 ms; ingestion n=2 p50/p95/mean 4322.2/4529.8/4426 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 7139.1/7298.7/7218.9 ms; evaluation n=2 p50/p95/mean 4515/12815.3/8665.2 ms; judge 4x p50 1695.5ms, solver 4x p50 2704.8ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.09090909090909091 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 0.0000 | 0 | 0.0000 | 0 | 0 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

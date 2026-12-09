# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 31708; cache read: 19968; ratio: 0.6297.
Attempt: 219.1-mt.g6l.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 7 (3.50/q); recall calls: 9; snippet tokens: 2210; recall@k: 0.5000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 38518 ms at concurrency 2 (initial 2); end-to-end questions p50 12666.2 ms / p95 35681.4 ms; ingestion n=2 p50/p95/mean 1813.6/1864.7/1839.2 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 3826.7/29748.8/16787.8 ms; evaluation n=2 p50/p95/mean 4069/4430.6/4249.8 ms; judge 4x p50 1552.4ms, solver 9x p50 3577.5ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.125 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 0.0000 | 0.07692307692307693 | 0.0000 | 0 | 0 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

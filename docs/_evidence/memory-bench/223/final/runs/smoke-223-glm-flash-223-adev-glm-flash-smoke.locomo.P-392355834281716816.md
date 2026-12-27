# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 20284; cache read: 2784; ratio: 0.1373.
Attempt: 223-adev-glm-flash-smoke.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 2 (1.00/q); recall calls: 3; snippet tokens: 3323; recall@k: 1.0000.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 34588.4 ms at concurrency 1 (initial 4); end-to-end questions p50 22517.7 ms / p95 30547.9 ms; ingestion n=2 p50/p95/mean 12915.2/12950.2/12932.7 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=2 p50/p95/mean 4737.5/11568/8152.8 ms; evaluation n=2 p50/p95/mean 4765.5/5853.5/5309.5 ms; judge 4x p50 1324.3ms, solver 4x p50 2393.4ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 0.0000 | 0.13333333333333333 | 1.0000 | 0.5 | 0 | 0.0000 |
| temporal | 1 | 0.0000 | 0.05 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

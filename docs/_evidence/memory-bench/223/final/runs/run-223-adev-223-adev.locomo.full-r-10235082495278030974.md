# Memory benchmark: locomo / full-r

Status: failed. Input: 5773926; cache read: 4198964; ratio: 0.7272.
Attempt: 223-adev.locomo.full-r@1; usage complete: false; resumed results: 0.
Tool calls: 7 (0.32/q); recall calls: 29; snippet tokens: 31139; recall@k: 0.6364.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 2109945.8 ms at concurrency 4 (initial 4); end-to-end questions p50 60979 ms / p95 951736.6 ms; ingestion n=22 p50/p95/mean 7018.8/900254.5/323046.2 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=22 p50/p95/mean 7955.4/12329.4/8282.8 ms; evaluation n=20 p50/p95/mean 13995.3/26385.3/14160.4 ms; judge 44x p50 1778.3ms, rehearsal 571x p50 2739.7ms, solver 31x p50 2389.2ms, stm 446x p50 4806.7ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 5 | 0.2000 | 0.23707939119703828 | 0.8000 | 0.5166666666666666 | 0.2 | 0.0000 |
| temporal | 4 | 0.3333 | 0.09650909028422175 | 0.5000 | 0.375 | 0.25 | 0.0000 |
| open-domain | 5 | 0.2500 | 0.020334620334620336 | 0.2000 | 0.2 | 0.2 | 0.0000 |
| single-hop | 4 | 1.0000 | 0.13515853515853515 | 1.0000 | 1 | 1 | 0.0000 |
| adversarial | 4 | 1.0000 | 0.25 | 0.7500 | 0.75 | 0.75 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

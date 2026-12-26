# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 617092; cache read: 391374; ratio: 0.6342.
Attempt: 223-adev.locomo.P@1; usage complete: true; resumed results: 0.
Tool calls: 24 (0.40/q); recall calls: 82; snippet tokens: 94313; recall@k: 0.7333.
Judge: openai-codex/gpt-6.1-terra. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 615598.8 ms at concurrency 4 (initial 4); end-to-end questions p50 36984.3 ms / p95 63924.7 ms; ingestion n=60 p50/p95/mean 15349.4/44091.1/17189.3 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=60 p50/p95/mean 4769.9/11692.6/6057.2 ms; evaluation n=60 p50/p95/mean 14504.8/25884/14656.3 ms; judge 120x p50 1960ms, solver 84x p50 2553.5ms.
USD: campaign unknown; product measured/cold/warm unknown/unknown/unknown; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 12 | 0.1667 | 0.1850135112185606 | 0.7500 | 0.5029761904761904 | 0.25 | 0.0000 |
| temporal | 12 | 0.5833 | 0.10724755027173712 | 0.7500 | 0.6944444444444445 | 0.6666666666666666 | 0.0000 |
| open-domain | 12 | 0.2500 | 0.04671888384868553 | 0.5000 | 0.3125 | 0.16666666666666666 | 0.0000 |
| single-hop | 12 | 0.7500 | 0.1613032877536593 | 0.9167 | 0.9166666666666666 | 0.9166666666666666 | 0.0000 |
| adversarial | 12 | 0.9167 | 0.5 | 0.7500 | 0.75 | 0.75 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

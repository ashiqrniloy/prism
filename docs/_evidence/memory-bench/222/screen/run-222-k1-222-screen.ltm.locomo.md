# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 94977; cache read: 49792; ratio: 0.5243.
Attempt: 222-screen.ltm.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 11 (2.75/q); recall calls: 12; snippet tokens: 19421; recall@k: 0.7500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 33597.5 ms at concurrency 4 (initial 4); end-to-end questions p50 16556.9 ms / p95 32452.4 ms; ingestion n=4 p50/p95/mean 2351.9/2403.8/2182.3 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 7614.7/10937.7/7255.4 ms; evaluation n=4 p50/p95/mean 6443.6/19110.2/10716.6 ms; judge 8x p50 1305.6ms, solver 11x p50 1970.4ms.
USD: campaign unknown; product measured/cold/warm 0.006725/0.013554/0.006725; evaluation unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 1.0000 | 0.29166666666666663 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 0.0000 | 0.06666666666666667 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 1 | 0.0000 | 0.047619047619047616 | 0.0000 | 0 | 0 | 0.0000 |
| single-hop | 1 | 1.0000 | 0.4 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

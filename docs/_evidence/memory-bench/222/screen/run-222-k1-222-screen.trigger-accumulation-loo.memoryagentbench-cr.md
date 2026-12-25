# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 727886; cache read: 463636; ratio: 0.6370.
Attempt: 222-screen.trigger-accumulation-loo.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 107 (5.35/q); recall calls: 124; snippet tokens: 99504; recall@k: 0.9000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 2301833.7 ms at concurrency 4 (initial 4); end-to-end questions p50 40197.4 ms / p95 2061984.9 ms; ingestion n=20 p50/p95/mean 20517.5/1952247.9/238712.1 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=3 p50/p95/mean 348.2/353.5/342.2 ms; answer n=20 p50/p95/mean 12728.8/109128.3/27668.9 ms; evaluation n=20 p50/p95/mean 0.1/0.2/0.1 ms; solver 72x p50 2531ms.
USD: campaign 0.043375; product measured/cold/warm 0.043375/0.106985/0.043375; evaluation 0.
Ontology (trigger-accumulation-loo): 20 histories; 0 concepts, 0 claims (n/a per concept); bound-note share 0.000; 0 passes, 0 model calls, 0 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 283/395/395 ms (not in answer latency), 0 timeouts; concept stage {"concept":0,"note":18,"none":2}.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 1.0000 | n/a | 0.8000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

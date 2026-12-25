# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 628061; cache read: 391032; ratio: 0.6226.
Attempt: 222-screen.trigger-accumulation-loo.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 42 (6.00/q); recall calls: 35; snippet tokens: 34810; recall@k: 1.0000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 170387.2 ms at concurrency 4 (initial 4); end-to-end questions p50 79620.8 ms / p95 94611.7 ms; ingestion n=7 p50/p95/mean 46281.6/65668.2/48687.1 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=7 p50/p95/mean 203.3/314.6/183.5 ms; answer n=7 p50/p95/mean 19036.1/48428.7/22058.2 ms; evaluation n=7 p50/p95/mean 0.2/0.6/0.2 ms; solver 74x p50 2983.8ms.
USD: campaign 0.038714; product measured/cold/warm 0.038714/0.092367/0.038714; evaluation 0.
Ontology (trigger-accumulation-loo): 7 histories; 0 concepts, 0 claims (n/a per concept); bound-note share 0.000; 0 passes, 0 model calls, 0 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 203/315/315 ms (not in answer latency), 0 timeouts; concept stage {"concept":0,"note":7,"none":0}.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 4 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 3 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

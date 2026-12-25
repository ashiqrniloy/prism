# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 819183; cache read: 555200; ratio: 0.6777.
Attempt: 222-screen.ltm+wiki.memoryagentbench-cr@1; usage complete: false; resumed results: 0.
Tool calls: 77 (3.85/q); recall calls: 97; snippet tokens: 59583; recall@k: 0.8500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 2139594.9 ms at concurrency 4 (initial 4); end-to-end questions p50 370191.3 ms / p95 784107.4 ms; ingestion n=20 p50/p95/mean 289181.3/766909.4/263408.3 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=10 p50/p95/mean 359885.6/470612.2/381969.9 ms; answer n=20 p50/p95/mean 70568.2/257213.1/123040 ms; evaluation n=20 p50/p95/mean 0.1/0.2/0.1 ms; curator 109x p50 31155.2ms, solver 64x p50 2972.9ms.
USD: campaign 0.17641; product measured/cold/warm 0.029181/0.072125/0.029181; evaluation 0.
Ontology (ltm+wiki): 20 histories; 36 concepts, 678 claims (18.83 per concept); bound-note share 0.016; 20 passes, 138 model calls, 58 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 302203/470518/470611 ms (not in answer latency), 20 timeouts; concept stage {"concept":0,"note":17,"none":3}.
Curator (product-ontology): 108 exchanges; input 331953, output 478494, cache read 242176, cache write 0; measured USD 0.147229.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 1.0000 | n/a | 0.7000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

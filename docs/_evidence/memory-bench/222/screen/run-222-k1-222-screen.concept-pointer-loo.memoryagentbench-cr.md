# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 1103519; cache read: 704947; ratio: 0.6388.
Attempt: 222-screen.concept-pointer-loo.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 71 (3.55/q); recall calls: 89; snippet tokens: 74388; recall@k: 0.9500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 3056569.3 ms at concurrency 4 (initial 4); end-to-end questions p50 159845 ms / p95 2050058.7 ms; ingestion n=20 p50/p95/mean 97404.1/1954534.3/306788.4 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=4 p50/p95/mean 143522.5/200428.4/138369.4 ms; answer n=20 p50/p95/mean 27531.4/75218.1/40245.2 ms; evaluation n=20 p50/p95/mean 0.1/0.7/0.2 ms; curator 185x p50 6107.4ms, solver 68x p50 2102.8ms.
USD: campaign 0.142986; product measured/cold/warm 0.040003/0.086068/0.040003; evaluation 0.
Ontology (concept-pointer-loo): 20 histories; 27 concepts, 445 claims (16.48 per concept); bound-note share 0.025; 42 passes, 165 model calls, 37 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 3620/198598/200428 ms (not in answer latency), 3 timeouts; concept stage {"concept":0,"note":19,"none":1}.
Curator (product-ontology): 185 exchanges; input 511427, output 292973, cache read 369152, cache write 0; measured USD 0.102983.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 1.0000 | n/a | 0.9000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 1863760; cache read: 1220622; ratio: 0.6549.
Attempt: 222-screen.ltm+wiki-series.memoryagentbench-cr@1; usage complete: false; resumed results: 0.
Tool calls: 33 (4.71/q); recall calls: 33; snippet tokens: 25142; recall@k: 1.0000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 3407809.1 ms at concurrency 4 (initial 4); end-to-end questions p50 1609701.5 ms / p95 2059966.8 ms; ingestion n=7 p50/p95/mean 1395592/1985989.6/1539936.1 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=7 p50/p95/mean 412671.3/547373.8/406162.9 ms; answer n=7 p50/p95/mean 162433.6/189617.9/132968 ms; evaluation n=7 p50/p95/mean 0.1/1.1/0.2 ms; curator 308x p50 36751.6ms, solver 85x p50 3028.3ms.
USD: campaign 0.517753; product measured/cold/warm 0.063454/0.137708/0.063454; evaluation 0.
Ontology (ltm+wiki-series): 7 histories; 29 concepts, 518 claims (17.86 per concept); bound-note share 0.065; 35 passes, 266 model calls, 124 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 412671/547373/547373 ms (not in answer latency), 7 timeouts; concept stage {"concept":0,"note":7,"none":0}.
Curator (product-ontology): 306 exchanges; input 914590, output 1498126, cache read 679424, cache write 0; measured USD 0.454299.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 4 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 3 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

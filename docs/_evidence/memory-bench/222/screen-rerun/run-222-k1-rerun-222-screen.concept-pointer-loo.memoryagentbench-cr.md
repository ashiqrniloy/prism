# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 854964; cache read: 560538; ratio: 0.6556.
Attempt: 222-screen.concept-pointer-loo.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 82 (4.10/q); recall calls: 101; snippet tokens: 64338; recall@k: 0.8500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 1936295.7 ms at concurrency 4 (initial 4); end-to-end questions p50 356158.9 ms / p95 678426.4 ms; ingestion n=20 p50/p95/mean 298144.7/666943.2/246547.4 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=10 p50/p95/mean 300247.2/482916.4/350507.7 ms; answer n=20 p50/p95/mean 85175.7/215386.6/88968.1 ms; evaluation n=20 p50/p95/mean 0.1/0.5/0.2 ms; curator 86x p50 37390.9ms, solver 75x p50 2981ms.
USD: campaign 0.156661; product measured/cold/warm 0.035699/0.086753/0.035699; evaluation 0.
Ontology (concept-pointer-loo): 20 histories; 26 concepts, 496 claims (19.08 per concept); bound-note share 0.012; 16 passes, 109 model calls, 45 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 300036/471259/482916 ms (not in answer latency), 20 timeouts; concept stage {"concept":0,"note":17,"none":3}.
Curator (product-ontology): 86 exchanges; input 263484, output 392579, cache read 188416, cache write 0; measured USD 0.120962.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 0.8000 | n/a | 0.7000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 1028848; cache read: 682752; ratio: 0.6636.
Attempt: 222-screen.ltm+wiki.memoryagentbench-cr@1; usage complete: false; resumed results: 0.
Tool calls: 73 (3.65/q); recall calls: 91; snippet tokens: 56040; recall@k: 0.8500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 2953829.3 ms at concurrency 4 (initial 4); end-to-end questions p50 175377.8 ms / p95 2117460.7 ms; ingestion n=20 p50/p95/mean 80416.3/1963236.2/292944.6 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=4 p50/p95/mean 120167.2/161508/109810.8 ms; answer n=20 p50/p95/mean 38215.7/89039.1/41789.6 ms; evaluation n=20 p50/p95/mean 0.1/0.1/0.1 ms; curator 178x p50 4903.4ms, solver 72x p50 2314.5ms.
USD: campaign 0.124191; product measured/cold/warm 0.032708/0.078898/0.032708; evaluation 0.
Ontology (ltm+wiki): 20 histories; 28 concepts, 467 claims (16.68 per concept); bound-note share 0.025; 39 passes, 153 model calls, 30 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 3620/149397/161508 ms (not in answer latency), 3 timeouts; concept stage {"concept":0,"note":17,"none":3}.
Curator (product-ontology): 177 exchanges; input 496284, output 248169, cache read 346112, cache write 0; measured USD 0.091483.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 0.9000 | n/a | 0.7000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

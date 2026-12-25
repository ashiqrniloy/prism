# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 1559800; cache read: 1078469; ratio: 0.6914.
Attempt: 222-screen.trigger-co-read-loo.memoryagentbench-cr@1; usage complete: false; resumed results: 0.
Tool calls: 23 (3.29/q); recall calls: 23; snippet tokens: 19808; recall@k: 1.0000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 3601435 ms at concurrency 4 (initial 4); end-to-end questions p50 1628564.2 ms / p95 1992434.2 ms; ingestion n=7 p50/p95/mean 1531242.4/1951884.9/1536742.4 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=7 p50/p95/mean 377337.7/491334.6/375771.8 ms; answer n=7 p50/p95/mean 111287.3/328501.4/128222.4 ms; evaluation n=7 p50/p95/mean 0.1/0.8/0.2 ms; curator 318x p50 35407.1ms, solver 80x p50 2899.4ms.
USD: campaign unknown; product measured/cold/warm 0.03524/0.090932/0.03524; evaluation 0.
Ontology (trigger-co-read-loo): 7 histories; 31 concepts, 537 claims (17.32 per concept); bound-note share 0.047; 40 passes, 300 model calls, 138 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 377335/491334/491334 ms (not in answer latency), 7 timeouts; concept stage {"concept":0,"note":7,"none":0}.
Curator (product-ontology): 316 exchanges; input 943174, output 1572253, cache read 672512, cache write 0; measured USD unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 4 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 3 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

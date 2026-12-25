# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 22466319; cache read: 15658852; ratio: 0.6970.
Attempt: 222-screen.ltm+wiki-series.locomo@3; usage complete: false; resumed results: 23.
Tool calls: 143 (3.40/q); recall calls: 104; snippet tokens: 208596; recall@k: 0.8571.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 22589458.2 ms at concurrency 4 (initial 4); end-to-end questions p50 6.2 ms / p95 5691827.2 ms; ingestion n=42 p50/p95/mean 3995979.4/5252886.1/4037700.6 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=42 p50/p95/mean 362185.7/415382.7/325118.1 ms; answer n=42 p50/p95/mean 119385.9/485767.1/168819.8 ms; evaluation n=42 p50/p95/mean 56489.3/77093.1/50024 ms; curator 1733x p50 50242ms, judge 38x p50 1667.4ms, solver 197x p50 3309.5ms.
USD: campaign unknown; product measured/cold/warm 0.330794/0.664762/0.330794; evaluation unknown.
Ontology (ltm+wiki-series): 42 histories; 704 concepts, 6533 claims (9.28 per concept); bound-note share 0.974; 1400 passes, 3381 model calls, 1343 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 362186/415382/419510 ms (not in answer latency), 34 timeouts; concept stage {"concept":2,"note":35,"none":5}.
Curator (product-ontology): 3622 exchanges; input 17932540, output 24299074, cache read 13224704, cache write 0; measured USD unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| temporal | 7 | 0.7143 | 0.05158386586958015 | 0.8571 | 0.8571428571428571 | 0.8571428571428571 | 0.0000 |
| adversarial | 12 | 0.8333 | 0.4166666666666667 | 0.8333 | 0.8333333333333334 | 0.8333333333333334 | 0.0000 |
| open-domain | 10 | 0.4000 | 0.026299336077806552 | 0.7000 | 0.55 | 0.4 | 0.0000 |
| single-hop | 12 | 0.8333 | 0.16345579858737752 | 1.0000 | 1 | 1 | 0.0000 |
| multi-hop | 1 | 1.0000 | 0.1988095238095238 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

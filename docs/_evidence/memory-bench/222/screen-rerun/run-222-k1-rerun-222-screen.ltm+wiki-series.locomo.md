# Memory benchmark: locomo / fabric-x-tools

Status: running. Input: 1272169; cache read: 852480; ratio: 0.6701.
Attempt: 222-screen.ltm+wiki-series.locomo@1; usage complete: false; resumed results: 0.
Tool calls: 3 (3.00/q); recall calls: 2; snippet tokens: 5236; recall@k: 1.0000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: not recorded.
USD: campaign unknown; product measured/cold/warm 0.006739/0.011164/0.006739; evaluation unknown.
Ontology (ltm+wiki-series): 1 histories; 34 concepts, 316 claims (9.29 per concept); bound-note share 0.994; 32 passes, 49 model calls, 10 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 67288/67288/67288 ms (not in answer latency), 0 timeouts; concept stage {"concept":0,"note":1,"none":0}.
Curator (product-ontology): 259 exchanges; input 1195453, output 1609578, cache read 820224, cache write 0; measured USD 0.505506.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adversarial | 1 | 1.0000 | 0 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

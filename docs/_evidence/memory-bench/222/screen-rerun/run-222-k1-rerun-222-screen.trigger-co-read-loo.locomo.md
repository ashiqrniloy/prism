# Memory benchmark: locomo / fabric-x-tools

Status: token-ceiling. Input: 9620267; cache read: 6887219; ratio: 0.7159.
Attempt: 222-screen.trigger-co-read-loo.locomo@1; usage complete: false; resumed results: 0.
Tool calls: 59 (3.11/q); recall calls: 40; snippet tokens: 102833; recall@k: 0.8421.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 21416992.5 ms at concurrency 4 (initial 4); end-to-end questions p50 4026391.3 ms / p95 5228238.8 ms; ingestion n=19 p50/p95/mean 3832674.1/5006780.1/3841014.4 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=19 p50/p95/mean 354222/413789.9/324369.6 ms; answer n=19 p50/p95/mean 109144/444571.2/162864.2 ms; evaluation n=18 p50/p95/mean 18771.2/70550.1/33271.8 ms; curator 1479x p50 54431.7ms, judge 37x p50 1667.8ms, solver 172x p50 3048.3ms.
USD: campaign unknown; product measured/cold/warm 0.128779/0.248598/0.128779; evaluation unknown.
Ontology (trigger-co-read-loo): 19 histories; 209 concepts, 2034 claims (9.73 per concept); bound-note share 0.963; 607 passes, 1347 model calls, 548 repairs; rejected trust/secret/invalid 0/0/3; settle p50/p95/max 354222/413790/413790 ms (not in answer latency), 16 timeouts; concept stage {"concept":2,"note":14,"none":3}.
Curator (product-ontology): 1462 exchanges; input 7917107, output 9974966, cache read 6013952, cache write 0; measured USD unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| temporal | 6 | 0.6000 | 0.08867473462577041 | 0.8333 | 0.8333333333333334 | 0.8333333333333334 | 0.0000 |
| adversarial | 5 | 1.0000 | 0.8 | 0.8000 | 0.8 | 0.8 | 0.0000 |
| open-domain | 4 | 0.5000 | 0.03392444525949019 | 0.7500 | 0.5 | 0.25 | 0.0000 |
| single-hop | 4 | 1.0000 | 0.17270095495901946 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

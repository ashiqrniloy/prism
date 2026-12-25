# Memory benchmark: locomo / fabric-x-tools

Status: running. Input: 2097830; cache read: 1395968; ratio: 0.6654.
Attempt: 222-screen.concept-pointer-loo.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 19 (2.71/q); recall calls: 23; snippet tokens: 31023; recall@k: 0.7143.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: not recorded.
USD: campaign unknown; product measured/cold/warm 0.013886/0.023931/0.013886; evaluation unknown.
Ontology (concept-pointer-loo): 7 histories; 91 concepts, 999 claims (10.98 per concept); bound-note share 0.995; 186 passes, 389 model calls, 154 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 69672/434676/434676 ms (not in answer latency), 3 timeouts; concept stage {"concept":0,"note":5,"none":2}.
Curator (product-ontology): 400 exchanges; input 1931003, output 2614634, cache read 1322752, cache write 0; measured USD 0.820965.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| single-hop | 2 | 1.0000 | 0.2689655172413793 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 0.0000 | 0.0547945205479452 | 1.0000 | 1 | 1 | 0.0000 |
| multi-hop | 1 | 1.0000 | 0.0851063829787234 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 2 | 0.5000 | 0.023809523809523808 | 0.0000 | 0 | 0 | 0.0000 |
| adversarial | 1 | 1.0000 | 0 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

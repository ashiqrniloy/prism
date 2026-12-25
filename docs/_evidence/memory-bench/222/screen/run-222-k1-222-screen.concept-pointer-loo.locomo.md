# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 209161; cache read: 146944; ratio: 0.7025.
Attempt: 222-screen.concept-pointer-loo.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 16 (4.00/q); recall calls: 13; snippet tokens: 17716; recall@k: 0.7500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 331376.9 ms at concurrency 4 (initial 4); end-to-end questions p50 261584.6 ms / p95 330568.5 ms; ingestion n=4 p50/p95/mean 120990.2/121105.5/120903.9 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 38222.6/84917.9/60868.3 ms; evaluation n=4 p50/p95/mean 2989.7/48273.3/14206.6 ms; curator 16x p50 18580.1ms, judge 8x p50 1030ms, solver 14x p50 1644.7ms.
USD: campaign unknown; product measured/cold/warm 0.007222/0.019057/0.007222; evaluation unknown.
Ontology (concept-pointer-loo): 4 histories; 19 concepts, 164 claims (8.63 per concept); bound-note share 0.462; 30 passes, 52 model calls, 20 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 2/2/2 ms (not in answer latency), 4 timeouts; concept stage {"concept":0,"note":3,"none":1}.
Curator (product-ontology): 16 exchanges; input 75285, output 91657, cache read 60672, cache write 0; measured USD 0.02788.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 1.0000 | 0.12343470483005367 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 1.0000 | 0.0821917808219178 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 1 | 0.0000 | 0.03508771929824561 | 0.0000 | 0 | 0 | 0.0000 |
| single-hop | 1 | 1.0000 | 0.4 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

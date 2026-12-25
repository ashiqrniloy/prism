# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 7641709; cache read: 4999176; ratio: 0.6542.
Attempt: 222-screen.concept-pointer-loo.locomo@2; usage complete: false; resumed results: 7.
Tool calls: 190 (3.17/q); recall calls: 204; snippet tokens: 350772; recall@k: 0.8667.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 13813573.7 ms at concurrency 4 (initial 4); end-to-end questions p50 264979.4 ms / p95 4002022.7 ms; ingestion n=60 p50/p95/mean 627/4330493.6/961238.8 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=16 p50/p95/mean 359829/434676.3/308839.4 ms; answer n=60 p50/p95/mean 150119.9/352231/178828 ms; evaluation n=60 p50/p95/mean 55434.1/71136.1/40646.4 ms; curator 827x p50 53835.7ms, judge 109x p50 1315.5ms, solver 155x p50 3048.8ms.
USD: campaign unknown; product measured/cold/warm 0.143809/0.267586/0.143809; evaluation unknown.
Ontology (concept-pointer-loo): 60 histories; 595 concepts, 6338 claims (10.65 per concept); bound-note share 0.990; 1763 passes, 3789 model calls, 1593 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 379084/411033/434676 ms (not in answer latency), 44 timeouts; concept stage {"concept":1,"note":51,"none":8}.
Curator (product-ontology): 1227 exchanges; input 5768164, output 7913317, cache read 4097024, cache write 0; measured USD unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 12 | 0.5000 | 0.21523356873276486 | 0.9167 | 0.7529761904761906 | 0.5833333333333334 | 0.0000 |
| temporal | 12 | 0.7500 | 0.07917877609566543 | 0.9167 | 0.8611111111111112 | 0.8333333333333334 | 0.0000 |
| open-domain | 12 | 0.5833 | 0.037676227268804506 | 0.5833 | 0.4375 | 0.3333333333333333 | 0.0000 |
| single-hop | 12 | 1.0000 | 0.15946765399702303 | 1.0000 | 1 | 1 | 0.0000 |
| adversarial | 12 | 0.6667 | 0.4166666666666667 | 0.9167 | 0.9166666666666666 | 0.9166666666666666 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

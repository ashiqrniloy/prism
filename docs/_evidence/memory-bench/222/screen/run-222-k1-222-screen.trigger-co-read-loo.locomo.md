# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 399496; cache read: 236928; ratio: 0.5931.
Attempt: 222-screen.trigger-co-read-loo.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 27 (6.75/q); recall calls: 21; snippet tokens: 39636; recall@k: 1.0000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 318297.7 ms at concurrency 4 (initial 4); end-to-end questions p50 160568.4 ms / p95 317246.7 ms; ingestion n=4 p50/p95/mean 121054.4/121177.9/120972.9 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 32795.5/189804.4/70359.9 ms; evaluation n=4 p50/p95/mean 2880.3/8059.3/4927.1 ms; curator 18x p50 21307.6ms, judge 8x p50 1448.1ms, solver 19x p50 2442.4ms.
USD: campaign unknown; product measured/cold/warm 0.021883/0.044732/0.021883; evaluation unknown.
Ontology (trigger-co-read-loo): 4 histories; 20 concepts, 143 claims (7.15 per concept); bound-note share 0.397; 30 passes, 48 model calls, 17 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 3/5/5 ms (not in answer latency), 4 timeouts; concept stage {"concept":0,"note":4,"none":0}.
Curator (product-ontology): 18 exchanges; input 87290, output 77125, cache read 70400, cache write 0; measured USD 0.024156.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 1.0000 | 0.14285714285714285 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 0.0000 | 0.029411764705882353 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 1 | 0.0000 | 0.05555555555555555 | 1.0000 | 0.1 | 0 | 0.0000 |
| single-hop | 1 | 1.0000 | 0.07547169811320754 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 4545560; cache read: 2418368; ratio: 0.5320.
Attempt: 222-screen.trigger-accumulation-loo.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 152 (3.62/q); recall calls: 119; snippet tokens: 218953; recall@k: 0.8571.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 743665.6 ms at concurrency 4 (initial 4); end-to-end questions p50 66394.2 ms / p95 100578.4 ms; ingestion n=42 p50/p95/mean 41214.7/64327.6/42224.3 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=42 p50/p95/mean 14.3/35/18.5 ms; answer n=42 p50/p95/mean 11653.3/45264.9/15839.3 ms; evaluation n=42 p50/p95/mean 5723.9/19438.8/7914.6 ms; curator 4x p50 12257.9ms, judge 84x p50 1303.9ms, solver 413x p50 3488.7ms.
USD: campaign unknown; product measured/cold/warm 0.332086/0.663112/0.332086; evaluation unknown.
Ontology (trigger-accumulation-loo): 42 histories; 2 concepts, 10 claims (5.00 per concept); bound-note share 0.001; 2 passes, 4 model calls, 2 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 14/35/69 ms (not in answer latency), 0 timeouts; concept stage {"concept":0,"note":36,"none":6}.
Curator (product-ontology): 4 exchanges; input 7154, output 6672, cache read 5632, cache write 0; measured USD 0.002097.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| temporal | 7 | 0.8571 | 0.09167734521690793 | 0.8571 | 0.7142857142857143 | 0.7142857142857143 | 0.0000 |
| adversarial | 12 | 0.9167 | 0.4166666666666667 | 0.8333 | 0.8333333333333334 | 0.8333333333333334 | 0.0000 |
| open-domain | 10 | 0.4000 | 0.03780527996459334 | 0.7000 | 0.475 | 0.3 | 0.0000 |
| single-hop | 12 | 0.9167 | 0.15160670990473837 | 1.0000 | 1 | 1 | 0.0000 |
| multi-hop | 1 | 1.0000 | 0.15632411067193677 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

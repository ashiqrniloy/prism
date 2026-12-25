# Memory benchmark: locomo / fabric-x-tools

Status: failed. Input: 12559596; cache read: 8800512; ratio: 0.7007.
Attempt: 222-screen.ltm+wiki-series.locomo@2; usage complete: false; resumed results: 1.
Tool calls: 74 (3.22/q); recall calls: 54; snippet tokens: 115681; recall@k: 0.8696.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 25287928.8 ms at concurrency 4 (initial 4); end-to-end questions p50 4113960.5 ms / p95 4952466.6 ms; ingestion n=23 p50/p95/mean 3995979.4/4769052.8/3913114.6 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=23 p50/p95/mean 363272.6/415382.7/321789.9 ms; answer n=23 p50/p95/mean 117140.1/485767.1/158663.9 ms; evaluation n=23 p50/p95/mean 55495.3/111784.8/49683.3 ms; curator 1644x p50 54109ms, judge 44x p50 1560.9ms, solver 209x p50 3097ms.
USD: campaign unknown; product measured/cold/warm 0.180516/0.357814/0.180516; evaluation unknown.
Ontology (ltm+wiki-series): 23 histories; 268 concepts, 2821 claims (10.53 per concept); bound-note share 0.990; 748 passes, 1648 model calls, 685 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 363273/415382/419164 ms (not in answer latency), 20 timeouts; concept stage {"concept":1,"note":19,"none":3}.
Curator (product-ontology): 1889 exchanges; input 10112809, output 13021458, cache read 7508224, cache write 0; measured USD unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| temporal | 7 | 0.7143 | 0.05158386586958015 | 0.8571 | 0.8571428571428571 | 0.8571428571428571 | 0.0000 |
| adversarial | 5 | 1.0000 | 0.4 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 5 | 0.6000 | 0.022918815729389266 | 0.6000 | 0.5 | 0.4 | 0.0000 |
| single-hop | 5 | 1.0000 | 0.19185235816814764 | 1.0000 | 1 | 1 | 0.0000 |
| multi-hop | 1 | 1.0000 | 0.1988095238095238 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

# Memory benchmark: locomo / fabric-x-tools

Status: completed. Input: 7674140; cache read: 4994186; ratio: 0.6508.
Attempt: 222-screen.ltm+wiki.locomo@2; usage complete: false; resumed results: 6.
Tool calls: 192 (3.20/q); recall calls: 191; snippet tokens: 318422; recall@k: 0.8667.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 13459531.1 ms at concurrency 4 (initial 4); end-to-end questions p50 250450.1 ms / p95 3996439.5 ms; ingestion n=60 p50/p95/mean 616.8/4270024.4/903377.7 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=15 p50/p95/mean 339504.9/437113.2/304775.3 ms; answer n=60 p50/p95/mean 143656.3/404984/172860.7 ms; evaluation n=60 p50/p95/mean 55909.6/74882.4/44026.4 ms; curator 804x p50 54167.4ms, judge 108x p50 1240.1ms, solver 158x p50 2963.5ms.
USD: campaign unknown; product measured/cold/warm 0.14028/0.275492/0.14028; evaluation unknown.
Ontology (ltm+wiki): 60 histories; 595 concepts, 6163 claims (10.36 per concept); bound-note share 0.989; 1761 passes, 3811 model calls, 1619 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 369182/411033/437112 ms (not in answer latency), 45 timeouts; concept stage {"concept":3,"note":49,"none":8}.
Curator (product-ontology): 1177 exchanges; input 5745472, output 7630376, cache read 4008704, cache write 0; measured USD unknown.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 12 | 0.4167 | 0.20739804822732807 | 0.8333 | 0.6240079365079365 | 0.3333333333333333 | 0.0000 |
| temporal | 12 | 0.8333 | 0.08017028322722515 | 0.9167 | 0.8611111111111112 | 0.8333333333333334 | 0.0000 |
| open-domain | 12 | 0.4167 | 0.04477407196353761 | 0.6667 | 0.4583333333333333 | 0.25 | 0.0000 |
| single-hop | 12 | 1.0000 | 0.1567158672738095 | 1.0000 | 1 | 1 | 0.0000 |
| adversarial | 12 | 0.9167 | 0.4166666666666667 | 0.9167 | 0.9166666666666666 | 0.9166666666666666 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

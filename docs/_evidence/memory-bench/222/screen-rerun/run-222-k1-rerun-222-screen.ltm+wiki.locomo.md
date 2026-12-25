# Memory benchmark: locomo / fabric-x-tools

Status: running. Input: 1979556; cache read: 1206016; ratio: 0.6092.
Attempt: 222-screen.ltm+wiki.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 17 (2.83/q); recall calls: 17; snippet tokens: 24350; recall@k: 0.6667.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: not recorded.
USD: campaign unknown; product measured/cold/warm 0.009569/0.021229/0.009569; evaluation unknown.
Ontology (ltm+wiki): 6 histories; 67 concepts, 694 claims (10.36 per concept); bound-note share 0.996; 154 passes, 329 model calls, 142 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 130989/437112/437112 ms (not in answer latency), 3 timeouts; concept stage {"concept":0,"note":4,"none":2}.
Curator (product-ontology): 373 exchanges; input 1831173, output 2404384, cache read 1121024, cache write 0; measured USD 0.775791.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| single-hop | 2 | 1.0000 | 0.18695652173913044 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 2 | 0.5000 | 0.03128930817610063 | 0.0000 | 0 | 0 | 0.0000 |
| multi-hop | 1 | 1.0000 | 0.16346153846153846 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 1.0000 | 0.06896551724137931 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

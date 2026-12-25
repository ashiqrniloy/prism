# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 200009; cache read: 136448; ratio: 0.6822.
Attempt: 222-screen.ltm+wiki.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 17 (4.25/q); recall calls: 15; snippet tokens: 16013; recall@k: 0.5000.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 282847.6 ms at concurrency 4 (initial 4); end-to-end questions p50 168791.9 ms / p95 281959.1 ms; ingestion n=4 p50/p95/mean 120990/121090.8/120905.1 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 41568/92609.2/54488 ms; evaluation n=4 p50/p95/mean 4103.7/69872.4/20003.1 ms; curator 16x p50 21885.9ms, judge 6x p50 1513.8ms, solver 14x p50 1747.7ms.
USD: campaign unknown; product measured/cold/warm 0.008104/0.017903/0.008104; evaluation unknown.
Ontology (ltm+wiki): 4 histories; 18 concepts, 163 claims (9.06 per concept); bound-note share 0.443; 30 passes, 52 model calls, 20 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 2/2/2 ms (not in answer latency), 4 timeouts; concept stage {"concept":0,"note":2,"none":2}.
Curator (product-ontology): 16 exchanges; input 76087, output 82889, cache read 65024, cache write 0; measured USD 0.024942.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 1.0000 | 0.4857142857142857 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 0.0000 | 0.043010752688172046 | 0.0000 | 0 | 0 | 0.0000 |
| open-domain | 1 | 0.0000 | 0.04878048780487805 | 0.0000 | 0 | 0 | 0.0000 |
| single-hop | 1 | 1.0000 | 0.4 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

# Memory benchmark: memoryagentbench-cr / fabric-x-tools

Status: completed. Input: 1299063; cache read: 872475; ratio: 0.6716.
Attempt: 222-screen.trigger-co-read-loo.memoryagentbench-cr@1; usage complete: true; resumed results: 0.
Tool calls: 113 (5.65/q); recall calls: 122; snippet tokens: 96900; recall@k: 0.9500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 3022847.8 ms at concurrency 4 (initial 4); end-to-end questions p50 274903.3 ms / p95 1732368.5 ms; ingestion n=20 p50/p95/mean 131087.6/1715223/310474 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; ontologySettle n=8 p50/p95/mean 861/236103.6/45695.2 ms; answer n=20 p50/p95/mean 67847.3/188063.9/87857.6 ms; evaluation n=20 p50/p95/mean 0.1/0.1/0.1 ms; curator 169x p50 5612ms, solver 82x p50 2369.2ms.
USD: campaign 0.159097; product measured/cold/warm 0.052641/0.123458/0.052641; evaluation 0.
Ontology (trigger-co-read-loo): 20 histories; 27 concepts, 342 claims (12.67 per concept); bound-note share 0.030; 20 passes, 84 model calls, 11 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 151/123394/236103 ms (not in answer latency), 12 timeouts; concept stage {"concept":0,"note":19,"none":1}.
Curator (product-ontology): 169 exchanges; input 466605, output 321504, cache read 356352, cache write 0; measured USD 0.106456.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| conflict-resolution-single-hop | 10 | 1.0000 | n/a | 1.0000 | n/a | n/a | 0.0000 |
| conflict-resolution-multi-hop | 10 | 1.0000 | n/a | 0.9000 | n/a | n/a | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

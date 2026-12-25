# Memory benchmark: locomo / fabric-x-tools

Status: partial. Input: 130196; cache read: 68608; ratio: 0.5270.
Attempt: 222-screen.trigger-accumulation-loo.locomo@1; usage complete: true; resumed results: 0.
Tool calls: 15 (3.75/q); recall calls: 15; snippet tokens: 27482; recall@k: 0.7500.
Judge: anthropic/claude-sonnet-5-5. Truncated questions: 0. Metric version: 2.
Phase: all. Timing: arm 34946.8 ms at concurrency 4 (initial 4); end-to-end questions p50 15600.6 ms / p95 34038.1 ms; ingestion n=4 p50/p95/mean 1041/1219.7/985.7 ms; restore n=0 p50/p95/mean n/a/n/a/n/a ms; answer n=4 p50/p95/mean 10233.6/12905.6/8911.5 ms; evaluation n=4 p50/p95/mean 4385.8/19869.6/9553.7 ms; judge 8x p50 1237ms, solver 12x p50 2719.9ms.
USD: campaign unknown; product measured/cold/warm 0.009165/0.018579/0.009165; evaluation unknown.
Ontology (trigger-accumulation-loo): 4 histories; 0 concepts, 0 claims (n/a per concept); bound-note share 0.000; 0 passes, 0 model calls, 0 repairs; rejected trust/secret/invalid 0/0/0; settle p50/p95/max 16/17/17 ms (not in answer latency), 0 timeouts; concept stage {"concept":0,"note":3,"none":1}.

Judge accuracy and token F1 are separate metrics. Answer-session hit@k is a coarse any-round boolean;
evidence coverage is round-level and all-required evidence coverage is a separate constraint. Fine-gold
recall/precision stay n/a when the dataset does not expose usable fine gold.

| Ability | Questions | Judge accuracy | Token F1 | Answer-session hit@k | Evidence-round coverage | All-required evidence | Run-limit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| multi-hop | 1 | 1.0000 | 0.13095238095238093 | 1.0000 | 1 | 1 | 0.0000 |
| temporal | 1 | 0.0000 | 0.02127659574468085 | 1.0000 | 1 | 1 | 0.0000 |
| open-domain | 1 | 0.0000 | 0.041666666666666664 | 0.0000 | 0 | 0 | 0.0000 |
| single-hop | 1 | 1.0000 | 0.4 | 1.0000 | 1 | 1 | 0.0000 |

Memory injection token counts are estimates; item text and dataset text are excluded from evidence.

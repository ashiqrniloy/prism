# Task 10 Rehearsal cost

The frozen plan 219 Task 6 lifecycle fixture ran offline across seven seeds. The call rate includes command passes and uses explicit episode ends plus dispose ends as the denominator. Token estimates use one token per four serialized characters, rounded up per call, for the scripted request messages and tools plus the response events.

| Measurement | Before | After |
| --- | ---: | ---: |
| Episode ends | 168 | 168 |
| Passes | 175 | 175 |
| Rehearsal model calls | 350 | 350 |
| Calls per episode (target ≤ 3) | 2.08 | 2.08 |
| Estimated input tokens per pass | 5,408.17 | 5,408.13 |
| Estimated output tokens per pass | 261.38 | 261.34 |
| Estimated total tokens per pass | 5,669.55 | 5,669.47 |

The lifecycle script already closed after one productive round and had fresh STM records at its episode ends. The focused regressions exercised the two savings cases. A fresh empty end went from two Rehearsal calls to zero. A scripted pass that attempted a third call after a repeated release and a retain went from three calls to two. A repeated end with retained STM records also made zero calls, and a new record opened the next pass.

All 15 Rehearsal probes still reported `works`. The fixture refused seven ungrounded writes and matched all 42 planted supersessions in the uncited control. It wrote all 77 planted durable preference, fact and decision notes with zero of those records skipped as one-offs. The episode probe recorded 168 episode writes and 21 linked corrections. The memory suite also passed the Task 9 mixed-recall and separate episode-capacity regressions. Zero live model calls.

# Task 12 recall loop guard

| Offline fixture | Before | After |
| --- | --- | --- |
| Two concurrent recalls for the same analyzed terms and fact scope | Both calls returned the matching note | One store query. The second call reported one earlier match without returning the note again. |
| Three distinct empty fact searches and one spelling-equivalent repeat | The third distinct miss had no answer guidance, and the repeat returned the full miss again | The repeat made zero store queries. The three distinct searches made six store queries in total, and the third miss advised answering from available evidence. A later query still found the planted fact. |
| Synthetic AMA run that alternates recall and view until a run limit | The stopped question had no tool-name list | The stopped question recorded both names in call order, including repeats. The completed question carried no tool-name field. The report contained no tool arguments or dataset text. |

The recall tests also exercise changed filters, a different page, another run and another session. The preset byte-identity checks passed with the existing goldens.

The historical Gate M-3 reports contain no tool names. The cause of those run-limit stops remains unconfirmed. AMA protocol revision 3 keeps earlier checkpoints from supplying rows without these diagnostics. All verification ran offline.

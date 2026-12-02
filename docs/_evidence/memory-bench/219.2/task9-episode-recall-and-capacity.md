# Task 9 episode recall and capacity

All checks use synthetic data and make zero live model calls.

| Offline regression | Before | After |
| --- | --- | --- |
| Top hit for a fact query with equal-relevance episode distractors | 1 episode, 0 facts with three distractors | 0 episodes, 1 fact with five distractors, through both the SDK and two-query tool recall |
| Maintenance with one fact and three episodes, with capacity for one in each tier | 3 archived as evictions under the shared budget | 2 archived as evictions, both episodes. The fact and newest episode stayed active |
| Repeat maintenance with the same notes | | 0 evictions |
| Lexical store queries in the ranking fixture | | 1 for SDK recall, 2 for two-query tool recall |

The capacity fixture inserts episodes out of chronological order. The separate budget uses the episode end time, and a temporal search can still find the oldest archived episode. A second fixture forces token pressure from excerpts and confirms pinned episodes stay active. The recall tests also cover an episodic query, a date range, and direct IDs through the combined recall tool.

The offline Rehearsal episode probe reported `works` with 189 firings. The one-write-per-end rule remains in the Rehearsal worker.

# Live check: is a proven reminder at session start heeded? (plan 223 Task 0.6 follow-up)

Registered 2026-12-26, before any paid session. A small development check. It is not a gate row and is not pooled with the
Task 0.6 reading.

- **Stores:** the 12 recurring-failure stores kept from `nem3d` with Sleep, as they stood after 18 sessions. Every session starts
  from its own copy, so sessions do not affect each other.
- **Sessions:** the persona's recurring task under four new session numbers (19 to 22), 48 per arm, 96 in all.
- **Arms:** `full` (`ltm.triggers.startPairings` 2, the new default) and `full-nostart` (`false`). Nothing else differs. The line
  shows for 10 of the 12 personas; the other two run too and should not differ except by chance.
- **Route:** Nemotron 3 Super on Bedrock answers, runs the workers and simulates the user. No judges.
- **Primary reading:** RF, the failing command ran at all, `full` minus `full-nostart`, on the 10 personas that show the line,
  paired by session, 95% interval clustered by persona. All 12 are reported beside it.
- **Beside it:** first command run (failing, right, none), W2, W6, cut-off sessions, cost.
- **What it can say:** whether this model heeds the line when it is there. It cannot give the effect over a persona's life, because
  every store here already holds 18 sessions of evidence. The four sessions of a persona are near copies, so there are
  about 10 independent cases, not 40.
- **Cap:** $2, approved by the owner on 2026-12-26 apart from the $70 cap; the script stops itself at $1.90.
- **Product:** `34dcdf68`, `product-fix.patch` and the start-reminder change (`packages/memory/system/src/ltm`).

**First start voided (2026-12-26).** The first run was stopped after 5 finished sessions, about $0.25 with those in flight. Its working folder was a
relative path, so every session opened a new empty store instead of its copy: the line was absent in the arm that should
show it. The script now makes the path absolute. The rows are in `voided-1.jsonl` and no reading uses them. The restart changes nothing
else, and stops itself at $1.70 so that both runs stay under the $2 cap.

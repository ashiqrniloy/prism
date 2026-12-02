# Plan 219.2 Task 5: harm attribution that names the note (LTM 7)

Written 2026-12-01. Offline only: scripted providers, 0 model calls. Counts and ids only.

## The question

Gate M-3 refused 136 `strengthen` calls as `contradicted` against 238 granted. Task 1 confirmed the mechanism:
- a correction or failed outcome after a note's use was paired with the note on an entity substring, or on any 2 shared lexical terms;
- only function words were dropped, so `project` plus the project name was enough to pair a correction with every note in that project;
- `contradicted` counted refused calls, not notes, so a retried strengthen was counted again.

## The fix (`session/workers/rehearsal.ts`, `pairHarm`)

A record pairs with a note by the first of these that holds:

| Pairing | Rule |
| --- | --- |
| `key` | the note's `key` (a `memory.insert { key }` note) appears in the record, or every key segment (3+ characters, not stoplisted) does as a word |
| `entity` | a cue entity or `appliesTo` path (3+ characters, not stoplisted) appears in the record |
| `title` | an episode note: every word of its title (numerals included, at least 2 words) appears in the record |
| `terms` | at least 2 shared lexical terms after a harm stoplist of generic workflow words |

- The harm stoplist is separate from core `STOPWORDS`, so recall and the removal golden do not move.
- A `passed` outcome pairs by `key`, `entity` or `title` only (Task 4's finding: one matcher for both).
- `HARM_TERM_OVERLAP` is replaced by `HARM_SHARED_TERMS` and `HARM_STOPLIST`, with no alias.
- Rehearsal notes still have no key. `key` comes from notes the main agent wrote with one (`RehearsalNoteView.key`). No `write_note` field was added.

**Reporting.**
- A `contradicted` refusal carries `pairing`.
- Each ledger verdict for a note that had harm paired with it carries `harm: [...]`.
- `contradicted` counts notes (a `Map` by note id), both in total and per kind.

## Offline fixture (`task5-rehearsal-probes.json`, probe `rehearsal.lifecycle`)

The planted pairs per seed come from the fixture index:
- the region and the cache decision in each of 3 projects (`expected.superseded`, 6);
- the session 6 episode the session 7 correction names, in each project (3).

That makes 9 per seed and 63 in total.

| | before | after |
| --- | --- | --- |
| offered notes with harm (pass rows, `offeredByKind.*.harmed`) | 147 (fact 21, decision 21, episode 105) | 63 (fact 21, decision 21, episode 21) |
| distinct (session, note) harm pairs | not instrumented | 63 |
| of which planted | — | 63 |
| planted pairs | 63 | 63 |

- Before the fix, the episode correction "the project alpha session 6 episode ended partial, not done" paired with all 5 recalled episodes of that project. They shared `project`, `alpha`, `session`, `episode` and `done`.
- After the fix it pairs with the session 6 episode only, by `title`.
- The other 84 episodes, which the agent cited and nothing corrected, now count as the session's use by citation (`usedByCitation` 0 → 84).
- No other probe count changed. All 12 probes `works`.

The scripted Rehearsal flags or corrects a harmed note and never strengthens it, so the offline `contradicted` count stays 0. Per-note counting is proved by `scripted_correction_pairs_its_note_only`: two refused strengthens of one note count as 1.

## Tests

- `generic_terms_do_not_pair_harm`: a correction sharing only generic words and the project name does not pair. An entity that is a stoplisted word does not pair. A key pairs as `key`. A passed outcome does not pair on terms.
- `scripted_correction_pairs_its_note_only`: the session 7 shape of the fixture. The region fact pairs by `entity` with both region lines. The database fact, the cache decision and the session 5 episode stay unpaired. The session 6 episode pairs by `title`. Refusals carry `pairing`, and `contradicted` counts 2 notes for 3 calls.

## For the next live gate

Read `contradicted` per note, and the `harm` pairing reasons on the `rehearsal.recorded` verdicts. A pairing still dominated by `terms` is the next lever.

# Can Sleep replace its sources? The offline test (plan 223.1 Task 2)

Registered 2026-12-26, before any scored run. No model call. The owner's answers the same day: Sleep may delete an episode once
its details moved (D1), on by default inside Sleep (D2), protected records as listed (D3), and D4: at least 10% smaller
with at most 2 points of recall lost as the floor. **The target is the largest saving that holds recall**, so the pick rule
is "largest saving", not "strictest variant".

## Stores

The 50 persona pairs kept from run `nem3d` (`keep-nem3d/{full,no-sleep}/{rf,wa,wc}*`, `keep-nem3d/m41/{full,no-sleep}/ns*`).
Originals are only read and copied; their SHA-256 is checked before and after. Both arms are measured in the same
schema, so the schema v8 saving (Task 3) never counts for Sleep; it is a line of its own.

Halves: inside each family, personas ordered by SHA-256 of `prism-223.1:` + id, alternately development and confirmation.

## Rules under test

All rules act inside one scope (`resource_id`). Age is counted on the scope clock, in sessions.

- **Detail value:** a back-ticked or quoted span, path, URL, version, error code, identifier with a digit, dash, underscore or inner
  capital, or number of three or more digits. **Not** a detail: note ids, `entry_…` ids, ISO times, and bare numbers under three
  digits (session counters).
- **Novel line:** a line or sentence of the source that the survivor (its text plus what it already carries) does not cover. `strict`: it
  holds a detail value or any content word the survivor lacks. `loose`: a detail value, or at least three content words, the
  survivor lacks. `values`: a detail value only.
- **Fold:** the source's novel lines are copied onto the survivor with the source's date, and the source is archived. A fold is
  refused when the carried text would exceed half of the source's text, or the survivor's cap (8 KB in all). Nothing is
  cut to fit.
- **Purge:** a folded source is gone once its age is at least `keepRecent + grace`. Between the two it is still stored and counts as
  bytes.

| Knob | Values |
| --- | --- |
| Carry | strict, loose, values |
| Exchange into a newer exchange, least share of the source's 8-word runs held | off, 0.9, 0.8, 0.7, 0.5, 0.3 |
| Episode into the Sleep note that cites it, when that note is | off, verified, verified or used later, any active |
| Exchange into the episode of its own session (metadata only, the episode's text is not edited) | off, on |
| Purge archived or retired notes that have no survivor | off, on |
| `keepRecent` sessions | 0, 3, 10 |
| `grace` sessions | 0, 3, 10 |

Never folded or purged: pinned, held, human-written or edited, and team notes; the newest successful and newest failed record of a
task; an episode that an active episode corrects; seeded active notes.

A knob is first moved alone from the base (`loose`, 0.8, used, off, off, 3, 3), then the best values are combined; every
combination scored is listed in the evidence.

## Size

Row bytes and used pages (`(page_count - freelist_count) * page_size`) after a rewrite of the copy, per family, against the paired
no-Sleep store. Used pages decide. The saving against the same store before consolidation is reported beside it.

## Recall

The real `memory.recall` tool at its default budget, the same query on the untouched and the reduced copy. A hit is read from
the text the tool returns.

- **P1, removed-only values.** Detail values held by a removed record and by no kept record. The query is the record's request or title
  plus the words around the value, with the value taken out. At most 12 a persona, picked by hash.
- **P2, known answers.** The requests of the persona's sessions, scored on the facts its fixture says they need.
- **P3, kept records.** The request or title of a record that stays; a hit is that record's own distinctive value or id.
- **P4, removed-only wording.** Sentences of removed records with at least three content words no kept record holds. The query is the
  sentence's other words; the score is the share of those missing words that the result shows. At most 12 a persona. It
  stops a rule from passing by keeping values and dropping what was said about them.

Each probe set is drawn from what the variant under test removes, before either copy is queried. Persona is the unit of
resampling (10,000 paired resamples, fixed seed).

**Control:** the same removals with nothing carried. It must lose at least 5 points on P1 and on P4 on the development half.
Otherwise the probes cannot see loss and the test is void.

## Decision

1. On the development half, keep the variants whose loss is at most 1 point on each of P1 to P4, with the lower end of the 95%
   interval at -5 or better.
2. Among them, pick the largest average saving in used pages over the three families; ties go to the more cautious
   setting.
3. Score that one variant **once** on the confirmation half.
4. **Go** when used pages are at least 10% below no-Sleep on recurring and on W1-W4 and not above it on scale, and each of P1 to
   P4 changes by no worse than -2 points with the lower end of its interval at -5 or better. Otherwise no-go.

A probe set with fewer than 30 queries on the confirmation half is reported as unread, not as passed, and a go then needs the owner.

## Limits, known now

One model wrote every store, sessions are short and repetitive, and the personas' stores end at 18 sessions. Real projects
repeat less. Exact text in a tool result shows that a detail is findable, not that an agent uses it.

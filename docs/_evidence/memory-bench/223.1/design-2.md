# Second design: Sleep packs notes, and loses nothing (plan 223.1)

Registered 2026-12-26 after the development half of `design.md` gave no variant that held recall and met the size floor
(`grid-dev.json`), and **before any store of the confirmation half was opened**. The first design is closed as a no-go
and was never scored on the confirmation half. The halves, stores, families, size measure and D4 floor stay as registered there.

## Why the first design failed

- Folding with nothing lost saves too little: 16.9% (recurring), 3.1% (W1-W4), 0.1% (scale) at best, with no grace period at all. A
  grace of three sessions brings the average to about 1%.
- Folding that saves enough loses details. Most lost values are still in the surviving note, outside the window recall
  shows; two known answers were lost even by cautious rules.

## What takes the bytes

Read on the development half. A record's text is stored raw and again as search terms; scope ids, consent and source ids are
repeated inside each record; every association edge is stored twice with full names (10-20% of a store); and a long record leaves most of a
page unused.

## Rules

1. **Layout, for every store, with or without Sleep.** Scope ids and a second copy of the source ids are not repeated in a record; association
   edges are pairs of numbers with one name table; the full-text index keeps no copy of its input. Never credited to Sleep.
2. **Pack, by Sleep.** Every note's text is stored compressed (raw deflate) against a dictionary of up to 12,000 characters taken from the
   scope's own latest texts, and its stored search terms are dropped and worked out again when needed. A note that is written
   again is stored plain until the next sleep. No note is merged, shortened or deleted. No model call.
3. Nothing to choose: there are no knobs, so nothing is picked on the development half.

## Decision

- **Size, from a prototype, confirmation half, read once.** Used pages after a rewrite, the packed Sleep store against the paired no-Sleep store,
  **both in the new layout**: at least 10% smaller on recurring and on W1-W4, not larger on scale. Go or no-go for building it.
- **Recall, on the built product, both halves (Task 8).** The tool's answer to every P2 and P3 query and to one query per
  note must be **identical, character for character**, on the packed and the unpacked copy, and every exported record must be equal. One
  difference is a failure. No interval is needed.
- **Speed (Task 8):** median `memory.recall` on the largest scale stores at most 20% or 2 ms slower, whichever is larger.

## Seen before registering (development half)

Against no-Sleep, both in the new layout: recurring -33.8%, W1-W4 -12.4%, scale -12.0%. Layout alone: 11 to 16% on every
store.

## Limits

The stores are small, so fixed pages weigh much on W1-W4. Packing saves on text and terms; a store of very short notes gains less. Only
SQLite is packed: markdown files stay readable, and Postgres already compresses long values itself.

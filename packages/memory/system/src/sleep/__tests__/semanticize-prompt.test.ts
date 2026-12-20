/** Plan 221 Task 4: the `semanticize` job's prompt and reply parser. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { MAX_NOTES_PER_CLUSTER, MAX_SEMANTIC_NOTE_CHARS, parseSemanticNotes, semanticizePrompt } from "../semanticize-prompt.js";

const sizes = { episodes: 3, notes: 1 };
const reply = (notes: unknown) => `Here you go:\n${JSON.stringify({ notes })}`;

describe("semanticize prompt (plan 221 Task 4)", () => {
  it("prompt_labels_episodes_sessions_and_stored_notes", () => {
    const prompt = semanticizePrompt(
      {
        episodes: [
          { date: "2026-12-01", session: "S1", title: "First", text: "alpha  beta", files: ["a.ts"] },
          { date: "2026-12-02", session: "S2", title: "Second", text: "gamma" },
        ],
        notes: [{ kind: "fact", text: "alpha is beta" }],
      },
      3,
    );
    assert.match(prompt, /at least 3 episodes from at least 2 sessions/);
    assert.match(prompt, /E1 \(2026-12-01, session S1\): First\n {2}alpha beta\n {2}Files: a\.ts/);
    assert.match(prompt, /E2 \(2026-12-02, session S2\): Second/);
    assert.match(prompt, /Stored notes:\nN1 \(fact\): alpha is beta/);
  });

  it("parses_citations_kinds_keys_and_cues", () => {
    const [note] = parseSemanticNotes(
      reply([
        {
          kind: "decision",
          text: "  Use   pnpm  ",
          cites: ["E3", "e1", "N1", "E1"],
          key: "tooling.pm",
          cues: { entities: ["pnpm", 4, ""], questions: ["Which package manager?"], when: { from: "2026-12-01" }, stray: 1 },
        },
      ]),
      sizes,
    );
    assert.deepEqual(note, {
      kind: "decision",
      text: "Use pnpm",
      episodes: [0, 2],
      notes: [0],
      key: "tooling.pm",
      cues: { entities: ["pnpm"], questions: ["Which package manager?"], when: { from: "2026-12-01" } },
    });
  });

  it("drops_bad_entries_and_caps_the_count", () => {
    const good = { kind: "fact", text: "ok", cites: ["E1", "E2", "E3"] };
    const parsed = parseSemanticNotes(
      reply([
        { ...good, kind: "episode" },
        { ...good, kind: "procedure" },
        { ...good, text: "" },
        { ...good, text: "x".repeat(MAX_SEMANTIC_NOTE_CHARS + 1) },
        { ...good, cites: ["E4"] },
        { ...good, cites: ["N2"] },
        { ...good, cites: ["E1", "file.ts"] },
        { ...good, cites: "E1" },
        good,
        good,
        good,
      ]),
      sizes,
    );
    assert.equal(parsed.length, MAX_NOTES_PER_CLUSTER);
    assert.deepEqual(parseSemanticNotes(reply([]), sizes), []);
    assert.deepEqual(parseSemanticNotes("none", sizes), []);
    assert.deepEqual(parseSemanticNotes('{"notes": "E1"}', sizes), []);
  });
});

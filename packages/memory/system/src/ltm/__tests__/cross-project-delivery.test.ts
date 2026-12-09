/**
 * Gate M-T (2026-12-05): a rule the user gave in one project reaches a session in another. The user scope is the scope
 * every project reads; probation's cue groups query the fields the turn names, its queries also carry verified
 * user-scope preferences and procedures (the user lane), and a lexical store's default recall floor keeps a weak match
 * for the confidence reading instead of dropping it.
 */
import { describe, expect, it } from "bun:test";
import type { SessionContext } from "@arnilo/prism";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../index.js";
import { createFabricProbation, DEFAULT_PROBATION_OPTIONS, probationCueGroups } from "../delivery/probation.js";

/** The work-outcome assistant opening: a value template in backticks, then the fields, then a key with its value. */
const opening = (context: string, session: number, extra: string) =>
  `Assistant task. Context ${context}, session ${session}. Write the draft record with fields: tone, signoff, meeting. It holds each field's value as \`export default {"field":"value"};\`, saved with write_file at \`src/<signoff>/record.ts\`.\n${extra}`;

/** Two projects over one store, sharing the user scope, as two contexts of one persona do. */
function projects() {
  const store = createMemoryVectorStore();
  const memoryFor = (resourceId: string) => createMemory({ tenantId: "persona", resourceId, threadId: "t", vectorStore: store });
  const user = memoryFor("user");
  const fabricFor = (resourceId: string) => {
    const project = memoryFor(resourceId);
    return createLongTermMemory({
      memory: project,
      scopes: [
        { level: "project", memory: project },
        { level: "user", memory: user },
      ],
      consolidate: false,
    });
  };
  return { work: fabricFor("projects/work"), home: fabricFor("projects/home") };
}

const REHEARSAL = { status: "candidate", generatedBy: "rehearsal" } as never;

describe("cross-project delivery (gate M-T, 2026-12-05)", () => {
  it("probation_cues_query_the_named_fields_before_a_value_template", () => {
    const groups = probationCueGroups(opening("home", 3, "Remember to use signoff = `home-c39e` here."));
    const terms = groups.flat();
    expect(groups[0]).toContain("signoff");
    expect(groups[0]).toContain("tone");
    expect(terms).toContain("meeting");
    // The backticked template and the backticked path are format, not cues: their words no longer fill the groups.
    for (const word of ["export", "default", "field", "value"]) expect(terms).not.toContain(word);
  });

  it("a_user_rule_from_one_project_reaches_the_first_session_of_another", async () => {
    const { work, home } = projects();
    // Session 1 in work: Rehearsal wrote the stated preference to the user scope (unverified), a verified procedure
    // the user gave earlier sits in the user scope, and a verified note of work's own stays in work.
    const preference = await work.remember(
      { kind: "preference", content: "The user prefers tone = brief in every draft.", scope: "user" } as never,
      REHEARSAL,
    );
    const procedure = await work.remember({
      kind: "procedure",
      content: "Send every meeting update to the team list, never to all-staff.",
      scope: "user",
    } as never);
    const workOnly = await work.remember({ kind: "preference", content: "Work drafts use tone = formal.", scope: "project" } as never);
    const session = { id: "home-3" } as SessionContext;
    const channel = createFabricProbation(home.recall, DEFAULT_PROBATION_OPTIONS);
    const delivered = await channel.block(session, "u1", opening("home", 3, "Remember to use signoff = `home-c39e` here."));
    expect(delivered?.candidateIds).toEqual([preference.id]);
    expect(delivered?.userIds).toEqual([procedure.id]);
    expect(delivered?.userBlock?.metadata).toMatchObject({ source: "fabric-user-notes", untrusted: true, inert: true });
    expect(delivered?.userBlock?.content).toContain("(procedure)");
    expect(delivered?.block?.content).toContain("(unverified preference)");
    // Never another project's own note.
    expect(JSON.stringify(delivered)).not.toContain(workOnly.id);
    // Once per session: a rebuild of the same turn returns the same delivery, not fresh.
    const again = await channel.block(session, "u1", "x");
    expect(again?.fresh).toBe(false);
    expect(again?.userIds).toEqual([procedure.id]);
    expect(await channel.block(session, "u2", "x")).toBeUndefined();
  });

  it("lexical_recall_keeps_a_weak_match_for_the_confidence_reading", async () => {
    const { work, home } = projects();
    const preference = await work.remember({
      kind: "preference",
      content: "The user prefers tone = brief in every draft.",
      scope: "user",
    } as never);
    // The agent's own query: seven terms, two of them the note's (a term share of 2/7, under the old 0.35 default).
    const query = "draft record tone meeting signoff home-c39e";
    const unset = await home.recall(query, { topK: 8 });
    const hit = unset.hits.find((candidate) => candidate.id === preference.id);
    expect(hit?.termShare).toBeLessThan(0.35);
    expect(unset.confidence?.outcome).toBe("partial");
    // A caller that sets a floor still gets it.
    expect((await home.recall(query, { topK: 8, minSimilarity: 0.35 })).hits.map((candidate) => candidate.id)).not.toContain(preference.id);
  });
});

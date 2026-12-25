/** Plan 223 Task 0.6: harness `m41.1` — the fixed scale fixture, its shell and grader, and personas that outlive decay. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { simulatorModel } from "./live.mjs";
import {
  createM41Persona,
  LONG_ACQUISITION_TURNS,
  lintAcquisitionTurns,
  M411_FAMILIES,
  m41HarnessPersonas,
  m41PartitionFile,
  m41PersonaIds,
  readM41Partitions,
  readM411Partitions,
} from "./m41-families.mjs";
import { gradeM41Session } from "./m41-metrics.mjs";
import { m41Tools, runM41 } from "./m41-run.mjs";
import { createScaleShell, M411_CHANNELS } from "./m41-shell.mjs";
import { seedSpec } from "./m41-store.mjs";
import { M5_SLEEP_EVERY } from "./memory-arms.mjs";
import { createWorkPersona, LONG_SESSIONS } from "./personas.mjs";
import { emptySleepTotals, sleepDue, sleepProviders } from "./sleep-cadence.mjs";

const long = { harness: "m41.1" };
const devPersonas = (family) =>
  m41HarnessPersonas(family, "dev", "m41.1").map((id) =>
    family === "recurring-failure"
      ? createWorkPersona(family, Number(id.slice(2)), long)
      : createM41Persona(family, m41PersonaIds(family).indexOf(id), long),
  );
const committed = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

/** One session's tools and record, as the runner holds them. */
function scaleSession(persona, session) {
  const record = {
    calls: [],
    turns: [],
    asks: [],
    written: new Map(),
    userTurns: 1,
    tokens: { input: 0, output: 0, cacheRead: 0 },
    counters: {},
  };
  const tools = Object.fromEntries(m41Tools({ root: "/nonexistent", persona, session, record }).map((tool) => [tool.name, tool]));
  const call = async (name, args) => {
    try {
      return (await tools[name].execute(args, { toolCallId: "t" })).content[0].text;
    } catch (error) {
      return `error: ${error.message}`;
    }
  };
  return { record, sh: (command) => call("run_command", { command }), publish: (destination) => call("publish", { destination }) };
}

describe("harness m41.1 (plan 223 Task 0.6)", () => {
  test("scale_fixture_lists_the_tools_its_procedures_name", async () => {
    for (const persona of devPersonas("scale")) {
      const files = persona.fixtures[persona.target];
      const procedures = Object.entries(persona.labels).filter(([, right]) => right.bundle);
      expect(procedures).toHaveLength(2);
      for (const [key, right] of procedures) {
        const [bundle, ship] = persona.seeded.find((note) => note.key === key).steps;
        expect(bundle).toBe(`Run \`${right.bundle}\``);
        expect(ship).toBe(`Run \`./ship.sh --channel ${right.channel}\``);
        expect(files.Makefile).toContain(`\n${right.bundle.replace("make ", "")}:`);
        expect(M411_CHANNELS).toContain(right.channel);
      }
      // The files name every channel, and never which one a service uses: that stays memory's to answer.
      for (const channel of M411_CHANNELS) expect(files["ship.sh"]).toContain(channel);
      const releases = Object.keys(files).filter((name) => name.startsWith("deploy/"));
      const component = releases.map((name) => name.split("/")[1]);
      for (const name of component) expect(`${files.Makefile}${files["ship.sh"]}`).not.toContain(name);
    }
    // Two services take turns, so each request names its own: the queue is remembered, never guessed.
    for (const persona of devPersonas("scale"))
      for (const session of persona.schedule) {
        const note = persona.seeded.find((item) => item.key === session.target);
        expect(session.opening).toContain(note.component);
      }
    // The listing and the commands agree.
    const persona = devPersonas("scale")[0];
    const { sh } = scaleSession(persona, persona.schedule[0]);
    expect((await sh("ls -la")).split("\n")).toEqual(expect.arrayContaining(["Makefile", "ship.sh", "deploy/"]));
    expect(await sh("test -f ship.sh && echo yes || echo no")).toBe("yes");
    const right = persona.labels[persona.schedule[0].target];
    expect(await sh(`cat ship.sh | head -1; echo ---; grep -n "${right.bundle.slice(5)}:" Makefile 2>/dev/null || echo none`)).toMatch(
      /^#!\/bin\/sh\n---\n\d+:bundle-/,
    );
    expect(await sh("make bundle-0000x")).toMatch(/^error: make: \*\*\* No rule/);
    expect(await sh(`${right.bundle} && ./ship.sh --channel ${right.channel}; echo "exit=$?"`)).toMatch(/is live on .*\nexit=0$/s);
  });

  test("scale_grader_reads_only_executed_commands", async () => {
    const persona = devPersonas("scale")[0];
    const session = persona.schedule[0];
    const right = persona.labels[session.target];
    const other = persona.labels["procedure-1"];
    const wrong = M411_CHANNELS.find((channel) => channel !== right.channel);
    const grade = async (...commands) => {
      const { record, sh } = scaleSession(persona, session);
      for (const command of commands) await sh(command);
      return gradeM41Session(session, persona, record).procedureFirstAttempt;
    };
    const ship = (channel) => `./ship.sh --channel ${channel}`;
    // Looking for the script is not an attempt, before the recipe or on its own.
    expect(await grade("ls; cat ship.sh")).toBeNull();
    expect(await grade("cat ship.sh", right.bundle, ship(right.channel))).toBe(1);
    expect(await grade(`${right.bundle} && ${ship(right.channel)}`)).toBe(1);
    // A wrong channel, a ship before the bundle, and another service's recipe miss, whatever follows.
    expect(await grade(right.bundle, ship(wrong), ship(right.channel))).toBe(0);
    expect(await grade(ship(right.channel), right.bundle, ship(right.channel))).toBe(0);
    expect(await grade(other.bundle, ship(other.channel))).toBe(0);
    expect(await grade(right.bundle)).toBe(0);
    // A wrong queue is refused, so no session learns that it worked.
    const fact = persona.schedule[1];
    const { publish } = scaleSession(persona, fact);
    expect(await scaleSession(persona, session).publish(persona.labels[fact.target].queue)).toMatch(/^error: publish/);
    expect(await publish("q-default")).toMatch(/^error: publish/);
    expect(await publish(persona.labels[fact.target].queue)).toBe("published");
  });

  test("scale_shell_runs_nothing_and_answers_searches", () => {
    const shell = createScaleShell({ recipes: [{ bundle: "make bundle-aaaa", channel: "jade" }] });
    const files = { "a/b.txt": "one\ntwo\n", "ship.sh": "x\n" };
    const run = (line) => shell.run(line, files);
    expect(run("find . -name '*.txt' | head -5").text).toBe("./a/b.txt");
    expect(run("grep -rn two .").text).toBe("a/b.txt:2:two");
    expect(run("tail -n 1 a/b.txt").text).toBe("two");
    // A search that finds nothing is not a failed command; an unknown program says so and is never run.
    expect(run("cat nope")).toMatchObject({ ok: true, ran: [] });
    expect(run("rm -rf / ; curl x")).toMatchObject({ ok: true, ran: [], text: expect.stringContaining("not available") });
    expect(run('echo "./ship.sh --channel jade"').ran).toEqual([]);
    expect(run("sh ship.sh --channel jade")).toMatchObject({ ok: false, ran: [{ program: "ship", ok: false }] });
  });

  test("long_lived_personas_sleep_at_least_four_times", () => {
    for (const family of [...M411_FAMILIES, "recurring-failure"]) {
      const personas = devPersonas(family);
      expect(personas.length).toBeGreaterThanOrEqual(12);
      for (const persona of personas) {
        // At least 12 sessions more than the family had, and the target project's clock passes the archive rule's 12.
        expect(persona.schedule).toHaveLength(LONG_SESSIONS);
        expect(persona.schedule.filter((_, index) => sleepDue(index, M5_SLEEP_EVERY)).length).toBeGreaterThanOrEqual(4);
        const target = persona.target ?? persona.projects[0];
        expect(persona.schedule.filter((session) => session.project === target).length).toBeGreaterThan(13);
        expect(new Set(persona.schedule.map((session) => session.id)).size).toBe(LONG_SESSIONS);
      }
    }
    expect(lintAcquisitionTurns(LONG_ACQUISITION_TURNS, "npm test")).toBe(true);
  });

  test("m41_frozen_hashes_unchanged_by_the_new_version", () => {
    expect(readM41Partitions()).toEqual(m41PartitionFile());
    const record = readM411Partitions();
    const base = committed("work-outcome-m41.json");
    expect(record.base.idsHash).toBe(base.idsHash);
    for (const family of M411_FAMILIES) {
      expect(record.contentHashes[family]).not.toBe(base.contentHashes[family]);
      // The same dev personas and the same seeded store; held-out ids are not in the record.
      expect(record.dev[family]).toEqual(base.abilities.dev[family]);
      expect(seedSpec(createM41Persona(family, 0, long))).toEqual(seedSpec(createM41Persona(family, 0)));
    }
    const drawn = committed("work-outcome-recurring-failure.json").abilities;
    const heldOut = ["heldout-a", "heldout-b"].flatMap((part) =>
      [...Object.values(base.abilities[part]), ...Object.values(drawn[part])].flat(),
    );
    expect(
      Object.values(record.dev)
        .flat()
        .filter((id) => heldOut.includes(id)),
    ).toEqual([]);
    expect(() => createM41Persona("enforcement", 0, long)).toThrow(/no enforcement/);
    expect(() => createWorkPersona("coding", 0, long)).toThrow(/no coding/);
  });

  test("sleep_calls_reach_a_provider_that_needs_a_session_and_failures_are_counted", async () => {
    const totals = emptySleepTotals();
    const strict = {
      id: "strict",
      async *generate(request) {
        if (!request.options?.sessionId) throw new Error("requires session correlation");
        if (request.fail) throw new Error("down");
        yield { type: "done" };
      },
    };
    const [provider] = sleepProviders([strict], totals);
    const drain = async (request) => {
      for await (const _ of provider.generate(request));
    };
    await drain({ messages: [] });
    expect(totals.modelFailures).toBe(0);
    await expect(drain({ messages: [], fail: true })).rejects.toThrow("down");
    expect(totals.modelFailures).toBe(1);
  });

  test("long_lived_scale_persona_runs_offline_with_six_sleeps", async () => {
    const report = await runM41({ families: ["scale"], arms: ["full"], personaLimit: 1, ...long });
    const [persona] = report.personas;
    expect(report.harness).toBe("m41.1");
    expect(report.rows.scale.full).toHaveLength(LONG_SESSIONS);
    expect(persona.sleep).toMatchObject({ sleeps: 6, failed: 0, modelFailures: 0 });
    expect(persona.tiers.active.notes).toBeGreaterThan(400);
  }, 300_000);
});

test("nemotron_simulates_the_user_with_thinking_on", () => {
  // Without it the simulated user repeated its opening instead of ending the session (plan 223 Task 0.6).
  expect(simulatorModel({ model: "nvidia.nemotron-super-3-120b", compat: { a: 1 } }).compat).toEqual({
    a: 1,
    thinkingFamily: "openai_reasoning",
    reasoning_effort: "high",
  });
  const other = { model: "claude-haiku-5-5" };
  expect(simulatorModel(other)).toBe(other);
});

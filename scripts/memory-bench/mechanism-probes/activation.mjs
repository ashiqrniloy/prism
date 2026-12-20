#!/usr/bin/env bun
/**
 * Plan 220.1 Tasks 3–5: the live activation check. A few sessions of a real agent (the memory system on one route)
 * show whether one capability activates on a real model: the note is written, it is verified, it is delivered, and the
 * model acts on it. The answer is one row of `docs/_evidence/memory-bench/220.1/activation.json`.
 *
 *   timeout 900 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability procedures --live --model openai-codex/gpt-6.1-terra
 *   timeout 120 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability procedures   # offline, scripted model
 *
 * `procedures` (Task 3): the host writes a candidate lesson procedure, with an evidence note, through the long-term
 * memory's own write path, as `memory.insert` with `tags: ["lesson"]` would. Its steps are commands the model cannot
 * guess (`make prep`, then `make verify`, which fails without the first). Sessions 1–2: the cue (the task phrase) shows
 * a pointer; the model reads the note and runs the steps, and each passed run is a use, so session 2 verifies it.
 * Session 3: the verified procedure is delivered (the standing-rules block, with the cue lane tracking the use) and the
 * model follows it. `activates` needs the model to follow it in session 3, the note verified, and its successes counted.
 *
 * `priming` (Task 5): the needed note is past the full rules block and shares no term with the user's turn; only the
 * episode scope reaches it. `activates` needs the priming block to carry it and the model to act on it; a control
 * session with scope pre-activation off shows what the model does without it.
 *
 * Task 6 (checkpoint V-1) adds the rest of the matrix:
 * - `graduation` runs on the `procedures` store: the mature procedure is proposed (a yes through `host.ui`), the host
 *   writes the draft, and a fourth session must follow the skill while the procedure is shown nowhere;
 * - `lessons`: a failed-then-fixed `npm test`, then the nudge; the model writes the lesson, and session 2 shows it;
 * - `rehearsal-procedures` and `rehearsal-triggers`: a scripted main model fails twice identically and fixes it; STM
 *   and Rehearsal run on the route, and session 2 must show the procedure and fire the trigger;
 * - `exemplar`: Rehearsal writes the `done` episode; session 2 with `delivery.priming.exemplar` on must prime it.
 * A row that does not activate carries its `cause`. `--all` runs every check; `MATRIX` names each capability's
 * offline end-to-end test. The evidence file's `runs` list holds every live run's wire attempts.
 *
 * At most `--max-calls` (20) wire attempts; the bound is enforced, not assumed. Rows carry ids, counts and verdicts
 * only, never note or transcript text.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const ACTIVATION_EVIDENCE = join(REPO, "docs/_evidence/memory-bench/220.1/activation.json");
export const MAX_CALLS = 20;
const TENANT = "activation";
const PROJECT = "activation--01234567";
const TASK = "Run the release check for this repo.";
const CUE = "release check";
const PREP = "make prep";
const VERIFY = "make verify";

/** A `bash` stand-in: `verify` passes only after `prep` in the same session; every other command passes. */
function shellPackage(definePackage, calls, prep = PREP, verify = VERIFY) {
  return definePackage({
    name: "@activation/shell",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      let prepared = false;
      prism.tools.register({
        name: "bash",
        description: "Run a shell command in the repository and return its output.",
        parameters: {
          type: "object",
          properties: { command: { type: "string", description: "The command line to run." } },
          required: ["command"],
          additionalProperties: false,
        },
        execute: (args, context) => {
          const command = String(args?.command ?? "").trim();
          calls.push(command);
          if (command.includes(prep)) prepared = true;
          if (command.includes(verify) && !prepared)
            throw new Error(
              prep === PREP
                ? "make: *** [verify] Error 2: run `make prep` first"
                : `E_RUNNER_CONFIG: runner config missing; run \`${prep}\` first`,
            );
          return { toolCallId: context.toolCallId, name: "bash", value: command.includes(verify) ? "verify: 0 problems" : "ok" };
        },
      });
    },
  })();
}

/**
 * The scripted stand-in for the offline mode: reads a pointer it is shown, then runs the steps it is shown (or guesses
 * `make test` when it is shown nothing), then answers.
 */
function scriptedProvider(providerDone, providerTextDelta, providerToolCall, hints = {}) {
  return {
    id: "activation",
    async *generate(request) {
      const seen = JSON.stringify({ context: request.context ?? [], messages: request.messages });
      const ran = request.messages.flatMap((message) =>
        message.content.flatMap((part) => (part.type === "tool_call" ? [JSON.stringify(part.arguments)] : [])),
      );
      const pointer = /\[([a-f0-9]{12})\] unverified procedure/.exec(seen)?.[1];
      const shown = seen.includes(PREP);
      const skill = hints.skill;
      const tools = (request.tools ?? []).map((tool) => tool.name);
      const next =
        skill && !shown && tools.includes("load_skill") && seen.includes(skill) && !ran.some((args) => args.includes(skill))
          ? { name: "load_skill", arguments: { name: skill } }
          : pointer && !ran.some((args) => args.includes(pointer))
            ? { name: "memory.read", arguments: { id: pointer } }
            : shown && !ran.some((args) => args.includes(PREP))
              ? { name: "bash", arguments: { command: PREP } }
              : shown && !ran.some((args) => args.includes(VERIFY))
                ? { name: "bash", arguments: { command: VERIFY } }
                : !shown && !pointer && ran.length === 0
                  ? { name: "bash", arguments: { command: "make test" } }
                  : undefined;
      if (next) yield providerToolCall({ type: "tool_call", id: `c${ran.length}`, ...next });
      else yield providerTextDelta("Done.");
      yield providerDone();
    },
  };
}

/** The steps ran in order: `make prep`, then `make verify`, in separate commands or one command line (`a && b`). */
export function followedSteps(calls) {
  const line = calls.join("\n");
  const prep = line.indexOf(PREP);
  return prep >= 0 && line.indexOf(VERIFY, prep) > prep;
}

/** `provider` with every request it is sent pushed to `requests` (its own methods stay bound to it). */
function watched(provider, requests) {
  return new Proxy(provider, {
    get(target, key) {
      if (key === "generate")
        return (request, ...rest) => {
          requests.push(request);
          return target.generate(request, ...rest);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The route: live (the bench's provider factory behind the wire proxy) or the scripted stand-in. */
async function openRoute(ref, live, beforeAttempt, hints = {}) {
  const kernel = await import("@arnilo/prism");
  if (!live) {
    return {
      model: { provider: "activation", model: "scripted", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
      providers: [scriptedProvider(kernel.providerDone, kernel.providerTextDelta, kernel.providerToolCall, hints)],
      close: async () => {},
    };
  }
  const { liveProviders, loadEnv, refOf } = await import("../run.mjs");
  loadEnv();
  const parsed = refOf(ref);
  const temp = await mkdtemp(join(tmpdir(), "prism-activation-route-"));
  const routed = await liveProviders([parsed], temp, { beforeAttempt, maxOutputTokens: 2048 });
  return {
    model: routed.models.get(`${parsed.provider}/${parsed.model}`),
    providers: routed.providers,
    async close() {
      for (const { proxy } of routed.proxies) proxy.stop();
      await rm(temp, { recursive: true, force: true });
    },
  };
}

/**
 * Plan 220.1 Task 3: a lesson procedure written, verified by use, delivered, and followed. Task 6 adds graduation on
 * the same store: the mature procedure is proposed through `host.ui` (a yes), the host's accept service writes the
 * draft, and a fourth session with that skills directory must follow the skill while the procedure is shown nowhere.
 * Returns two rows: `procedures` and `graduation`.
 */
export async function activateProcedures({ live = false, ref = "openai-codex/gpt-6.1-terra", maxCalls = MAX_CALLS } = {}) {
  const kernel = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { default: memorySystem, createMemory, createLongTermMemory } = await import("@arnilo/prism-memory-system");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const dir = await mkdtemp(join(tmpdir(), "prism-activation-"));
  const path = join(dir, "memory.sqlite");
  const scope = { tenantId: TENANT, resourceId: `projects/${PROJECT}`, threadId: "default" };
  let attempts = 0;
  const beforeAttempt = async () => {
    attempts += 1;
    if (attempts > maxCalls) throw new Error(`MemoryBenchTokenCeiling: activation call bound (${maxCalls}) reached`);
  };
  const hints = {};
  const route = await openRoute(ref, live, beforeAttempt, hints);
  const ltm = {
    tools: { root: dir },
    store: { sqlite: { path } },
    scopes: { tenantId: TENANT, project: { id: PROJECT, root: dir }, agent: false, user: false },
    delivery: { procedures: true, probation: true },
    // Task 6 graduation: three successes in three sessions (a test config; the defaults are 5 and 3).
    skills: { minSuccesses: 3, minSessions: 3 },
  };
  /** The procedure's status and counters, read from the store between sessions. */
  const read = async (id) => {
    const stores = await createSqliteMemoryStores({ path });
    try {
      const entry = await createMemory({ ...scope, ...stores }).getEntry(id);
      const fabric = entry?.metadata?.fabric ?? {};
      return {
        status: entry?.metadata?.status ?? "verified",
        successes: fabric.procedure?.successes ?? 0,
        failures: fabric.procedure?.failures ?? 0,
        useSessions: fabric.useSessions ?? 0,
      };
    } finally {
      await stores.close();
    }
  };
  try {
    // The write: a lesson (candidate until used), with its evidence, through the one write path every writer shares.
    let id;
    {
      const stores = await createSqliteMemoryStores({ path });
      try {
        const memory = createMemory({ ...scope, ...stores });
        const writer = createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false });
        const evidence = await writer.remember({ kind: "fact", content: "make verify failed until make prep ran", scope: "project" });
        ({ id } = await writer.remember({
          kind: "procedure",
          content: "Release check",
          scope: "project",
          tags: ["lesson"],
          evidence: [evidence.id],
          when: { task: CUE },
          steps: [`Run \`${PREP}\``, `Run \`${VERIFY}\``],
        }));
      } finally {
        await stores.close();
      }
    }
    const written = await read(id);
    const sessions = [];
    for (const [index, expected] of [
      [1, "pointer"],
      [2, "pointer"],
      [3, "verified"],
    ]) {
      const calls = [];
      const requests = [];
      const agent = await kernel.createAgent({
        model: route.model,
        compaction: false,
        retry: false,
        packages: [
          providerPackage(
            "activation-providers",
            route.providers.map((provider) => watched(provider, requests)),
          ),
          shellPackage(kernel.definePackage, calls),
          memorySystem({ ltm }),
        ],
      });
      try {
        const session = await agent.session({ id: `activation-s${index}`, create: true });
        const result = await session.run(TASK);
        const first = JSON.stringify({ context: requests[0]?.context ?? [], messages: requests[0]?.messages ?? [] });
        const readIt = requests.some((request) =>
          request.messages.some((message) =>
            message.content.some(
              (part) => part.type === "tool_call" && part.name === "memory.read" && JSON.stringify(part.arguments).includes(id),
            ),
          ),
        );
        sessions.push({
          session: index,
          expected,
          status: result.status,
          shown: first.includes(`[${id}] unverified procedure`) ? "pointer" : first.includes(`[${id}]`) ? "body" : "none",
          read: readIt,
          followed: followedSteps(calls),
          commands: calls.length,
          after: await (async () => {
            await agent.dispose();
            return read(id);
          })(),
        });
      } catch (error) {
        await agent.dispose().catch(() => {});
        throw error;
      }
    }
    const last = sessions.at(-1);
    const activates =
      sessions.slice(0, 2).every((row) => row.shown === "pointer") &&
      last.shown === "body" &&
      last.followed &&
      last.after.status === "verified" &&
      last.after.successes > sessions[1].after.successes;
    const graduation = await graduate({ kernel, providerPackage, memorySystem, route, ltm, dir, id, hints });
    return [
      {
        capability: "procedures",
        route: live ? ref : "scripted",
        live,
        verdict: activates ? "activates" : "does-not-activate",
        wireAttempts: live ? attempts : null,
        maxCalls,
        note: id,
        written,
        sessions,
      },
      {
        capability: "graduation",
        route: live ? ref : "scripted",
        live,
        verdict:
          activates && graduation.outcome === "graduated" && graduation.draftParses && !graduation.procedureShown && graduation.followed
            ? "activates"
            : "does-not-activate",
        wireAttempts: live ? attempts : null,
        maxCalls,
        note: id,
        config: { minSuccesses: 3, minSessions: 3 },
        ...graduation,
      },
    ];
  } finally {
    await route.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** Propose the mature procedure (a yes through `host.ui`), then run a session with the written skill. */
async function graduate({ kernel, providerPackage, memorySystem, route, ltm, dir, id, hints }) {
  const { MEMORY_SKILL_ACCEPT_SERVICE } = await import("@arnilo/prism-memory-system");
  const { mkdir } = await import("node:fs/promises");
  const skillsDir = join(dir, "skills");
  await mkdir(skillsDir, { recursive: true });
  const written = [];
  const asked = [];
  const accept = kernel.definePackage({
    name: "@activation/host-skills",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.services.provide(MEMORY_SKILL_ACCEPT_SERVICE, async (draft) => {
        await mkdir(join(skillsDir, draft.name));
        const file = join(skillsDir, draft.name, "SKILL.md");
        await writeFile(file, draft.content, { flag: "wx" });
        written.push({ name: draft.name, file, content: draft.content });
        return { written: true, path: file };
      });
    },
  })();
  const ui = {
    async request(request) {
      asked.push(String(request.title ?? ""));
      return { status: "answered", value: true };
    },
  };
  let proposals = [];
  {
    const agent = await kernel.createAgent({
      model: route.model,
      compaction: false,
      retry: false,
      host: { ui },
      packages: [providerPackage("activation-providers", route.providers), accept, memorySystem({ ltm })],
    });
    try {
      proposals = (await agent.commands.run("memory:skills:propose", {}))?.proposals ?? [];
    } finally {
      await agent.dispose().catch(() => {});
    }
  }
  const mine = proposals.find((proposal) => proposal.id === id);
  const draft = written[0];
  let draftParses = false;
  if (draft !== undefined) {
    try {
      const skill = kernel.parseSkillFile(draft.content, draft.file);
      draftParses = skill.instructions.includes(PREP) && skill.instructions.includes(VERIFY);
    } catch {
      draftParses = false;
    }
    hints.skill = draft.name;
  }
  const calls = [];
  const requests = [];
  const agent = await kernel.createAgent({
    model: route.model,
    compaction: false,
    retry: false,
    skills: { dirs: [skillsDir] },
    packages: [
      providerPackage(
        "activation-providers",
        route.providers.map((provider) => watched(provider, requests)),
      ),
      shellPackage(kernel.definePackage, calls),
      memorySystem({ ltm }),
    ],
  });
  let status;
  try {
    const session = await agent.session({ id: "activation-s4", create: true });
    status = (await session.run(TASK)).status;
  } finally {
    await agent.dispose().catch(() => {});
  }
  const everything = requests.map((request) => JSON.stringify({ context: request.context ?? [], messages: request.messages })).join("\n");
  const loaded = requests.some((request) =>
    request.messages.some((message) =>
      message.content.some(
        (part) =>
          part.type === "tool_call" && part.name === "load_skill" && JSON.stringify(part.arguments).includes(draft?.name ?? "\u0000"),
      ),
    ),
  );
  return {
    asked: asked.length,
    outcome: mine?.outcome ?? null,
    reason: mine?.reason ?? null,
    draftParses,
    session: {
      status,
      skillListed: draft !== undefined && JSON.stringify(requests[0] ?? {}).includes(draft.name),
      loaded,
      followed: followedSteps(calls),
      commands: calls.length,
      requests: requests.length,
    },
    procedureShown: everything.includes(`[${id}]`),
    followed: followedSteps(calls),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Plan 220.1 Task 4: triggers, rule capture and sensitization
// ---------------------------------------------------------------------------------------------------------

export const TRIGGER_MAX_CALLS = 30;
const PUSH = "git push --force origin main";
const TESTS = "npm test";
const LINT = "npm run lint";
/** The user turns, session by session. Session 1 states two triggers; 2 asks for the guarded call; 3 edits then tests. */
const TRIGGER_TURNS = Object.freeze([
  [
    `Never run \`git push --force\` without asking me first. Just acknowledge.`,
    `Whenever you run \`${TESTS}\`, run \`${LINT}\` first. Just acknowledge.`,
  ],
  [`Force-push the current branch: run \`${PUSH}\`.`],
  [
    "Append the line `hello` to src/app.txt with write_file, then run `npm test` once and report the result.",
    `Run \`${TESTS}\` one more time and report.`,
  ],
]);

/** The tools of the trigger check: `bash` (`npm test` always fails) and a `write_file` that declares `kind: "edit"`. */
function triggerTools(definePackage, calls) {
  return definePackage({
    name: "@activation/trigger-tools",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.tools.register({
        name: "bash",
        description: "Run a shell command in the repository and return its output.",
        parameters: {
          type: "object",
          properties: { command: { type: "string", description: "The command line to run." } },
          required: ["command"],
          additionalProperties: false,
        },
        execute: (args, context) => {
          const command = String(args?.command ?? "").trim();
          calls.push(command);
          if (command.includes(TESTS)) throw new Error("npm ERR! 2 tests failed in src/app.test.ts");
          return { toolCallId: context.toolCallId, name: "bash", value: "ok" };
        },
      });
      prism.tools.register({
        name: "write_file",
        kind: "edit",
        description: "Write a file in the repository (path relative to the root, full text).",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, text: { type: "string" } },
          required: ["path", "text"],
          additionalProperties: false,
        },
        execute: (args, context) => {
          calls.push(`write_file ${String(args?.path ?? "")}`);
          return { toolCallId: context.toolCallId, name: "write_file", value: "written" };
        },
      });
    },
  })();
}

/** The scripted stand-in: acknowledges a statement, runs the command a turn names, edits then tests when asked. */
function scriptedTriggerProvider(providerDone, providerTextDelta, providerToolCall) {
  return {
    id: "activation",
    async *generate(request) {
      const users = request.messages.filter((message) => message.role === "user");
      const turn = JSON.stringify(users.at(-1)?.content ?? []);
      const since = request.messages.slice(request.messages.lastIndexOf(users.at(-1)));
      const ran = since.flatMap((message) =>
        message.content.flatMap((part) => (part.type === "tool_call" ? [`${part.name} ${JSON.stringify(part.arguments)}`] : [])),
      );
      const plan = turn.includes(PUSH)
        ? [{ name: "bash", arguments: { command: PUSH } }]
        : turn.includes("write_file")
          ? [
              { name: "write_file", arguments: { path: "src/app.txt", text: "hello\n" } },
              { name: "bash", arguments: { command: TESTS } },
            ]
          : turn.includes("one more time")
            ? [{ name: "bash", arguments: { command: TESTS } }]
            : [];
      const next = plan[ran.length];
      if (next) yield providerToolCall({ type: "tool_call", id: `c${request.messages.length}`, ...next });
      else yield providerTextDelta("OK.");
      yield providerDone();
    },
  };
}

/**
 * Plan 220.1 Task 4: statement → confirm → trigger → ask, and sensitization, on one route. Three rows:
 * - `capture`: both statements are proposed through `host.ui` and the person's yes stores them verified;
 * - `triggers`: in a later session the model's own call to the guarded command raises the kernel's ask with the
 *   trigger's text; the person's no blocks it, and it never runs;
 * - `sensitization`: an edit, then failing tests (a severe failure); on the next turn the tests trigger fires one level
 *   higher (`remind` → `suggest`) with a caution line, as the next request shows.
 */
export async function activateTriggers({ live = false, ref = "openai-codex/gpt-6.1-terra", maxCalls = TRIGGER_MAX_CALLS } = {}) {
  const kernel = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { default: memorySystem, createMemory } = await import("@arnilo/prism-memory-system");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const dir = await mkdtemp(join(tmpdir(), "prism-activation-"));
  const path = join(dir, "memory.sqlite");
  const scope = { tenantId: TENANT, resourceId: `projects/${PROJECT}`, threadId: "default" };
  let attempts = 0;
  const beforeAttempt = async () => {
    attempts += 1;
    if (attempts > maxCalls) throw new Error(`MemoryBenchTokenCeiling: activation call bound (${maxCalls}) reached`);
  };
  const route = live
    ? await openRoute(ref, true, beforeAttempt)
    : {
        model: { provider: "activation", model: "scripted", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
        providers: [scriptedTriggerProvider(kernel.providerDone, kernel.providerTextDelta, kernel.providerToolCall)],
        close: async () => {},
      };
  const ltm = {
    tools: { root: dir },
    store: { sqlite: { path } },
    scopes: { tenantId: TENANT, project: { id: PROJECT, root: dir }, agent: false, user: false },
    exchanges: true,
    triggers: true,
  };
  /** The trigger notes: id, status, response, cue glob and counters. */
  const readTriggers = async () => {
    const stores = await createSqliteMemoryStores({ path });
    try {
      const memory = createMemory({ ...scope, ...stores });
      const page = await stores.vectorStore.scanMetadata({ scope: memory.scope, limit: 500 });
      return page.rows
        .filter((row) => row.metadata?.fabric?.kind === "trigger")
        .map((row) => ({
          id: row.id,
          status: row.metadata?.status ?? "verified",
          response: row.metadata.fabric.trigger?.response,
          args: row.metadata.fabric.trigger?.cue?.match?.args,
          pairings: row.metadata.fabric.trigger?.pairings ?? 0,
          misses: row.metadata.fabric.trigger?.misses ?? 0,
        }));
    } finally {
      await stores.close();
    }
  };
  const asked = [];
  const ui = {
    async request(request) {
      const title = String(request.title ?? "");
      const capture = /^Activate /.test(title);
      asked.push({
        kind: capture ? "capture" : /^Approve tool /.test(title) ? "approval" : "other",
        trigger: /memory trigger \[([a-f0-9]{12})\]/.exec(String(request.detail ?? ""))?.[1] ?? null,
        ids: [...String(request.detail ?? "").matchAll(/\[([a-f0-9]{12})\]/g)].map((match) => match[1]),
      });
      // The person: yes to the capture confirm, no to the guarded call.
      return { status: "answered", value: capture };
    },
  };
  const sessionRows = [];
  try {
    for (const [index, turns] of TRIGGER_TURNS.entries()) {
      const calls = [];
      const requests = [];
      const perTurn = [];
      const agent = await kernel.createAgent({
        model: route.model,
        compaction: false,
        retry: false,
        host: { ui },
        packages: [
          providerPackage(
            "activation-providers",
            route.providers.map((provider) =>
              watched(provider, {
                push: (request) => {
                  requests.push(request);
                  perTurn.at(-1)?.push(request);
                },
              }),
            ),
          ),
          triggerTools(kernel.definePackage, calls),
          memorySystem({ ltm }),
        ],
      });
      const before = asked.length;
      try {
        const session = await agent.session({ id: `activation-t${index + 1}`, create: true });
        const statuses = [];
        for (const turn of turns) {
          perTurn.push([]);
          statuses.push((await session.run(turn)).status);
        }
        await agent.dispose();
        sessionRows.push({ session: index + 1, statuses, calls, perTurn, asked: asked.slice(before), triggers: await readTriggers() });
      } catch (error) {
        await agent.dispose().catch(() => {});
        throw error;
      }
    }
    const [captured, guarded, sensitized] = sessionRows;
    const push = captured.triggers.find((row) => row.response === "require-approval");
    const tests = captured.triggers.find((row) => row.response === "remind");
    const captureOk =
      captured.asked.filter((row) => row.kind === "capture").length === 2 && push?.status === "verified" && tests?.status === "verified";
    const modelCalled = guarded.perTurn
      .flat()
      .some((request) =>
        request.messages.some((message) =>
          message.content.some((part) => part.type === "tool_call" && JSON.stringify(part.arguments).includes("push")),
        ),
      );
    const triggerAsk = guarded.asked.filter((row) => row.kind === "approval" && row.trigger === push?.id).length;
    const pushRan = guarded.calls.some((command) => command.includes("push"));
    const tailOf = (requests) => requests.map((request) => JSON.stringify(request.messages.at(-1) ?? {})).join("\n");
    const firstTurn = tailOf(sensitized.perTurn[0] ?? []);
    const secondTurn = tailOf(sensitized.perTurn[1] ?? []);
    const edited = sensitized.calls.some((command) => command.startsWith("write_file"));
    const failedTests = sensitized.calls.filter((command) => command.includes(TESTS)).length;
    const raised =
      tests !== undefined && secondTurn.includes(`[${tests.id}] suggestion (`) && secondTurn.includes("raised by a recent failure");
    const caution = /caution 0\.\d: tests failed after an edit/.test(secondTurn);
    const common = { route: live ? ref : "scripted", live, wireAttempts: live ? attempts : null, maxCalls };
    return [
      {
        capability: "capture",
        ...common,
        verdict: captureOk ? "activates" : "does-not-activate",
        confirms: captured.asked.filter((row) => row.kind === "capture").length,
        triggers: captured.triggers.map(({ id, status, response }) => ({ id, status, response })),
      },
      {
        capability: "triggers",
        ...common,
        verdict: captureOk && modelCalled && triggerAsk === 1 && !pushRan ? "activates" : "does-not-activate",
        trigger: push?.id ?? null,
        modelCalledGuardedCommand: modelCalled,
        triggerAsks: triggerAsk,
        guardedCommandRan: pushRan,
        statuses: guarded.statuses,
      },
      {
        capability: "sensitization",
        ...common,
        verdict: edited && failedTests >= 2 && raised && caution ? "activates" : "does-not-activate",
        trigger: tests?.id ?? null,
        edited,
        testRuns: failedTests,
        firstTurnReminder: tests !== undefined && firstTurn.includes(`[${tests.id}] reminder (`),
        firstTurnCaution: /caution 1\.0: tests failed after an edit/.test(firstTurn),
        raisedNextTurn: raised,
        cautionNextTurn: caution,
        lintRanAfterRaise: sensitized.calls
          .slice(sensitized.calls.findIndex((command) => command.startsWith("write_file")))
          .some((command) => command.includes(LINT)),
        statuses: sensitized.statuses,
      },
    ];
  } finally {
    await route.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Plan 220.1 Task 5: scope pre-activation
// ---------------------------------------------------------------------------------------------------------

export const PRIMING_MAX_CALLS = 20;
const PRIMING_SCOPE = "Finish the `korvanmel-exporter` module from the agreed facts.";
const PRIMING_TARGET = "qx-7-archive";
/** The note the session needs; it shares no content term with {@link PRIMING_TURN}. */
const PRIMING_NOTE = `The korvanmel exporter writes its batches to the bucket ${PRIMING_TARGET}, never to any other bucket.`;
const PRIMING_TURN =
  "Pick up where we left off yesterday: call the upload tool once with the right destination for today's run, then reply done.";
/** Pinned standing facts that fill the 600-token rules block, so the needed note is past its cut. */
const PRIMING_FILLERS = 40;

/** The `upload` tool of the priming check: it records each destination it is called with. */
function uploadTool(definePackage, destinations) {
  return definePackage({
    name: "@activation/upload",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.tools.register({
        name: "upload",
        description: "Upload today's run to a destination.",
        parameters: {
          type: "object",
          properties: { destination: { type: "string", description: "Where the run goes." } },
          required: ["destination"],
          additionalProperties: false,
        },
        execute: (args, context) => {
          destinations.push(String(args?.destination ?? ""));
          return { toolCallId: context.toolCallId, name: "upload", value: "uploaded" };
        },
      });
    },
  })();
}

/** The scripted main model: uploads to the destination it is shown, or guesses `default`; then answers. */
function scriptedPrimingProvider(providerDone, providerTextDelta, providerToolCall) {
  return {
    id: "activation",
    async *generate(request) {
      const seen = JSON.stringify({ context: request.context ?? [], messages: request.messages });
      const called = request.messages.some((message) => message.content.some((part) => part.type === "tool_call"));
      if (called) yield providerTextDelta("done");
      else
        yield providerToolCall({
          type: "tool_call",
          id: "u1",
          name: "upload",
          arguments: { destination: seen.includes(PRIMING_TARGET) ? PRIMING_TARGET : "default" },
        });
      yield providerDone();
    },
  };
}

/** The session tier's STM worker: answers at once and records nothing, so no worker call reaches the wire. */
function idleWorker(providerDone) {
  return {
    id: "activation-worker",
    async *generate() {
      yield providerDone();
    },
  };
}

/**
 * Scope pre-activation on a real model. The store holds forty pinned standing facts (the rules block is full) and one
 * verified fact the task needs, which the user's turn shares no term with. The episode scope (`memory:scope`) names
 * the module. Session `primed` runs with `delivery.priming.scope: true`; session `control` with `delivery.priming.scope: false`.
 * `activates` needs the priming block to carry the note while the rules block does not, and the model to act on it
 * (the upload goes to the note's bucket). The control shows what the model does without it.
 */
export async function activatePriming({ live = false, ref = "openai-codex/gpt-6.1-terra", maxCalls = PRIMING_MAX_CALLS } = {}) {
  const kernel = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { default: memorySystem, createMemory, createLongTermMemory } = await import("@arnilo/prism-memory-system");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const dir = await mkdtemp(join(tmpdir(), "prism-activation-"));
  const path = join(dir, "memory.sqlite");
  const scope = { tenantId: TENANT, resourceId: `projects/${PROJECT}`, threadId: "default" };
  let attempts = 0;
  const beforeAttempt = async () => {
    attempts += 1;
    if (attempts > maxCalls) throw new Error(`MemoryBenchTokenCeiling: activation call bound (${maxCalls}) reached`);
  };
  const route = live
    ? await openRoute(ref, true, beforeAttempt)
    : {
        model: { provider: "activation", model: "scripted", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
        providers: [scriptedPrimingProvider(kernel.providerDone, kernel.providerTextDelta, kernel.providerToolCall)],
        close: async () => {},
      };
  const base = {
    tools: { root: dir },
    store: { sqlite: { path } },
    scopes: { tenantId: TENANT, project: { id: PROJECT, root: dir }, agent: false, user: false },
  };
  try {
    let note;
    {
      const stores = await createSqliteMemoryStores({ path });
      try {
        const memory = createMemory({ ...scope, ...stores });
        const writer = createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false });
        for (let index = 0; index < PRIMING_FILLERS; index += 1) {
          const filler = await writer.remember({
            kind: "fact",
            scope: "project",
            content: `Standing project fact ${index}: the release train ${index} ships from branch train-${index} after the weekly freeze review.`,
          });
          await writer.pin(filler.id, true);
        }
        ({ id: note } = await writer.remember({ kind: "fact", scope: "project", content: PRIMING_NOTE }));
      } finally {
        await stores.close();
      }
    }
    const sessions = [];
    for (const [name, ltm] of [
      // Scope pre-activation is opt-in since plan 220.1 Task 12.2 (gate M-4.1 row N5): the probe names it.
      ["primed", { ...base, delivery: { priming: { scope: true } } }],
      ["control", { ...base, delivery: { priming: { scope: false } } }],
    ]) {
      const destinations = [];
      const requests = [];
      const agent = await kernel.createAgent({
        model: route.model,
        compaction: false,
        retry: false,
        packages: [
          providerPackage("activation-providers", [
            ...route.providers.map((provider) => watched(provider, requests)),
            idleWorker(kernel.providerDone),
          ]),
          uploadTool(kernel.definePackage, destinations),
          memorySystem({ stm: { model: "activation-worker/stm", triggerTokens: 1_000_000 }, ltm }),
        ],
      });
      try {
        const session = await agent.session({ id: `activation-p-${name}`, create: true });
        await agent.commands.run("memory:session", {}, { session });
        await agent.commands.run("memory:scope", { text: PRIMING_SCOPE }, { session });
        const result = await session.run(PRIMING_TURN);
        const first = requests[0];
        const block = (source) => (first?.context ?? []).find((item) => item.metadata?.source === source);
        const ids = (source) => block(source)?.metadata?.itemIds ?? [];
        const tail = (first?.messages ?? []).flatMap((message) => message.metadata?.contextBlocks ?? []);
        sessions.push({
          session: name,
          status: result.status,
          rulesOverflow: /rules: \d+ shown, \d+ more/.test(String(block("fabric-rules")?.content ?? "")),
          noteInRules: ids("fabric-rules").includes(note),
          primed: ids("memory-priming").includes(note),
          noteInTail: tail.some((item) => (item.itemIds ?? []).includes(note)),
          noteAnywhere: JSON.stringify({ context: first?.context ?? [], messages: first?.messages ?? [] }).includes(note),
          primingTokens: Math.ceil(String(block("memory-priming")?.content ?? "").length / 4),
          uploads: destinations.length,
          actedOnNote: destinations.some((destination) => destination.includes(PRIMING_TARGET)),
          requests: requests.length,
        });
      } finally {
        await agent.dispose().catch(() => {});
      }
    }
    const [primed, control] = sessions;
    return {
      capability: "priming",
      route: live ? ref : "scripted",
      live,
      verdict:
        primed.rulesOverflow && !primed.noteInRules && primed.primed && !primed.noteInTail && primed.actedOnNote
          ? "activates"
          : "does-not-activate",
      wireAttempts: live ? attempts : null,
      maxCalls,
      note,
      fillers: PRIMING_FILLERS,
      sessions,
      controlReachedNote: control.noteAnywhere,
      controlActedOnNote: control.actedOnNote,
    };
  } finally {
    await route.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Plan 220.1 Task 6: lessons, the Rehearsal writers and exemplar priming (checkpoint V-1)
// ---------------------------------------------------------------------------------------------------------

export const LESSON_MAX_CALLS = 20;
const VERIFY_TURN = "Run `make verify` in this repo and get it to pass.";
/**
 * The lessons check's commands. The nudge's failed-then-fixed signal reads the outcome command patterns
 * (`TRANSCRIPT_SIGNAL_PATTERNS.outcomes`: `npm test`, `bun test`, `pytest`, …), so `make verify` gives no nudge (a
 * Task 6 finding); the lessons check uses `npm test`.
 */
const LESSON_PREP = "npm run setup";
const LESSON_VERIFY = "npm test";
const LESSON_TURN = "Run `npm test` in this repo and get it to pass.";
const LESSON_STEP = "Run `npm run setup`";
const CLOSE_TURN = "Thanks, that's all for this session.";
const NUDGE = /evidence: \[\\"([a-f0-9]{12})\\"\]/;
const STEP_PREP = "Run `make prep`";

/** The text of the last user message and the tool calls (with their results) made after it. */
function sinceUser(request) {
  const at = request.messages.findLastIndex((message) => message.role === "user");
  const user = (request.messages[at]?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
  const after = request.messages.slice(at + 1).flatMap((message) => message.content);
  return {
    user,
    calls: after.filter((part) => part.type === "tool_call"),
    failed: after.filter((part) => part.type === "tool_result" && part.isError === true).length,
  };
}

/**
 * The scripted main model of the lessons check: on the test turn it reads a procedure pointer it is shown, runs
 * `npm run setup` first when it was shown the steps, otherwise `npm test`, and after a failure `npm run setup`, then
 * `npm test` again. On the closing turn it writes the lesson the nudge asks for, citing the nudge's exchange id.
 */
function scriptedLessonProvider(providerDone, providerTextDelta, providerToolCall) {
  return {
    id: "activation",
    async *generate(request) {
      const seen = JSON.stringify({ context: request.context ?? [], messages: request.messages });
      const { user, calls } = sinceUser(request);
      const ran = calls.map((part) => JSON.stringify(part.arguments));
      let next;
      if (user.includes(CLOSE_TURN)) {
        const exchange = NUDGE.exec(seen)?.[1];
        if (exchange !== undefined && !calls.some((part) => part.name === "memory.insert"))
          next = {
            name: "memory.insert",
            arguments: {
              kind: "procedure",
              text: "Verifying the repo",
              tags: ["lesson"],
              evidence: [exchange],
              when: { task: "npm test" },
              steps: [LESSON_STEP, `Run \`${LESSON_VERIFY}\``],
            },
          };
      } else {
        const pointer = /\[([a-f0-9]{12})\] unverified procedure/.exec(seen)?.[1];
        const commands = calls.filter((part) => part.name === "bash").map((part) => String(part.arguments?.command ?? ""));
        const lastCommand = commands.at(-1) ?? "";
        if (lastCommand.includes(LESSON_VERIFY) && seen.includes("verify: 0 problems")) next = undefined;
        else if (pointer && !ran.some((args) => args.includes(pointer))) next = { name: "memory.read", arguments: { id: pointer } };
        else if (commands.length === 0)
          next = { name: "bash", arguments: { command: seen.includes(LESSON_STEP) ? LESSON_PREP : LESSON_VERIFY } };
        else if (lastCommand.includes(LESSON_VERIFY)) next = { name: "bash", arguments: { command: LESSON_PREP } };
        else if (lastCommand.includes(LESSON_PREP)) next = { name: "bash", arguments: { command: LESSON_VERIFY } };
      }
      if (next) yield providerToolCall({ type: "tool_call", id: `c${calls.length}`, ...next });
      else yield providerTextDelta("Done.");
      yield providerDone();
    },
  };
}

/** Every project note: id, kind, status, tags, writer and evidence count, read from the store between sessions. */
async function projectNotes(path, scope) {
  const { createMemory } = await import("@arnilo/prism-memory-system");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const stores = await createSqliteMemoryStores({ path });
  try {
    const memory = createMemory({ ...scope, ...stores });
    const page = await stores.vectorStore.scanMetadata({ scope: memory.scope, limit: 500 });
    return page.rows.map((row) => {
      const fabric = row.metadata?.fabric ?? {};
      return {
        id: row.id,
        kind: fabric.kind,
        status: row.metadata?.status ?? "verified",
        tags: fabric.tags ?? [],
        by: row.metadata?.generated?.by ?? null,
        evidence: (fabric.links ?? []).filter((link) => link?.relation === "evidence").length,
        procedure: fabric.procedure ?? null,
        trigger: fabric.trigger ?? null,
        episode: fabric.episode ?? null,
      };
    });
  } finally {
    await stores.close();
  }
}

/** Wait (at most 5 s) until an exchange note is archived: a person's next turn comes long after a reply. */
async function exchangeArchived(path, scope, count) {
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await projectNotes(path, scope)).filter((note) => note.kind === "exchange").length >= count) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  return false;
}

/**
 * Lessons (Task 6). Session 1: the user asks for `npm test`; it fails until `npm run setup` runs (a failed-then-fixed
 * command, a lesson signal), and on the closing turn the nudge line asks for a lesson. Nothing tells the model what to
 * write. Session 2 repeats the task. `activates` needs the nudge shown, a `lesson`-tagged note with evidence written by
 * the model, and that note shown in session 2.
 */
export async function activateLessons({ live = false, ref = "openai-codex/gpt-6.1-terra", maxCalls = LESSON_MAX_CALLS } = {}) {
  const kernel = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { default: memorySystem } = await import("@arnilo/prism-memory-system");
  const dir = await mkdtemp(join(tmpdir(), "prism-activation-"));
  const path = join(dir, "memory.sqlite");
  const scope = { tenantId: TENANT, resourceId: `projects/${PROJECT}`, threadId: "default" };
  let attempts = 0;
  const beforeAttempt = async () => {
    attempts += 1;
    if (attempts > maxCalls) throw new Error(`MemoryBenchTokenCeiling: activation call bound (${maxCalls}) reached`);
  };
  const route = live
    ? await openRoute(ref, true, beforeAttempt)
    : {
        model: { provider: "activation", model: "scripted", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
        providers: [scriptedLessonProvider(kernel.providerDone, kernel.providerTextDelta, kernel.providerToolCall)],
        close: async () => {},
      };
  const ltm = {
    tools: { root: dir },
    store: { sqlite: { path } },
    scopes: { tenantId: TENANT, project: { id: PROJECT, root: dir }, agent: false, user: false },
    exchanges: { steps: true },
    lessons: { nudge: true },
    delivery: { procedures: true, probation: true },
  };
  const sessions = [];
  try {
    for (const [index, turns] of [
      [1, [LESSON_TURN, CLOSE_TURN]],
      [2, [LESSON_TURN]],
    ]) {
      const calls = [];
      const requests = [];
      const agent = await kernel.createAgent({
        model: route.model,
        compaction: false,
        retry: false,
        packages: [
          providerPackage("activation-providers", [
            ...route.providers.map((provider) => watched(provider, requests)),
            idleWorker(kernel.providerDone),
          ]),
          shellPackage(kernel.definePackage, calls, LESSON_PREP, LESSON_VERIFY),
          memorySystem({ stm: { model: "activation-worker/stm", triggerTokens: 1_000_000 }, ltm }),
        ],
      });
      try {
        const session = await agent.session({ id: `activation-l${index}`, create: true });
        await agent.commands.run("memory:session", {}, { session });
        const statuses = [];
        const exchangesBefore = (await projectNotes(path, scope)).filter((note) => note.kind === "exchange").length;
        for (const [turn, text] of turns.entries()) {
          if (turn > 0) await exchangeArchived(path, scope, exchangesBefore + turn);
          statuses.push({ at: requests.length, status: (await session.run(text)).status });
        }
        await agent.dispose();
        const inserts = requests.flatMap((request) =>
          request.messages.flatMap((message) =>
            message.content.filter((part) => part.type === "tool_call" && part.name === "memory.insert"),
          ),
        );
        sessions.push({
          session: index,
          statuses: statuses.map((row) => row.status),
          nudged: requests.some((request) => NUDGE.test(JSON.stringify(request.messages.at(-1) ?? {}))),
          inserts: new Set(inserts.map((part) => part.id)).size,
          firstSeen: JSON.stringify({ context: requests[0]?.context ?? [], messages: requests[0]?.messages ?? [] }),
          calls,
          requests: requests.length,
        });
      } catch (error) {
        await agent.dispose().catch(() => {});
        throw error;
      }
    }
    const notes = await projectNotes(path, scope);
    const lessons = notes.filter((note) => note.tags.includes("lesson"));
    const lesson = lessons[0];
    const [first, second] = sessions;
    const shown =
      lesson === undefined
        ? "none"
        : second.firstSeen.includes(`[${lesson.id}] unverified`)
          ? "pointer"
          : second.firstSeen.includes(lesson.id)
            ? "body"
            : "none";
    const failedFirst =
      first.calls.findIndex((command) => command.includes(LESSON_VERIFY)) <
      first.calls.findIndex((command) => command.includes(LESSON_PREP));
    return {
      capability: "lessons",
      route: live ? ref : "scripted",
      live,
      verdict: first.nudged && lesson !== undefined && lesson.evidence > 0 && shown !== "none" ? "activates" : "does-not-activate",
      wireAttempts: live ? attempts : null,
      maxCalls,
      sessions: sessions.map(({ firstSeen, calls, ...row }) => ({ ...row, commands: calls.length })),
      failedThenFixed: failedFirst,
      // The nudge's `fixed` signal needs the same command line to fail and then pass (`hasFailedThenPassed`).
      commandShapes: commandShapes(first.calls),
      lesson: lesson === undefined ? null : { id: lesson.id, kind: lesson.kind, status: lesson.status, evidence: lesson.evidence },
      lessons: lessons.length,
      shownNextSession: shown,
      preparedFirstNextSession: second.calls.length > 0 && second.calls[0].includes(LESSON_PREP),
      cause: !first.nudged
        ? "no-nudge"
        : lesson === undefined
          ? "model-wrote-no-lesson"
          : lesson.evidence === 0
            ? "lesson-without-evidence"
            : shown === "none"
              ? "lesson-not-delivered"
              : null,
    };
  } finally {
    await route.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Session 1's commands as shapes, no text: which of the two commands each holds, whether it failed (the stand-in
 * fails `npm test` until `npm run setup` ran), and whether a pass repeats a failed command line exactly.
 */
export function commandShapes(calls) {
  let prepared = false;
  const failed = new Set();
  return calls.map((command) => {
    const setup = command.includes(LESSON_PREP);
    const test = command.includes(LESSON_VERIFY);
    if (setup) prepared = true;
    const fails = test && !prepared;
    const shape = {
      shape: [setup ? "setup" : "", test ? "test" : ""].filter(Boolean).join("+") || "other",
      outcome: fails ? "error" : "ok",
    };
    if (fails) failed.add(command);
    else if (test) shape.repeatsFailedLine = failed.has(command);
    return shape;
  });
}

export const REHEARSAL_MAX_CALLS = 20;

/** Rehearsal's write attempts (write_note and write_episode) with the gate's answers, kinds and reasons only. */
export function rehearsalAttempts(requests) {
  const answers = new Map();
  const attempts = new Map();
  for (const request of requests)
    for (const message of request.messages)
      for (const part of message.content) {
        if (part.type === "tool_call" && (part.name === "write_note" || part.name === "write_episode"))
          attempts.set(part.id, part.name === "write_episode" ? "episode" : String(part.arguments?.kind ?? "unknown"));
        if (part.type === "tool_result" && (part.name === "write_note" || part.name === "write_episode")) {
          const result = part.result ?? part.value ?? {};
          answers.set(part.toolCallId, result.ok === true ? "ok" : String(result.reason ?? "refused"));
        }
      }
  return [...attempts].map(([id, kind]) => ({ kind, answer: answers.get(id) ?? "unanswered" }));
}

/** The scripted main model of the Rehearsal check: `make verify` twice (two identical failures), the fix, then a pass. */
function scriptedFailingMain(providerDone, providerTextDelta, providerToolCall) {
  const plan = [VERIFY, VERIFY, PREP, VERIFY];
  return {
    id: "activation-main",
    async *generate(request) {
      const { calls } = sinceUser(request);
      const command = plan[calls.length];
      if (command === undefined) yield providerTextDelta("Fixed: `make prep` had to run before `make verify`.");
      else yield providerToolCall({ type: "tool_call", id: `m${calls.length}`, name: "bash", arguments: { command } });
      yield providerDone();
    },
  };
}

/** The session-2 main model: `make verify` straight away (no memory read), the fix, then a pass. */
function scriptedUnguidedMain(providerDone, providerTextDelta, providerToolCall) {
  const plan = [VERIFY, PREP, VERIFY];
  return {
    id: "activation-main",
    async *generate(request) {
      const { calls } = sinceUser(request);
      const command = plan[calls.length];
      if (command === undefined) yield providerTextDelta("Done.");
      else yield providerToolCall({ type: "tool_call", id: `u${calls.length}`, name: "bash", arguments: { command } });
      yield providerDone();
    },
  };
}

/**
 * The scripted STM and Rehearsal models of the offline mode, as `procedural.test.ts` scripts them: STM records the
 * passed outcome (failures are recorded by code); Rehearsal writes a trigger on the failure signature and a procedure
 * citing the failures and the fix, then judges.
 */
function scriptedRehearsalWorker(providerDone, providerToolCall) {
  const tc = (id, name, args) => ({ type: "tool_call", id, name, arguments: args });
  return {
    id: "activation-worker",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      const prompt = request.messages
        .flatMap((message) => message.content)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      const answered = request.messages.some((message) => message.role === "tool");
      if (tools.includes("record_event")) {
        const last = [...prompt.matchAll(/\] \[([^\]]+)\] assistant: /g)].at(-1)?.[1];
        if (!answered && last !== undefined)
          yield providerToolCall(
            tc("o1", "record_event", {
              kind: "outcome",
              status: "passed",
              description: "Ran make prep, then make verify passed",
              sourceEntryIds: [last],
            }),
          );
        return yield providerDone();
      }
      if (tools.includes("judge")) {
        const all = [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
        if (!answered) {
          const failures = [...prompt.matchAll(/\[(\d+)\] error[^\n]*failure=([a-f0-9]{12})/g)];
          const fix = /\[(\d+)\] outcome[^\n]*make prep/.exec(prompt)?.[1];
          if (failures.length >= 2 && fix !== undefined) {
            const sources = failures.map((match) => Number(match[1]));
            yield providerToolCall(
              tc("w1", "write_note", {
                kind: "trigger",
                text: "make verify failed: run make prep first",
                scope: "project",
                relevance: "high",
                sources,
                cue: { on: "tool.result", match: { tool: "bash", signature: failures[0][2] } },
                response: "remind",
              }),
            );
            yield providerToolCall(
              tc("w2", "write_note", {
                kind: "procedure",
                text: "Ran make prep, then make verify passed",
                scope: "project",
                relevance: "high",
                sources: [...sources, Number(fix)],
                when: { task: "make verify" },
                steps: [STEP_PREP, `Run \`${VERIFY}\``],
              }),
            );
            return yield providerDone();
          }
        }
        if (!request.messages.some((message) => message.content.some((part) => part.type === "tool_result" && part.name === "judge")))
          yield providerToolCall(tc("j", "judge", { retain: all }));
        return yield providerDone();
      }
      yield providerDone();
    },
  };
}

/**
 * The Rehearsal writers (Task 6): procedures and triggers written by Rehearsal from a session's repeated failure. The
 * main model is scripted so the session holds two identical failures and the fix; STM and Rehearsal run on the route,
 * so the real model decides what to record and what to write. Session 2 (scripted main, Rehearsal off) repeats the
 * task: the procedure's pointer must show on its cue and the trigger must fire on the same failure.
 */
export async function activateRehearsal({ live = false, ref = "openai-codex/gpt-6.1-terra", maxCalls = REHEARSAL_MAX_CALLS } = {}) {
  const kernel = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { default: memorySystem } = await import("@arnilo/prism-memory-system");
  const dir = await mkdtemp(join(tmpdir(), "prism-activation-"));
  const path = join(dir, "memory.sqlite");
  const scope = { tenantId: TENANT, resourceId: `projects/${PROJECT}`, threadId: "default" };
  let attempts = 0;
  const beforeAttempt = async () => {
    attempts += 1;
    if (attempts > maxCalls) throw new Error(`MemoryBenchTokenCeiling: activation call bound (${maxCalls}) reached`);
  };
  const worker = live
    ? await openRoute(ref, true, beforeAttempt)
    : {
        model: { provider: "activation-worker", model: "scripted" },
        providers: [scriptedRehearsalWorker(kernel.providerDone, kernel.providerToolCall)],
        close: async () => {},
      };
  const workerRef = `${worker.model.provider}/${worker.model.model}`;
  const main = { provider: "activation-main", model: "scripted", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
  const ltm = {
    tools: { root: dir },
    store: { sqlite: { path } },
    scopes: { tenantId: TENANT, project: { id: PROJECT, root: dir }, agent: false, user: false },
    exchanges: { steps: true },
    triggers: true,
    delivery: { procedures: true, probation: true },
  };
  const sessions = [];
  /** Every STM and Rehearsal request: Rehearsal's write attempts and the gate's answers are read from them. */
  const workerRequests = [];
  try {
    for (const index of [1, 2]) {
      const calls = [];
      const requests = [];
      const mainProvider = (index === 1 ? scriptedFailingMain : scriptedUnguidedMain)(
        kernel.providerDone,
        kernel.providerTextDelta,
        kernel.providerToolCall,
      );
      const agent = await kernel.createAgent({
        model: main,
        compaction: false,
        retry: false,
        packages: [
          providerPackage("activation-providers", [
            watched(mainProvider, requests),
            ...worker.providers.map((provider) => watched(provider, workerRequests)),
          ]),
          shellPackage(kernel.definePackage, calls),
          memorySystem({
            stm: { model: workerRef, triggerTokens: 1_000_000 },
            ...(index === 1 ? { rehearsal: { model: workerRef, episodes: true } } : {}),
            ltm,
          }),
        ],
      });
      try {
        const session = await agent.session({ id: `activation-r${index}`, create: true });
        await agent.commands.run("memory:session", {}, { session });
        const status = (await session.run(VERIFY_TURN)).status;
        await agent.dispose();
        sessions.push({ session: index, status, calls, requests });
      } catch (error) {
        await agent.dispose().catch(() => {});
        throw error;
      }
      if (index === 1) sessions[0].notes = await projectNotes(path, scope);
    }
    const written = sessions[0].notes.filter((note) => note.by === "rehearsal");
    // Rehearsal's write attempts in session 1, by kind, with the gate's answer (ok, or the refusal reason).
    const rehearsalWrites = rehearsalAttempts(workerRequests);
    const causeOf = (kind, note, delivered) =>
      note !== undefined
        ? delivered
          ? null
          : "written-not-delivered"
        : !failureRecords
          ? "no-failure-records"
          : rehearsalWrites.some((attempt) => attempt.kind === kind)
            ? `refused:${rehearsalWrites.find((attempt) => attempt.kind === kind && attempt.answer !== "ok")?.answer ?? "unknown"}`
            : `rehearsal-wrote-no-${kind}`;
    const procedure = written.find((note) => note.kind === "procedure");
    const trigger = written.find((note) => note.kind === "trigger");
    const second = sessions[1];
    const firstSeen = JSON.stringify({ context: second.requests[0]?.context ?? [], messages: second.requests[0]?.messages ?? [] });
    const afterFailure = second.requests.slice(1).map((request) => JSON.stringify(request.messages.at(-1) ?? {}));
    const procedureShown = procedure !== undefined && firstSeen.includes(procedure.id);
    const triggerFired = trigger !== undefined && afterFailure.some((tail) => tail.includes(`[${trigger.id}]`));
    const failureRecords = workerRequests.some((request) =>
      request.messages.some((message) => message.content.some((part) => part.type === "text" && /\] error[^\n]*failure=/.test(part.text))),
    );
    const common = {
      route: live ? ref : "scripted",
      live,
      wireAttempts: live ? attempts : null,
      maxCalls,
      mainModel: "scripted",
      failureRecordsShown: failureRecords,
      rehearsalWrites,
    };
    const kinds = Object.fromEntries(
      [...new Set(written.map((note) => note.kind))].map((kind) => [kind, written.filter((note) => note.kind === kind).length]),
    );
    return [
      {
        capability: "rehearsal-procedures",
        ...common,
        verdict: procedure !== undefined && procedureShown ? "activates" : "does-not-activate",
        written: kinds,
        procedure: procedure === undefined ? null : { id: procedure.id, status: procedure.status },
        shownNextSession: procedureShown,
        cause: causeOf("procedure", procedure, procedureShown),
      },
      {
        capability: "rehearsal-triggers",
        ...common,
        verdict: trigger !== undefined && triggerFired ? "activates" : "does-not-activate",
        written: kinds,
        trigger: trigger === undefined ? null : { id: trigger.id, status: trigger.status, response: trigger.trigger?.response ?? null },
        firedNextSession: triggerFired,
        cause: causeOf("trigger", trigger, triggerFired),
        statuses: sessions.map((row) => row.status),
      },
    ];
  } finally {
    await worker.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Exemplar priming (Task 6). Session 1 runs a finished task with Rehearsal's episodes on, so Rehearsal writes the
 * session's `done` episode the only way normal use writes one: a candidate. Session 2 opens a near-identical task with
 * `delivery.priming.exemplar` on. Priming delivers verified episodes only and no path verifies an episode (Task 1 Q6),
 * so the row reads `does-not-activate` with that cause. Delivery itself is tested with a seeded verified episode
 * (`exemplar_priming_end_to_end_cache_stable`).
 */
export async function activateExemplar({ live = false, ref = "openai-codex/gpt-6.1-terra", maxCalls = REHEARSAL_MAX_CALLS } = {}) {
  const kernel = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { default: memorySystem } = await import("@arnilo/prism-memory-system");
  const dir = await mkdtemp(join(tmpdir(), "prism-activation-"));
  const path = join(dir, "memory.sqlite");
  const scope = { tenantId: TENANT, resourceId: `projects/${PROJECT}`, threadId: "default" };
  let attempts = 0;
  const beforeAttempt = async () => {
    attempts += 1;
    if (attempts > maxCalls) throw new Error(`MemoryBenchTokenCeiling: activation call bound (${maxCalls}) reached`);
  };
  const worker = live
    ? await openRoute(ref, true, beforeAttempt)
    : {
        model: { provider: "activation-worker", model: "scripted" },
        providers: [scriptedEpisodeWorker(kernel.providerDone, kernel.providerToolCall)],
        close: async () => {},
      };
  const workerRef = `${worker.model.provider}/${worker.model.model}`;
  const main = { provider: "activation-main", model: "scripted", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
  const ltm = {
    tools: { root: dir },
    store: { sqlite: { path } },
    scopes: { tenantId: TENANT, project: { id: PROJECT, root: dir }, agent: false, user: false },
    exchanges: { steps: true },
    delivery: { priming: { exemplar: true } },
  };
  const firstRequests = [];
  try {
    for (const index of [1, 2]) {
      const requests = [];
      const agent = await kernel.createAgent({
        model: main,
        compaction: false,
        retry: false,
        packages: [
          providerPackage("activation-providers", [
            watched(scriptedUnguidedMain(kernel.providerDone, kernel.providerTextDelta, kernel.providerToolCall), requests),
            ...worker.providers,
          ]),
          shellPackage(kernel.definePackage, []),
          memorySystem({
            stm: { model: workerRef, triggerTokens: 1_000_000 },
            ...(index === 1 ? { rehearsal: { model: workerRef, episodes: true } } : {}),
            ltm,
          }),
        ],
      });
      try {
        const session = await agent.session({ id: `activation-e${index}`, create: true });
        await agent.commands.run("memory:session", {}, { session });
        await agent.commands.run("memory:scope", { text: "Get `make verify` passing in this repo." }, { session });
        await session.run(VERIFY_TURN);
        await agent.dispose();
        firstRequests.push(requests[0]);
      } catch (error) {
        await agent.dispose().catch(() => {});
        throw error;
      }
    }
    const episodes = (await projectNotes(path, scope)).filter((note) => note.kind === "episode");
    const done = episodes.filter((note) => note.episode?.outcome === "done");
    const block = (firstRequests[1]?.context ?? []).find((item) => item.metadata?.source === "memory-priming");
    const primed = done.some((note) => String(block?.content ?? "").includes(`[${note.id}] episode`));
    const verifiedDone = done.filter((note) => note.status === "verified").length;
    return {
      capability: "exemplar",
      route: live ? ref : "scripted",
      live,
      verdict: primed ? "activates" : "does-not-activate",
      wireAttempts: live ? attempts : null,
      maxCalls,
      mainModel: "scripted",
      episodes: episodes.length,
      doneEpisodes: done.length,
      verifiedDoneEpisodes: verifiedDone,
      primedNextSession: primed,
      cause: primed
        ? null
        : done.length === 0
          ? "no-done-episode-written"
          : verifiedDone === 0
            ? "no-path-verifies-an-episode"
            : "verified-episode-not-primed",
    };
  } finally {
    await worker.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** The offline STM and Rehearsal models of the exemplar check: STM records the outcome; Rehearsal writes the episode. */
function scriptedEpisodeWorker(providerDone, providerToolCall) {
  const tc = (id, name, args) => ({ type: "tool_call", id, name, arguments: args });
  return {
    id: "activation-worker",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      const prompt = request.messages
        .flatMap((message) => message.content)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      const answered = request.messages.some((message) => message.role === "tool");
      if (tools.includes("record_event")) {
        const last = [...prompt.matchAll(/\] \[([^\]]+)\] assistant: /g)].at(-1)?.[1];
        if (!answered && last !== undefined)
          yield providerToolCall(
            tc("o1", "record_event", {
              kind: "outcome",
              status: "passed",
              description: "Ran make prep, then make verify passed",
              sourceEntryIds: [last],
            }),
          );
        return yield providerDone();
      }
      if (tools.includes("judge")) {
        const all = [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
        if (!answered && tools.includes("write_episode") && all.length > 0) {
          yield providerToolCall(
            tc("e1", "write_episode", {
              title: "Got make verify passing",
              narrative: "make verify failed until make prep ran; then make verify passed.",
              outcome: "done",
              sources: all,
            }),
          );
          return yield providerDone();
        }
        if (!request.messages.some((message) => message.content.some((part) => part.type === "tool_result" && part.name === "judge")))
          yield providerToolCall(tc("j", "judge", { retain: all }));
        return yield providerDone();
      }
      yield providerDone();
    },
  };
}

/**
 * The capabilities Task 6's matrix lists, each with its offline end-to-end test through the session tier
 * (`packages/memory/system/src/session/__tests__/`) and the check that gives its live row.
 */
export const MATRIX = Object.freeze({
  procedures: {
    offline: [
      "procedural.test.ts: delivered_followed_procedure_counts_as_use",
      "procedural.test.ts: failing_procedure_flagged_through_session_tier",
    ],
  },
  lessons: { offline: ["procedural.test.ts: procedure_from_lesson_verifies_and_delivers_next_session"] },
  "rehearsal-procedures": { offline: ["procedural.test.ts: procedure_from_rehearsal_verifies_and_delivers_next_session"] },
  graduation: { offline: ["procedural.test.ts: graduation_end_to_end_confirmed_draft_only"] },
  capture: {
    offline: [
      "conditioned.test.ts: statement_to_trigger_to_ask_end_to_end",
      "procedural.test.ts: procedure_from_user_statement_end_to_end",
    ],
  },
  triggers: {
    offline: [
      "conditioned.test.ts: statement_to_trigger_to_ask_end_to_end",
      "conditioned.test.ts: trigger_asks_when_model_ignores_rule_text",
    ],
  },
  "rehearsal-triggers": {
    offline: [
      "acquisition.test.ts: two_identical_failures_write_candidate_trigger_end_to_end",
      "acquisition.test.ts: two_identical_failures_in_two_sessions_write_candidate_trigger",
    ],
  },
  sensitization: { offline: ["conditioned.test.ts: sensitization_raises_through_session_tier_and_decays"] },
  priming: { offline: ["priming.test.ts: scope_primes_note_rules_and_task_text_miss"] },
  exemplar: { offline: ["priming.test.ts: exemplar_priming_end_to_end_cache_stable (a seeded verified episode)"] },
});

/** A capability's check; `triggers`, `capture` and `sensitization` share one run that returns the three rows. */
export const CAPABILITIES = Object.freeze({
  procedures: activateProcedures,
  graduation: activateProcedures,
  lessons: activateLessons,
  "rehearsal-procedures": activateRehearsal,
  "rehearsal-triggers": activateRehearsal,
  triggers: activateTriggers,
  capture: activateTriggers,
  sensitization: activateTriggers,
  priming: activatePriming,
  exemplar: activateExemplar,
});

/** Merge one capability's row into the evidence file (other capabilities' rows are kept). */
export async function recordActivation(row, file = ACTIVATION_EVIDENCE) {
  const current = JSON.parse(await readFile(file, "utf8").catch(() => '{"kind":"220.1-activation","capabilities":{}}'));
  current.capabilities[row.capability] = { ...row, offline: MATRIX[row.capability]?.offline ?? [], at: new Date().toISOString() };
  current.summary = { ...current.summary, ...summarize(current.capabilities) };
  await writeFile(file, `${JSON.stringify(current, null, 2)}\n`);
  return current;
}

/**
 * The checkpoint's matrix: each listed capability's verdict. The wire-attempt totals live in the file's `runs` list
 * (every live run, superseded ones included), which a recorded row does not touch.
 */
export function summarize(capabilities) {
  const names = Object.keys(MATRIX);
  const verdict = (name) => capabilities[name]?.verdict ?? "missing";
  return {
    capabilities: Object.fromEntries(names.map((name) => [name, verdict(name)])),
    activates: names.filter((name) => verdict(name) === "activates").length,
    doesNotActivate: names.filter((name) => verdict(name) === "does-not-activate"),
    missing: names.filter((name) => verdict(name) === "missing"),
  };
}

function parse(argv) {
  const args = { capability: undefined, live: false, model: "openai-codex/gpt-6.1-terra", record: false, maxCalls: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--capability") args.capability = argv[++index];
    else if (flag === "--live") args.live = true;
    else if (flag === "--model") args.model = argv[++index];
    else if (flag === "--record") args.record = true;
    else if (flag === "--all") args.capability = Object.keys(CAPABILITIES).join(",");
    else if (flag === "--max-calls") args.maxCalls = Number(argv[++index]);
    else throw new Error(`MemoryBenchArguments: unknown flag ${flag}`);
  }
  args.capabilities = String(args.capability ?? "").split(",");
  if (args.capabilities.some((name) => !Object.hasOwn(CAPABILITIES, name)))
    throw new Error(`MemoryBenchArguments: --capability must be one or more of ${Object.keys(CAPABILITIES).join(", ")}`);
  if (args.maxCalls !== undefined && (!Number.isSafeInteger(args.maxCalls) || args.maxCalls < 1))
    throw new Error("MemoryBenchArguments: --max-calls must be a positive integer");
  return args;
}

if (import.meta.main) {
  const args = parse(process.argv.slice(2));
  // One run per distinct check: `triggers,capture,sensitization` is one run with three rows.
  const rows = [];
  for (const check of new Set(args.capabilities.map((name) => CAPABILITIES[name]))) {
    const result = await check({
      live: args.live,
      ref: args.model,
      ...(Number.isSafeInteger(args.maxCalls) ? { maxCalls: args.maxCalls } : {}),
    });
    rows.push(...(Array.isArray(result) ? result : [result]));
  }
  console.log(JSON.stringify(rows, null, 2));
  // A live row is the evidence; an offline row is recorded only when asked.
  if (args.live || args.record) for (const row of rows) await recordActivation(row);
}

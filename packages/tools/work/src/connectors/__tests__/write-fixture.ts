import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentConfig,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  createMemoryToolEffectStore,
  definePackage,
  type JsonObject,
  type PackageInstance,
  type SessionStore,
  type ToolDefinition,
  type ToolEffectStore,
} from "@arnilo/prism";
import {
  createScriptedHostUi,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import type { ToolsWorkConnectorsConfig } from "../../config.js";
import toolsWork from "../../index.js";
import type { AgentIdentity } from "../identity.js";

// A whole agent around the work package, with fake `m365` / `gws` binaries that log their argv.

export const TOKEN_ENV = "PRISM_TEST_WORK_WRITE_TOKEN";
export const IDENTITY: AgentIdentity = {
  tenantId: "corp",
  userId: "worker-1",
  principal: { kind: "user", id: "worker-1" },
  scopes: ["Mail.Send"],
  issuedAt: new Date(Date.now() - 1000).toISOString(),
  verified: true,
};
const { verified: _verified, ...identityJson } = IDENTITY;

export const MAIL = { to: "alice@corp.example", subject: "SECRET-SUBJECT", bodyContents: "SECRET-BODY" };
export const CORP_ONLY = { allow: (address: string) => address.endsWith("@corp.example") || address === "corp.example" };

type LedgerRow = Parameters<NonNullable<AgentConfig["runLedger"]>["appendEvent"]>[0];
export type ToolCallScript = readonly [id: string, name: string, args: JsonObject];

export interface Workplace {
  readonly root: string;
  /** Argv lines of the fake CLIs, without the version probes. */
  sends(): string[];
  /** The fake CLIs answer a call whose argv line contains `match` with `answer`; a later call for the same text replaces it. */
  answer(match: string, answer: unknown): void;
  /** The next CLI calls exit 1. */
  breakCli(): void;
  close(): void;
}

export function workplace(): Workplace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prism-work-write-")));
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  for (const name of ["m365", "gws"]) {
    const script = [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$1" in version|--version) echo \'"11.0.0"\'; exit 0 ;; esac',
      `[ -f '${root}/broken' ] && exit 1`,
      `for f in '${root}'/*.match; do`,
      '  [ -f "$f" ] && case "$*" in *"$(cat "$f")"*) cat "$f.json"; exit 0 ;; esac',
      "done",
      'echo \'{"id":"sent-1"}\'',
      "",
    ].join("\n");
    writeFileSync(join(root, name), script);
    chmodSync(join(root, name), 0o755);
  }
  process.env[TOKEN_ENV] = "prism-work-write-token";
  return {
    root,
    sends: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line && !/^-?-?version/.test(line)),
    answer: (match, answer) => {
      const file = join(root, `${Buffer.from(match).toString("hex")}.match`);
      writeFileSync(file, match);
      writeFileSync(`${file}.json`, JSON.stringify(answer));
    },
    breakCli: () => writeFileSync(join(root, "broken"), ""),
    close: () => {
      rmSync(root, { recursive: true, force: true });
      delete process.env[TOKEN_ENV];
    },
  };
}

export function connectors(place: Workplace, approval?: "service" | "kernel"): ToolsWorkConnectorsConfig {
  const common = { credential: `env:${TOKEN_ENV}`, configDir: place.root, identity: identityJson as unknown as JsonObject };
  return {
    ...(approval ? { approval } : {}),
    microsoft365: { ...common, binary: join(place.root, "m365") },
    google: { ...common, binary: join(place.root, "gws") },
  };
}

export interface HarnessOptions {
  readonly approval?: "service" | "kernel";
  /** More `connectors` config, such as `outbound`. */
  readonly connectorConfig?: Partial<ToolsWorkConnectorsConfig>;
  /** Rounds of tool calls the model makes, one array per turn; then it answers with text. */
  readonly calls?: readonly (readonly ToolCallScript[])[];
  /** The `host.ui` confirm answer; without it the run suspends. */
  readonly ui?: boolean;
  /** Host services; default the recipient policy `CORP_ONLY`. */
  readonly services?: Record<string, unknown>;
  readonly packages?: readonly PackageInstance[];
  readonly store?: SessionStore;
  readonly effectStore?: ToolEffectStore | null;
  readonly config?: Partial<AgentConfig>;
}

export async function harness(place: Workplace, options: HarnessOptions = {}) {
  const rows: LedgerRow[] = [];
  let tools: () => readonly ToolDefinition[] = () => [];
  const host = definePackage({
    name: "test-host-services",
    version: "0.0.0",
    requires: { api: 3 },
    setup: (prism) => {
      for (const [name, service] of Object.entries(options.services ?? { "work.recipients": CORP_ONLY }))
        prism.services.provide(name, service);
      tools = () => prism.tools.list();
    },
  })();
  const rounds = (options.calls ?? []).map((round) => [
    ...round.map(([id, name, args]) => providerToolCall(toolCallContent(id, name, args))),
    providerDone(),
  ]);
  const ui = createScriptedHostUi(options.ui === undefined ? {} : { confirm: options.ui });
  const effectStore = options.effectStore === undefined ? createMemoryToolEffectStore() : options.effectStore;
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "t1" },
    runLedger: { appendRun() {}, appendToolCall() {}, appendUsage() {}, appendEvent: (row) => void rows.push(row) },
    host: { ui: ui.ui },
    slots: { store: options.store ?? createMemorySessionStore() },
    ...(effectStore ? { effectStore } : {}),
    ...options.config,
    packages: [
      mockProvider([...rounds, [providerTextDelta("ok"), providerDone()]], { id: "mock" }),
      host,
      toolsWork({
        root: place.root,
        office: { enabled: false },
        connectors: { ...connectors(place, options.approval ?? "kernel"), ...options.connectorConfig },
      }),
      ...(options.packages ?? []),
    ],
  });
  const events = <T extends AgentEvent["type"]>(type: T) =>
    rows.map((row) => row.event as AgentEvent).filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
  return {
    agent,
    rows,
    events,
    ui,
    tool(name: string): ToolDefinition {
      const found = tools().find((candidate) => candidate.name === name);
      if (!found) throw new Error(`${name} is not registered`);
      return found;
    },
    /** The `work.mutation` records the ledger received. */
    mutations: () =>
      events("package.event")
        .filter((event) => event.name === "work.mutation")
        .map((event) => event.data as JsonObject),
    results: () => events("tool.completed").map((event) => event.result),
    pending: () => events("decision.pending").flatMap((event) => event.decisions),
    async run(sessionId = "s") {
      const session = await agent.session({ id: sessionId, create: true });
      return session.run("go", { principal: { kind: "user", id: "asker" } });
    },
    async resume(outcome: "allow_once" | "reject_once", approvalId: string, sessionId = "s", modifiedArguments?: JsonObject) {
      const session = await agent.session({ id: sessionId });
      const decision = { approvalId, outcome, ...(modifiedArguments ? { modifiedArguments } : {}) };
      for await (const _event of session.resume([decision], { principal: { kind: "user", id: "boss" } }));
    },
  };
}

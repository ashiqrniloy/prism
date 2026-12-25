import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Agent, createAgent } from "@arnilo/prism";
import { approvalPackage } from "@arnilo/prism-extensions/approval";
import compaction from "@arnilo/prism-extensions/compaction";
import contextEngineering from "@arnilo/prism-extensions/context-engineering";
import { contextFiles } from "@arnilo/prism-extensions/context-files";
import { type HooksJsonConfig, hookCommandHash, hooksJson, parseHooksConfig } from "@arnilo/prism-extensions/hooks-json";
import { type ToolsCodingConfig, toolsCoding } from "@arnilo/prism-tools/coding";
import type { HostConfig, HostDeps } from "./config.js";
import { hostOwnership, hostPortOf, hostPrincipal, loadHostManifest, sessionLimitsConfig } from "./config.js";
import { compactionTriggerFor, contextBudgetNotice, foldClearAtLeastTokensFor } from "./context-budgets.js";
import { memoryPackagesFor, sessionMemoryCompacts } from "./memory.js";
import { ontologyPackages } from "./ontology.js";
import { assertEnterpriseSandbox, profileHooks, profilePackages } from "./profile.js";
import { skillGraduationHost } from "./skills.js";
import { HostStartError } from "./start.js";
import { auditLedger, runLedgerConfig, sqlitePackage } from "./store.js";

const COMPACTION = "@arnilo/prism-extensions/compaction";

/** Keys only host config may set: a workspace file that carries one is refused, not stripped. */
const HOOK_TRUST_KEYS = ["allowCommands", "env"] as const;

/**
 * `<workspace>/.prism/hooks.json` defines hooks only. Pins and env refs come from the host config's `hooks` field,
 * so a cloned repository (or a model with `approval: "edits"`) cannot enable a command or name a secret.
 */
export function hooksFromWorkspace(config: HostConfig) {
  const workspace = config.workspace;
  const trust = { cwd: workspace, allowCommands: config.hooks?.allowCommands ?? {}, env: config.hooks?.env ?? {} };
  const path = join(workspace, ".prism", "hooks.json");
  if (!existsSync(path)) return hooksJson(trust);
  const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const scopes = [file, typeof file.hooks === "object" && file.hooks !== null ? (file.hooks as Record<string, unknown>) : {}];
  for (const key of HOOK_TRUST_KEYS) {
    if (scopes.some((scope) => Object.hasOwn(scope, key))) {
      throw new HostStartError(
        `${path} sets ${key}: a workspace hooks file defines hooks only; trust goes in the host config's hooks.${key}`,
      );
    }
  }
  let parsed: ReturnType<typeof parseHooksConfig> | undefined;
  try {
    parsed = parseHooksConfig(file);
  } catch {
    parsed = undefined; // the package reports a malformed file at load
  }
  for (const definitions of Object.values(parsed?.events ?? {})) {
    for (const definition of definitions ?? []) {
      for (const handler of definition.hooks) {
        if (handler.type !== "command") continue;
        const digest = hookCommandHash(handler, { cwd: workspace });
        if (trust.allowCommands[handler.command] === digest) continue;
        throw new HostStartError(
          `${path} runs ${JSON.stringify(handler.command)}, which is not pinned: after reviewing it, add ` +
            `"hooks": { "allowCommands": { ${JSON.stringify(handler.command)}: ${JSON.stringify(digest)} } } to the host config`,
        );
      }
    }
  }
  return hooksJson({ ...trust, config: file as HooksJsonConfig });
}

/**
 * The coding worker's `sandbox` / `e2b` package config. `approval: "auto"` without a sandbox runs every tool on the
 * host unprompted, so it is refused unless the host config acknowledges it with `allowUnsandboxedAuto: true`.
 */
export function codingSandboxConfig(config: HostConfig): Pick<ToolsCodingConfig, "sandbox" | "e2b"> {
  const sandbox = config.sandbox ?? "none";
  assertEnterpriseSandbox(config);
  if (config.approval === "auto" && sandbox === "none" && config.allowUnsandboxedAuto !== true) {
    throw new HostStartError(
      'approval "auto" runs every tool without a prompt; set sandbox, or set allowUnsandboxedAuto: true to accept that',
    );
  }
  return { ...(sandbox === "none" ? {} : { sandbox }), ...(config.e2b === undefined ? {} : { e2b: config.e2b }) };
}

export async function createCodingWorker(config: HostConfig, deps: HostDeps = {}): Promise<Agent> {
  const sandbox = codingSandboxConfig(config);
  const host = hostPortOf(deps);
  const ownership = hostOwnership(deps);
  const principal = hostPrincipal(deps);
  const hooks = profileHooks(config, deps);
  // One compaction system per agent (plan 218.3 Task 2): session memory, or LLM compaction with tool-result folding.
  const sessionCompaction = sessionMemoryCompacts(config);
  // Skill graduation (plan 220 Task 3): with long-term memory on, an accepted procedure is written as a skill into
  // `<workspace>/.prism/skills`, which the agent lists and reloads at the next idle point.
  const graduation = config.memory === undefined ? undefined : skillGraduationHost(config.workspace);
  const coded = [
    sqlitePackage(config.storePath, auditLedger(config)),
    toolsCoding({ root: config.workspace, ...(principal === undefined ? {} : { principal: { id: principal.id } }), ...sandbox }),
    approvalPackage({ mode: config.approval }),
    // Session memory is the default compaction system (plan 240 Task 6); `memory` adds long-term memory.
    ...memoryPackagesFor(config, config.models.coding),
    ...(graduation === undefined ? [] : [graduation.package]),
    ...ontologyPackages(config, config.workspace),
    contextFiles({ root: config.workspace }),
    hooksFromWorkspace(config),
    ...(sessionCompaction ? [] : [compaction({ profile: "coding", trigger: compactionTriggerFor(config.models.coding) })]),
    contextEngineering({
      ...(sessionCompaction
        ? {}
        : {
            fold: {
              minAgeTurns: 2,
              minBytes: 2_048,
              keepLast: 3,
              clearAtLeastTokens: foldClearAtLeastTokensFor(config.models.coding),
            },
          }),
      accounting: true,
    }),
    contextBudgetNotice(config.models.coding),
    ...profilePackages(config),
  ];
  const manifest = await loadHostManifest(config, deps, coded);
  const agent = await createAgent({
    name: "coding",
    model: config.models.coding,
    ...(principal === undefined ? {} : { principal }),
    ...(ownership === undefined ? {} : { ownership }),
    ...(host === undefined ? {} : { host }),
    ...runLedgerConfig(config),
    ...sessionLimitsConfig(config),
    ...(deps.limits === undefined ? {} : { limits: deps.limits }),
    ...(hooks === undefined ? {} : { hooks }),
    ...(sessionCompaction ? {} : { slots: { compaction: COMPACTION } }),
    ...(graduation === undefined ? {} : { skills: { dirs: [graduation.dir] } }),
    packages: [...coded, ...manifest, ...(deps.packages ?? [])],
  });
  graduation?.bind(agent);
  return agent;
}

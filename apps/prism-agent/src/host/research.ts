import { type Agent, createAgent } from "@arnilo/prism";
import { approvalPackage } from "@arnilo/prism-extensions/approval";
import compaction from "@arnilo/prism-extensions/compaction";
import contextEngineering from "@arnilo/prism-extensions/context-engineering";
import { memoryRag } from "@arnilo/prism-knowledge/rag";
import { toolsBrowser } from "@arnilo/prism-tools/browser";
import { toolsResearch } from "@arnilo/prism-tools/research";
import { toolsWeb } from "@arnilo/prism-tools/web";
import type { HostConfig, HostDeps } from "./config.js";
import { hostOwnership, hostPortOf, loadHostManifest, sessionLimitsConfig } from "./config.js";
import { compactionTriggerFor, contextBudgetNotice, foldClearAtLeastTokensFor } from "./context-budgets.js";
import { memoryPackagesFor, sessionMemoryCompacts } from "./memory.js";
import { ontologyPackages } from "./ontology.js";
import { profileHooks, profilePackages } from "./profile.js";
import { auditLedger, runLedgerConfig, sqlitePackage } from "./store.js";

const COMPACTION = "@arnilo/prism-extensions/compaction";

/**
 * Network and read tools the research worker may run without a prompt under `approval: "ask"` (the host's mode applies
 * to everything else). Research has no shell, so the coding worker's unsandboxed-`auto` refusal does not apply here.
 * `web_extract` is not listed: the host configures no extraction schema, so `toolsWeb` never
 * registers the tool and allow-listing it would only claim a capability that is absent.
 */
const ALLOWED = ["web_fetch", "web_search", "rag_search", "cite", "memory.recall", "memory.read"] as const;

export async function createResearchWorker(config: HostConfig, deps: HostDeps = {}): Promise<Agent> {
  const repairs = config.maxRepairs ?? 1;
  // One compaction system per agent (plan 218.3 Task 2): session memory, or LLM compaction with tool-result folding.
  const sessionCompaction = sessionMemoryCompacts(config);
  const host = hostPortOf(deps);
  const ownership = hostOwnership(deps);
  const hooks = profileHooks(config, deps);
  const coded = [
    sqlitePackage(config.storePath, auditLedger(config)),
    toolsWeb({
      backend: config.web.backend,
      ...(config.web.apiKey === undefined ? {} : { apiKey: config.web.apiKey }),
      ...(config.web.obscuraBinary === undefined ? {} : { obscura: { binary: config.web.obscuraBinary, nativeTools: false } }),
      ...(config.web.searxngOrigin === undefined ? {} : { searxng: { origin: config.web.searxngOrigin } }),
      ...(config.web.fetch === undefined ? {} : { fetch: config.web.fetch }),
      ...(config.web.egress === undefined ? {} : { egress: config.web.egress }),
      ...(config.web.cache === undefined ? {} : { cache: config.web.cache }),
    }),
    // The same policy object as the web tools: both make one decision about a URL.
    toolsBrowser(config.web.egress === undefined ? {} : { egress: config.web.egress }),
    // Experimental packages load only on an opt-in: `embeddings` for the RAG tier, `memory` for the memory
    // system (session tiers and long-term memory). With both unset the worker loads none (plan 215 Task 3).
    ...(config.embeddings === undefined ? [] : [memoryRag({ embeddings: { model: config.embeddings.model } })]),
    ...memoryPackagesFor(config, config.models.research),
    ...ontologyPackages(config, config.workspace),
    toolsResearch({ maxRepairs: repairs }),
    approvalPackage({ mode: config.approval, rules: ALLOWED.map((tool) => ({ tool })) }),
    ...(sessionCompaction ? [] : [compaction({ trigger: compactionTriggerFor(config.models.research) })]),
    contextEngineering({
      ...(sessionCompaction
        ? {}
        : {
            fold: {
              minAgeTurns: 2,
              minBytes: 2_048,
              keepLast: 3,
              clearAtLeastTokens: foldClearAtLeastTokensFor(config.models.research),
            },
          }),
      blocks: { maxShare: 0.2 },
      accounting: true,
    }),
    contextBudgetNotice(config.models.research),
    ...profilePackages(config),
  ];
  const manifest = await loadHostManifest(config, deps, coded);
  return createAgent({
    name: "research",
    ...(ownership === undefined ? {} : { ownership }),
    ...(deps.principal === undefined || deps.principal === null ? {} : { principal: deps.principal }),
    model: config.models.research,
    ...(host === undefined ? {} : { host }),
    ...runLedgerConfig(config),
    ...sessionLimitsConfig(config),
    ...(hooks === undefined ? {} : { hooks }),
    limits: { maxContinuations: repairs },
    ...(sessionCompaction ? {} : { slots: { compaction: COMPACTION } }),
    packages: [...coded, ...manifest, ...(deps.packages ?? [])],
  });
}

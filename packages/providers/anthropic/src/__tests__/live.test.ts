// Anthropic caches only prefixes of 1,024-4,096+ tokens, depending on the model: the shared ~600-token prefix writes nothing.
const CACHE_PREFIX = `${Math.random().toString(36).slice(2)}\n${"Memory is the residue of thought. We remember what we think about, not what we merely see. ".repeat(400)}`;

import { runProviderLiveScenarios } from "@arnilo/prism/testing";
import { anthropic } from "../index.js";

runProviderLiveScenarios({
  provider: (opts) => anthropic({ apiKey: "env:ANTHROPIC_API_KEY", fetch: opts?.fetch }),
  routes: {
    anthropic: {
      model: process.env.PRISM_LIVE_ANTHROPIC_MESSAGES_MODEL ?? "claude-haiku-5-5",
      structuredOutput: "json_schema",
      cachePrefix: CACHE_PREFIX,
    },
  },
  secretEnv: ["ANTHROPIC_API_KEY"],
  title: "@arnilo/prism-ai/anthropic live tests",
});

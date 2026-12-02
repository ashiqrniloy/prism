// Claude on Bedrock caches only prefixes of 512+ tokens (per checkpoint); the random head keeps runs from reading each other's cache.
const CACHE_PREFIX = `${Math.random().toString(36).slice(2)}\n${"Memory is the residue of thought. We remember what we think about, not what we merely see. ".repeat(400)}`;

import { runProviderLiveScenarios } from "@arnilo/prism/testing";
import { bedrock } from "../index.js";

const region = process.env.PRISM_LIVE_BEDROCK_REGION ?? process.env.AWS_REGION;

runProviderLiveScenarios({
  provider: (opts) => bedrock({ apiKey: "env:BEDROCK_API_KEY", ...(region ? { region } : {}), fetch: opts?.fetch }),
  routes: {
    anthropic: {
      model: process.env.PRISM_LIVE_BEDROCK_MESSAGES_MODEL ?? "global.anthropic.claude-haiku-5-5",
      structuredOutput: "json_schema",
      cachePrefix: CACHE_PREFIX,
    },
    openai: process.env.PRISM_LIVE_BEDROCK_CHAT_MODEL ?? "openai.gpt-oss-120b-1:0",
    responses: process.env.PRISM_LIVE_BEDROCK_RESPONSES_MODEL ?? "global.openai.gpt-6-luna",
  },
  secretEnv: ["BEDROCK_API_KEY"],
  title: "@arnilo/prism-ai/bedrock live tests",
});

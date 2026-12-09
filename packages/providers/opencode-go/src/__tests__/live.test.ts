import { runProviderLiveScenarios } from "@arnilo/prism/testing";
import { opencodeGo } from "../index.js";

runProviderLiveScenarios({
  provider: (opts) => opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY", fetch: opts?.fetch }),
  routes: {
    openai: {
      model: process.env.PRISM_LIVE_OPENCODE_GO_CHAT_MODEL ?? process.env.PRISM_LIVE_OPENCODE_MODEL ?? "mimo-v2.5",
      structuredOutput: "json_schema",
    },
    anthropic: {
      model: process.env.PRISM_LIVE_OPENCODE_GO_MESSAGES_MODEL ?? "qwen3.6-plus",
      cacheModel: "minimax-m3",
    },
  },
  secretEnv: ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"],
  title: "@arnilo/prism-ai/opencode-go live tests",
});

// Plan 220.1 Task 12: the Responses route (OpenCode's `@ai-sdk/openai` models). The tool loop is the regression: tool
// results failed upstream on the other two wires. The gateway accepts an empty input here, so the error scenario names
// an unknown model; Savant declares no native structured output and answers a schema-forced turn without its tool, so
// the structured tool loop is not run on this route.
runProviderLiveScenarios({
  scenarios: ["text", "tool-loop", "structured-output", "abort", "error", "cache"],
  provider: (opts) => opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY", fetch: opts?.fetch }),
  routes: {
    responses: {
      model: process.env.PRISM_LIVE_OPENCODE_GO_RESPONSES_MODEL ?? "subq-savant-1.4-free",
      errorModel: "subq-prism-no-such-model",
    },
  },
  secretEnv: ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"],
  title: "@arnilo/prism-ai/opencode-go responses live tests",
});

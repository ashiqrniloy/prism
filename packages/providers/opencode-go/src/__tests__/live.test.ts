import { runProviderLiveScenarios } from "@arnilo/prism/testing";
import { opencodeGo, routeForOpenCodeGoModel } from "../index.js";

const chatModel = process.env.PRISM_LIVE_OPENCODE_GO_CHAT_MODEL ?? process.env.PRISM_LIVE_OPENCODE_MODEL ?? "mimo-v2.5";
const messagesModel = process.env.PRISM_LIVE_OPENCODE_GO_MESSAGES_MODEL ?? "qwen3.6-plus";
const responsesModel = process.env.PRISM_LIVE_OPENCODE_GO_RESPONSES_MODEL ?? "subq-savant-1.4-free";

runProviderLiveScenarios({
  provider: (opts) => opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY", fetch: opts?.fetch }),
  routes: {
    openai: {
      model: chatModel,
      structuredOutput: "json_schema",
    },
    ...(routeForOpenCodeGoModel(messagesModel) === "anthropic"
      ? {
          anthropic: {
            model: messagesModel,
            cacheModel: "minimax-m3",
          },
        }
      : {}),
  },
  secretEnv: ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"],
  title: "@arnilo/prism-ai/opencode-go live tests",
});

// Plan 220.1 Task 12: the Responses route (OpenCode's `@ai-sdk/openai` models). The tool loop is the regression: tool
// results failed upstream on the other two wires. The gateway accepts an empty input here, so the error scenario names
// an unknown model; Savant declares no native structured output and answers a schema-forced turn without its tool, so
// the structured tool loop is not run on this route. Only register the route when the configured model belongs to it
// (a single-model D6 run overrides every model variable with one chat-only model).
if (routeForOpenCodeGoModel(responsesModel) === "responses") {
  runProviderLiveScenarios({
    scenarios: ["text", "tool-loop", "structured-output", "abort", "error", "cache"],
    provider: (opts) => opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY", fetch: opts?.fetch }),
    routes: {
      responses: {
        model: responsesModel,
        errorModel: "subq-prism-no-such-model",
      },
    },
    secretEnv: ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"],
    title: "@arnilo/prism-ai/opencode-go responses live tests",
  });
}

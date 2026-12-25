import { HostBuilderError } from "../errors.js";

export const MAX_RUN_SCRIPT_TURNS = 8;
export const MAX_RUN_SCRIPT_CALLS = 32;
const MAX_RUN_PROMPT_CHARS = 100_000;

export interface RunScriptToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface RunScriptTurn {
  readonly text?: string;
  readonly toolCalls?: readonly RunScriptToolCall[];
}

export interface RunHostInput {
  readonly prompt: string;
  readonly script: readonly RunScriptTurn[];
}

function invalid(message: string): HostBuilderError {
  return new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates the mock script and prompt before a child is spawned; throws ENTRY on any malformed part. */
export function validateRunHostInput(raw: unknown): RunHostInput {
  if (!isRecord(raw)) throw invalid("prism_run_host input must be an object with prompt and script.");
  const prompt = raw.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) throw invalid("prompt must be a non-empty string.");
  if (prompt.length > MAX_RUN_PROMPT_CHARS) throw invalid(`prompt must be at most ${MAX_RUN_PROMPT_CHARS} characters.`);
  const script = raw.script;
  if (!Array.isArray(script)) throw invalid("script must be an array of mock turns.");
  if (script.length === 0) throw invalid("script must have at least 1 turn.");
  if (script.length > MAX_RUN_SCRIPT_TURNS) throw invalid(`script must have at most ${MAX_RUN_SCRIPT_TURNS} turns.`);
  let calls = 0;
  const turns: RunScriptTurn[] = script.map((rawTurn, turnIndex) => {
    const label = `script turn ${turnIndex + 1}`;
    if (!isRecord(rawTurn)) throw invalid(`${label} must be an object.`);
    const text = rawTurn.text;
    if (text !== undefined && typeof text !== "string") throw invalid(`${label}.text must be a string.`);
    const rawCalls = rawTurn.toolCalls;
    let toolCalls: RunScriptToolCall[] | undefined;
    if (rawCalls !== undefined) {
      if (!Array.isArray(rawCalls)) throw invalid(`${label}.toolCalls must be an array.`);
      toolCalls = rawCalls.map((rawCall, callIndex) => {
        calls += 1;
        if (calls > MAX_RUN_SCRIPT_CALLS) throw invalid(`script must have at most ${MAX_RUN_SCRIPT_CALLS} tool calls.`);
        const callLabel = `${label} tool call ${callIndex + 1}`;
        if (!isRecord(rawCall)) throw invalid(`${callLabel} must be an object.`);
        if (typeof rawCall.name !== "string" || rawCall.name.trim().length === 0)
          throw invalid(`${callLabel}.name must be a non-empty string.`);
        const args = rawCall.arguments;
        if (args !== undefined && !isRecord(args)) throw invalid(`${callLabel}.arguments must be a JSON object.`);
        return { name: rawCall.name, arguments: args ?? {} };
      });
    }
    if ((text === undefined || text.length === 0) && (toolCalls === undefined || toolCalls.length === 0))
      throw invalid(`${label} needs text or toolCalls.`);
    return {
      ...(text === undefined ? {} : { text }),
      ...(toolCalls === undefined ? {} : { toolCalls }),
    };
  });
  return { prompt, script: turns };
}

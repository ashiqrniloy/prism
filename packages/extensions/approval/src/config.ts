import type { JsonSchema } from "@arnilo/prism";

/** Roadmap approval modes. Prism Code maps `accept-edits` to `edits` at its edge. */
export type ApprovalMode = "deny" | "ask" | "edits" | "auto";

/**
 * A static allow. `commandPrefix` matches a shell command whose first tokens equal its tokens
 * (`bun test` matches `bun test --watch`, not `bun testx`), and never a command with a shell
 * operator or substitution (`;`, `&`, `|`, backtick, `$`, `(`, `)`, `<`, `>`, a line break).
 */
export interface ApprovalRule {
  readonly tool: string;
  readonly commandPrefix?: string;
}

export interface ApprovalConfig {
  readonly mode?: ApprovalMode;
  /** Extra roots that count as inside, beyond `coding.targets`. */
  readonly roots?: readonly string[];
  readonly rules?: readonly ApprovalRule[];
  readonly timeoutMs?: number;
  /**
   * Longest confirm detail (the whole call) a prompt shows, in characters. A longer call is denied
   * without a prompt, never shown cut. Default 32,768; 1,024 to 1,048,576.
   */
  readonly promptMaxChars?: number;
}

const ruleSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tool"],
  properties: {
    tool: { type: "string", minLength: 1, maxLength: 128 },
    commandPrefix: { type: "string", minLength: 1, maxLength: 64 },
  },
};

export const approvalConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { "x-prism-authority": true, type: "string", enum: ["deny", "ask", "edits", "auto"], default: "ask" },
    roots: {
      "x-prism-authority": true,
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 4096 },
      maxItems: 64,
      default: [],
    },
    rules: { "x-prism-authority": true, type: "array", items: ruleSchema, maxItems: 500, default: [] },
    timeoutMs: { type: "integer", minimum: 1, maximum: 3_600_000 },
    promptMaxChars: { type: "integer", minimum: 1_024, maximum: 1_048_576, default: 32_768 },
  },
};

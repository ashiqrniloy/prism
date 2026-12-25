import type { ContentBlock, ToolDefinition, ToolResult } from "./contracts.js";
import { UNTRUSTED_EXTERNAL_TRUST, valueCarriesText } from "./input.js";
import { errorOf, errorTextOf } from "./tool-result-cap.js";

const PAGE_BYTES = 32 * 1024;
const LARGEST_PAGE_BYTES = 64 * 1024;
/** Kept free under the run's result cap for the header line and the trust mark. */
const PAGE_OVERHEAD_BYTES = 1024;

/**
 * The kernel's `read_tool_result`: pages through a result the run's cap cut. A page keeps the stored result's trust
 * mark, so text from outside is wrapped again, and stays under the cap itself.
 */
export function createReadToolResultTool(options: {
  readonly read: (ref: string) => Promise<ToolResult | undefined>;
  /** The run's `limits.maxToolResultBytes`. */
  readonly maxResultBytes: number | null;
}): ToolDefinition {
  const name = "read_tool_result";
  const largest = Math.min(LARGEST_PAGE_BYTES, (options.maxResultBytes ?? Number.POSITIVE_INFINITY) - PAGE_OVERHEAD_BYTES);
  return {
    name,
    description:
      "Read a tool result that was truncated, in pages. Pass the ref from the truncation line; continue with the next offset the page names.",
    effects: ["read"],
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "The ref from the truncation line, prism-result:<id>." },
        offset: { type: "integer", minimum: 0, description: "First byte to read. Default 0." },
        length: { type: "integer", minimum: 1, maximum: LARGEST_PAGE_BYTES, description: `Bytes to read. Default ${PAGE_BYTES}.` },
      },
      required: ["ref"],
    },
    async execute(args, context) {
      const stored = typeof args.ref === "string" ? await options.read(args.ref) : undefined;
      if (!stored) {
        const message = "No stored tool result with this ref in this session.";
        return { toolCallId: context.toolCallId, name, error: { code: "tool_result_not_found", message } };
      }
      const text = page(Buffer.from(resultText(stored)), args.offset, Math.min(byteCount(args.length, PAGE_BYTES), largest));
      const trust = stored.metadata?.trust;
      return {
        toolCallId: context.toolCallId,
        name,
        content: [{ type: "text", text }],
        ...(typeof trust === "string" ? { metadata: { trust } } : {}),
      };
    },
  };
}

function byteCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** `length` bytes from `offset`, moved to character boundaries so that following the named offsets loses nothing. */
function page(bytes: Buffer, offset: unknown, length: number): string {
  const continues = (index: number): boolean => ((bytes[index] ?? 0) & 0xc0) === 0x80;
  let start = Math.min(byteCount(offset, 0), bytes.length);
  while (start > 0 && continues(start)) start -= 1;
  let end = Math.min(start + length, bytes.length);
  while (end > start && continues(end)) end -= 1;
  // A length shorter than one character still moves forward.
  while (end < bytes.length && (end === start || continues(end))) end += 1;
  const next = end < bytes.length ? `next offset ${end}` : "end of result";
  return `[tool result bytes ${start} to ${end} of ${bytes.length}; ${next}]\n${bytes.subarray(start, end).toString("utf8")}`;
}

/** The stored result as the model would have read it without a cap: its text, its value, and its error message. */
function resultText(result: ToolResult): string {
  const text = (Array.isArray(result.content) ? (result.content as readonly ContentBlock[]) : [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
  // The model reads an untrusted result's text only, never its value beside the text.
  const value = text !== "" && result.metadata?.trust === UNTRUSTED_EXTERNAL_TRUST ? undefined : result.value;
  const valueText = value === undefined || typeof value === "string" ? (value ?? "") : JSON.stringify(value);
  const shown = value !== undefined && valueCarriesText(value, text) ? [valueText] : [text, valueText];
  const error = errorTextOf(errorOf(result));
  if (!text.includes(error) && !valueCarriesText(value, error)) shown.push(error);
  return shown.filter((part) => part !== "").join("\n");
}

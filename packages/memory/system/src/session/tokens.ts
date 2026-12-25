import { type ContentBlock, type Message, estimateTextTokens as rootEstimateTextTokens, type SessionEntry } from "@arnilo/prism";

export function estimateTextTokens(text: string): number {
  return rootEstimateTextTokens(text);
}

/** What a request carries of `block`: the raw provider block of a server tool, and text without its citations. */
function sentBlock(block: ContentBlock): unknown {
  if (block.type === "server_tool") return block.wire ?? block;
  return block.type === "text" && block.citations ? { type: block.type, text: block.text } : block;
}

export function estimateMessageTokens(message: Message): number {
  return message.content.reduce((sum, block) => sum + estimateTextTokens(JSON.stringify(sentBlock(block))), 0);
}

export function estimateEntryTokens(entry: SessionEntry): number {
  if (entry.message) return estimateMessageTokens(entry.message);
  return estimateTextTokens(JSON.stringify(entry));
}

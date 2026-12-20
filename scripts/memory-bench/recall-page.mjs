/**
 * Hit ids a memory read tool showed the model, from a transcript `tool_result` block. A `memory.recall` result's payload
 * is its rendered page (plan 220.1 Task 12, gate M-4.1 FrontierMemory: the model reads the page, not the value's
 * hits), whose lookup lines start `<id> <level> [<kind>]`; an older transcript's payload is the value, with `hits`.
 */
const PAGE_LINE = /(?:^|\n|\\n)([^\s"\\[\]]+) (?:project|user|path|agent|team|global) \[/g;

/** The ids in a page text (also inside JSON, where a newline is the two characters `\n`). */
export function pageHitIds(text) {
  return [...String(text ?? "").matchAll(PAGE_LINE)].map((match) => match[1]);
}

/** The hit ids one `tool_result` (or a stored tool message block) carries. */
export function toolResultHitIds(block) {
  const ids = new Set();
  for (const hit of block?.result?.hits ?? block?.value?.hits ?? []) if (typeof hit?.id === "string") ids.add(hit.id);
  if (typeof block?.result === "string") for (const id of pageHitIds(block.result)) ids.add(id);
  return [...ids];
}

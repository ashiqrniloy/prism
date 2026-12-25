// A reply with buttons as a Cards v2 message. Card text is HTML, so everything but the code blocks'
// own tags is escaped, and the arguments a person is about to approve are shown as written.
import { cardParts } from "../approval-card.js";
import { escapeControls } from "../render.js";
import type { ChannelReplyControl } from "../types.js";

/** The parameter of a button's action that holds the server-issued control value. */
export const CONTROL_FIELD = "prismControl";
/** The parameter that holds the thread the card was sent to, or `NO_THREAD`. */
export const THREAD_FIELD = "prismThread";
const NO_THREAD = "none";
const MAX_CONTROLS = 8;
const MAX_LABEL_CHARS = 75;
/** A message with everything in it. */
const MAX_MESSAGE_BYTES = 32_000;
/** What a notification shows in place of the card. */
const FALLBACK_TEXT = "Your answer is needed.";

/** One text widget. Indentation and repeated spaces survive the client's whitespace folding. */
function paragraph(text: string, code: boolean): Record<string, unknown> {
  const html = escapeControls(text)
    .replace(/^ | (?= )/gm, "\u00a0")
    .replaceAll("\n", "<br>");
  return { textParagraph: { text: code ? `<pre><code>${html}</code></pre>` : html, textSyntax: "HTML" } };
}

function widgets(text: string): Record<string, unknown>[] {
  return cardParts(text).flatMap((part, index) => {
    const code = index % 2 === 1;
    const trimmed = code ? part : part.replace(/^\n|\n$/g, "");
    return trimmed.length === 0 ? [] : [paragraph(trimmed, code)];
  });
}

function message(sections: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { fallbackText: FALLBACK_TEXT, cardsV2: [{ cardId: "prism", card: { sections } }] };
}

/** The size of a card without its buttons, in the bytes Chat counts. */
export function cardUnits(text: string): number {
  return Buffer.byteLength(JSON.stringify(message([{ widgets: widgets(text) }])), "utf8");
}

/**
 * The card message, or `undefined` when the controls do not fit. `callback` is what a click invokes: the endpoint URL
 * for an add-on, any name otherwise. A click brings `threadId` back, because Chat may show the card in another thread:
 * in a named space every message has one, also when it was sent to none.
 */
export function googleChatCard(
  text: string,
  controls: readonly ChannelReplyControl[],
  callback: string,
  threadId?: string,
): Record<string, unknown> | undefined {
  if (controls.length > MAX_CONTROLS) return undefined;
  const buttons: Record<string, unknown>[] = [];
  const thread = { key: THREAD_FIELD, value: threadId ?? NO_THREAD };
  for (const { label, value } of controls) {
    if (typeof label !== "string" || typeof value !== "string" || label.length === 0 || label.length > MAX_LABEL_CHARS) return undefined;
    const action = { function: callback, parameters: [{ key: CONTROL_FIELD, value }, thread] };
    buttons.push({ text: label, onClick: { action } });
  }
  const body = message([{ widgets: [...widgets(text), ...(buttons.length === 0 ? [] : [{ buttonList: { buttons } }])] }]);
  return Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_MESSAGE_BYTES ? undefined : body;
}

// Plan 270 Task 7: a reply with buttons as an Adaptive Card. Every line is a `TextRun`, which Teams shows as written:
// a `TextBlock` would read Markdown out of the arguments a person is about to approve.
import { cardParts } from "../approval-card.js";
import type { ChannelReplyControl } from "../types.js";

/** The field of a button's data that holds the server-issued control value. */
export const CONTROL_FIELD = "prismControl";
/** The field that holds the thread the card was sent to, or `NO_THREAD`. */
export const THREAD_FIELD = "prismThread";
const NO_THREAD = "none";
const CARD_TYPE = "application/vnd.microsoft.card.adaptive";
const MAX_CONTROLS = 8;
const MAX_LABEL_CHARS = 75;
/** Buttons per row: Teams moves further ones out of sight. */
const ROW_CONTROLS = 4;

/** Indentation and repeated spaces survive the client's whitespace folding. */
function keepSpaces(line: string): string {
  return line.replace(/^ | (?= )/g, "\u00a0");
}

function lines(text: string, monospace: boolean): Record<string, unknown>[] {
  return text.split("\n").map((line, index) => ({
    type: "RichTextBlock",
    ...(index === 0 ? {} : { spacing: "none" }),
    inlines: [{ type: "TextRun", text: line.length === 0 ? "\u00a0" : keepSpaces(line), ...(monospace ? { fontType: "monospace" } : {}) }],
  }));
}

function card(text: string, actions: readonly Record<string, unknown>[]): Record<string, unknown> {
  const body = cardParts(text).flatMap((part, index) => {
    const trimmed = index % 2 === 1 ? part : part.replace(/^\n|\n$/g, "");
    return trimmed.length === 0 ? [] : lines(trimmed, index % 2 === 1);
  });
  for (let at = 0; at < actions.length; at += ROW_CONTROLS) {
    body.push({ type: "ActionSet", actions: actions.slice(at, at + ROW_CONTROLS) });
  }
  return {
    contentType: CARD_TYPE,
    content: { type: "AdaptiveCard", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", version: "1.5", body },
  };
}

/** The length of a card without its buttons, as the bytes Teams counts. */
export function cardUnits(text: string): number {
  return JSON.stringify(card(text, [])).length;
}

/**
 * The card attachment, or `undefined` when the controls do not fit. A click brings `threadId` back, because a card
 * posted to a channel starts a thread of its own: the click would name that one, not the place the card was sent to.
 */
export function teamsCard(text: string, controls: readonly ChannelReplyControl[], threadId?: string): Record<string, unknown> | undefined {
  if (controls.length > MAX_CONTROLS) return undefined;
  const actions: Record<string, unknown>[] = [];
  for (const { label, value } of controls) {
    if (typeof label !== "string" || typeof value !== "string" || label.length === 0 || label.length > MAX_LABEL_CHARS) return undefined;
    actions.push({ type: "Action.Submit", title: label, data: { [CONTROL_FIELD]: value, [THREAD_FIELD]: threadId ?? NO_THREAD } });
  }
  return card(text, actions);
}

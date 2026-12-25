// A reply as the bodies of the messages Twilio sends. Every message is billed, so their number is bounded.
import { chunkText } from "../adapter-kit.js";
import { type ChannelTextFormat, renderCard, renderPieces } from "../render.js";
import { TRUNCATION_MARKER } from "../runtime-types.js";
import { replyMessages, SIGNAL_COMMANDS_CODE_UNITS } from "../signal-wire.js";
import type { ChannelReply } from "../types.js";
import type { TwilioChannel } from "./webhook.js";

/** Twilio refuses a longer `Body`. */
export const TWILIO_TEXT_CODE_UNITS = 1_600;

/** The `/approve`, `/deny` and `/answer` lines for a reply's controls, as Signal words them; `undefined` when they are malformed. */
function commandLines(reply: ChannelReply): string | undefined {
  return replyMessages({ ...reply, text: "", card: false }, "plain")
    ?.map((part) => part.message)
    .join("\n");
}

/** The first `max` messages, the last of at most `lastUnits`; it says when the rest was left out. */
function bounded(pieces: readonly string[], max: number, lastUnits = TWILIO_TEXT_CODE_UNITS): readonly string[] {
  if (pieces.length < max || (pieces.length === max && (pieces.at(-1)?.length ?? 0) <= lastUnits)) return pieces;
  const kept = pieces.slice(0, max);
  const room = lastUnits - TRUNCATION_MARKER.length - 1;
  const last = chunkText(kept.pop() ?? "", { maxChars: room })[0] ?? "";
  return [...kept, `${last}\n${TRUNCATION_MARKER}`];
}

function textPieces(reply: ChannelReply, channel: TwilioChannel, format: ChannelTextFormat | undefined): readonly string[] {
  if (format !== "plain" && reply.kind === "final") {
    // SMS shows no formatting; Signal's visible text is the reply without its markup.
    const rendered = renderPieces(channel === "whatsapp" ? "whatsapp" : "signal", reply.text, TWILIO_TEXT_CODE_UNITS);
    if (rendered.length > 0) return rendered.map((piece) => piece.text);
  }
  return chunkText(reply.text, { maxChars: TWILIO_TEXT_CODE_UNITS });
}

/** The length of a card with its reply commands. */
export function cardUnits(text: string): number {
  return text.length + SIGNAL_COMMANDS_CODE_UNITS;
}

export function messageBodies(
  reply: ChannelReply,
  channel: TwilioChannel,
  format: ChannelTextFormat | undefined,
  max: number,
): readonly string[] | undefined {
  if (reply.controls === undefined) return bounded(textPieces(reply, channel, format), max);
  const commands = commandLines(reply);
  if (commands === undefined) return undefined;
  if (reply.card === true) {
    const text = format === "plain" ? reply.text : renderCard(channel === "whatsapp" ? "whatsapp" : "signal", reply.text).text;
    return [`${text}\n\n${commands}`];
  }
  // The commands are never what is left out: they take the last message, or the end of the only one.
  const texts = textPieces(reply, channel, format);
  const pieces = [...(max === 1 ? bounded(texts, 1, TWILIO_TEXT_CODE_UNITS - commands.length - 2) : bounded(texts, max - 1))];
  const joined = [...pieces.splice(-1), commands].join("\n\n");
  return joined.length <= TWILIO_TEXT_CODE_UNITS ? [...pieces, joined] : [...pieces, joined.slice(0, -commands.length - 2), commands];
}

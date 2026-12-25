/**
 * Streaming holdback (plan 271 Task 12): `output` rules run on streamed text before a host sees it. One
 * `model.call` around handler wraps a session turn's provider stream. It releases text only once no
 * later text can change what the rules do with it, so the released text is a prefix of what
 * `applyContentRules` makes of the whole reply. A match longer than the text held back breaks that, so
 * when a rule can have one, the whole reply is checked once more at its end and that result decides.
 * `model.response` then rejects a denied turn, stores the checked text, and records the hits. Judge
 * rules, thinking blocks, and tool-call arguments are not covered.
 */
import type { HookContext, PackageAPI, ProviderEvent, ProviderRequest, TextCitation, TextContent } from "@arnilo/prism";
import {
  addSpans,
  applyContentRules,
  boundDenial,
  type ContentHit,
  type ContentRule,
  type ContentScanResult,
  GUARDRAIL_CONTENT_PRIORITY,
  type MatchTally,
  matchSpans,
  replaceSpans,
  unscannedMarker,
} from "./content.js";
import type { ContentDetector } from "./detectors/index.js";
import { normalizeForScan } from "./normalize.js";

/** Default longest match a rule with a config `pattern` is held back for, in characters. */
export const DEFAULT_HOLDBACK_CHARS = 512;

/**
 * A rescan waits until the new text is this share of the held text (1/8). A long unfinished match then
 * costs a constant number of scans per character, not one scan of the whole hold per delta.
 */
const RESCAN_SHARE = 8;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * The first index a match may still be unfinished at. A match attempt that starts earlier has read all
 * it can read: it would be longer than the longest match, or hold a space further in than any match does.
 */
function unfinishedFrom(text: string, longest: number, spacedPrefix: number): number {
  const floor = Math.max(0, text.length - longest);
  let run = text.length;
  while (run > floor && !/\s/.test(text[run - 1] ?? "")) run -= 1;
  return Math.max(floor, run - spacedPrefix);
}

/** One matcher over text that arrives in pieces: text in, the same text with decided matches replaced out. */
class MatcherStream {
  tally: MatchTally = { count: 0 };
  /** Released context the lookbehinds need, then the held text. */
  private raw = "";
  private released = 0;
  /** Index in the normalized `raw` the next match may start at. */
  private next = 0;
  private unscanned = 0;

  constructor(
    readonly rule: ContentRule,
    private readonly matcher: ContentDetector,
    private readonly holdbackChars: number,
  ) {}

  get holds(): boolean {
    return this.raw.length > this.released;
  }

  /** Adds `text` and returns what can go on; `last` ends the text and returns the rest. */
  push(text: string, last: boolean): string {
    this.raw += text;
    this.unscanned += text.length;
    if (!last && this.unscanned * RESCAN_SHARE < this.raw.length - this.released) return "";
    this.unscanned = 0;
    const { raw, matcher } = this;
    const view = normalizeForScan(raw);
    const longest = matcher.maxMatchChars ?? this.holdbackChars;
    const unfinished = last ? undefined : unfinishedFrom(view.text, longest, matcher.maxSpacedPrefix ?? longest);
    const { spans, next } = matchSpans(matcher, view, {
      next: this.next,
      released: this.released,
      ...(unfinished !== undefined ? { unfinished } : {}),
    });
    this.tally = addSpans(this.tally, matcher, spans);
    const original = (index: number): number => view.map?.[index] ?? index;
    let end = last ? raw.length : original(next);
    // Never cut a surrogate pair in two.
    if (end > 0 && isLowSurrogate(raw.charCodeAt(end)) && isHighSurrogate(raw.charCodeAt(end - 1))) end -= 1;
    end = Math.max(end, this.released, spans.at(-1)?.to ?? 0);
    const out = replaceSpans(raw, spans, this.rule.marker, this.released, end);
    // Keep the lookbehind context, cut at the start of an original character.
    let keep = last ? view.text.length : Math.max(0, next - (matcher.maxLookbehind ?? (matcher.maxMatchChars ? 1 : longest)));
    while (keep > 0 && original(keep - 1) === original(keep)) keep -= 1;
    const dropped = last ? raw.length : original(keep);
    this.raw = raw.slice(dropped);
    this.released = end - dropped;
    this.next = last ? 0 : next - keep;
    return out;
  }
}

/** The `output` pattern and detector rules over one turn's text, block by block. */
export class OutputTextScan {
  /** Set by the first `deny` hit; the turn releases nothing after it. */
  denied: ContentHit | undefined;
  private readonly flags: readonly MatcherStream[];
  private readonly denies: readonly MatcherStream[];
  private readonly redacts: readonly MatcherStream[];
  private seen = 0;
  private withheld = 0;
  /** This block's characters past the scan bound. */
  private blockWithheld = 0;
  /** A high surrogate waiting for its pair. */
  private half = "";
  /** A match can be longer than what the streams hold back, so `finish` checks the whole turn. */
  private readonly openEnded: boolean;
  /** The turn's original text up to the scan bound, by block; kept only when `openEnded`. */
  private readonly blocks: { text: string; withheld: number }[] = [];
  private inBlock = false;
  private whole: ContentScanResult | undefined;

  constructor(
    private readonly rules: readonly ContentRule[],
    private readonly maxScanChars: number,
    holdbackChars: number,
  ) {
    const streams = (action: ContentRule["action"]) =>
      rules
        .filter((rule) => rule.action === action)
        .flatMap((rule) => rule.matchers.map((matcher) => new MatcherStream(rule, matcher, holdbackChars)));
    this.flags = streams("flag");
    this.denies = streams("deny");
    this.redacts = streams("redact");
    this.openEnded = rules.some((rule) => rule.matchers.some((matcher) => matcher.openEnded || matcher.maxMatchChars === undefined));
  }

  /** Text of the current block not released yet. */
  get holds(): boolean {
    return this.half !== "" || this.blockWithheld > 0 || [...this.denies, ...this.redacts].some((stream) => stream.holds);
  }

  /** Adds a delta of the current text block; returns the text that may be shown now. */
  push(delta: string): string {
    if (this.openEnded && !this.inBlock) this.blocks.push({ text: "", withheld: 0 });
    this.inBlock = true;
    let text = this.half + delta;
    this.half = "";
    if (isHighSurrogate(text.charCodeAt(text.length - 1))) {
      this.half = text.slice(-1);
      text = text.slice(0, -1);
    }
    return this.add(text, false);
  }

  /** Ends the current text block; returns the rest of its text. */
  endBlock(): string {
    const rest = this.half;
    this.half = "";
    let out = this.add(rest, true);
    const withholder = this.rules.find((rule) => rule.action === "redact");
    if (this.blockWithheld > 0 && withholder && !this.denied) out += unscannedMarker(withholder, this.blockWithheld);
    this.blockWithheld = 0;
    this.inBlock = false;
    return out;
  }

  /**
   * Checks the whole turn when a match can be longer than what was held back: such a match was released
   * in part, unseen. The result replaces what the streams found. Call after the last block ended.
   */
  finish(): void {
    if (this.denied || !this.openEnded) return;
    // The kept text never passes the scan bound; `sizes` and `hits` add what is past it.
    const whole = applyContentRules(
      this.rules,
      this.blocks.map((block) => block.text),
      this.maxScanChars,
    );
    if (whole.denied) this.denied = { ...whole.denied, truncated: this.withheld > 0, ...this.sizes() };
    else this.whole = whole;
  }

  /** The turn's text by block, when `finish` checked it; the released text otherwise stands. */
  get finalTexts(): readonly string[] | undefined {
    const withholder = this.rules.find((rule) => rule.action === "redact");
    return this.whole?.texts.map((text, index) => {
      const withheld = this.blocks[index]?.withheld ?? 0;
      return withheld > 0 && withholder ? text + unscannedMarker(withholder, withheld) : text;
    });
  }

  /** The turn's hits, as `applyContentRules` orders them. Call after the last block ended, and after `finish`. */
  hits(): readonly ContentHit[] {
    const truncated = this.withheld > 0;
    const sizes = this.sizes();
    const withholder = this.rules.find((rule) => rule.action === "redact");
    const hits: ContentHit[] = [];
    for (const action of ["flag", "redact"] as const) {
      for (const rule of this.rules) {
        if (rule.action !== action) continue;
        const found = this.tally(rule);
        if (truncated && rule === withholder) hits.push({ rule, ...found, truncated, ...sizes, unscannedChars: this.withheld });
        else if (found.count > 0) hits.push({ rule, ...found, truncated, ...sizes });
        else if (truncated) hits.push({ rule, count: 0, truncated, outcome: "truncated", ...sizes });
      }
    }
    return hits;
  }

  private add(text: string, last: boolean): string {
    if (this.denied) return "";
    // Past the bound nothing is scanned, so nothing is shown: the block's end adds the unscanned marker.
    const room = this.withheld > 0 ? 0 : this.maxScanChars - this.seen;
    const over = Math.max(0, text.length - room);
    this.seen += text.length;
    this.withheld += over;
    this.blockWithheld += over;
    const scanned = over > 0 ? text.slice(0, room) : text;
    const block = this.blocks.at(-1);
    if (block && this.inBlock) {
      block.text += scanned;
      block.withheld += over;
    }
    const out = this.run(scanned, last || over > 0);
    if (this.denied || over === 0) return out;
    const failClosed = this.rules.find((rule) => rule.action === "deny");
    if (!failClosed) return out;
    this.denied = { ...boundDenial(failClosed, this.maxScanChars), ...this.sizes() };
    return "";
  }

  /** Flag rules read the original text and hold nothing; deny rules pass it on unchanged to the redact rules. */
  private run(text: string, last: boolean): string {
    for (const stream of this.flags) stream.push(text, last);
    let out = text;
    for (const stream of this.denies) {
      out = stream.push(out, last);
      if (stream.tally.count === 0) continue;
      this.denied = { rule: stream.rule, ...stream.tally, truncated: this.withheld > 0, ...this.sizes() };
      return "";
    }
    for (const stream of this.redacts) out = stream.push(out, last);
    return out;
  }

  private tally(rule: ContentRule): MatchTally {
    if (this.whole) {
      const hit = this.whole.hits.find((found) => found.rule === rule);
      return { count: hit?.count ?? 0, ...(hit?.entropy ? { entropy: hit.entropy } : {}) };
    }
    let count = 0;
    let entropy: MatchTally["entropy"];
    for (const stream of [...this.flags, ...this.redacts]) {
      if (stream.rule !== rule) continue;
      count += stream.tally.count;
      if ((stream.tally.entropy?.bits ?? 0) > (entropy?.bits ?? 0)) entropy = stream.tally.entropy;
    }
    return { count, ...(entropy ? { entropy } : {}) };
  }

  private sizes(): Pick<ContentHit, "scannedChars" | "totalChars"> {
    return this.withheld > 0 ? { scannedChars: this.seen - this.withheld, totalChars: this.seen } : {};
  }
}

/** What the stream check decided about one turn. */
export interface HeldTurn {
  readonly denied?: ContentHit;
  readonly hits: readonly ContentHit[];
  /** The text the turn released. */
  readonly text: string;
  /** What the turn's text blocks must become, when the check at its end decided them. */
  readonly finalTexts?: readonly string[];
}

/** The finished stream checks `model.response` picks up. */
export interface OutputHoldback {
  /** The run's last finished turn, once; `undefined` when its stream was not checked to the end. */
  take(runId: string): HeldTurn | undefined;
}

/** The citation as counted from `by` characters later in the text. */
function movedBack(citation: TextCitation, by: number): TextCitation {
  return {
    ...citation,
    ...(citation.start === undefined ? {} : { start: citation.start - by }),
    ...(citation.end === undefined ? {} : { end: citation.end - by }),
  };
}

/**
 * `source` with its text checked by `scan`. Text is held until it is decided, and a tool-call delta waits
 * behind held text. An `error` event, an abort, or a throw drops the held text: it may be half a secret.
 * After a deny the rest of the stream is read for its usage only.
 */
async function* holdStream(
  source: AsyncIterable<ProviderEvent>,
  scan: OutputTextScan,
  signal: AbortSignal | undefined,
  settle: (turn: HeldTurn) => void,
): AsyncGenerator<ProviderEvent> {
  const text = (value: string): ProviderEvent => ({ type: "content_delta", content: { type: "text", text: value } });
  const shown: string[] = [];
  let waiting: ProviderEvent[] = [];
  let started = false;
  let inBlock = false;
  let blockShown = false;

  // Citations wait until the text they support is shown, and are dropped once a rule changed any text of the turn.
  let cited: { readonly at: number; readonly citations: readonly TextCitation[] }[] = [];
  let pushed = 0;
  let behind = "";
  let altered = false;
  const takeCitations = (): readonly ProviderEvent[] => {
    const at = pushed - behind.length;
    const ready = altered ? [] : cited.filter((entry) => entry.at <= at);
    cited = altered ? [] : cited.filter((entry) => entry.at > at);
    return ready.map((entry) => ({
      type: "content_delta",
      content: {
        type: "text",
        text: "",
        citations: entry.citations.map((citation) => movedBack(citation, at - entry.at)),
      },
    }));
  };
  const show = (value: string): ProviderEvent => {
    if (behind.startsWith(value)) behind = behind.slice(value.length);
    else altered = true;
    shown.push(value);
    started = true;
    blockShown = true;
    return text(value);
  };
  /** The events that end the current text block, or that a deny leaves; `last` also ends the turn. */
  const flush = (last: boolean): readonly ProviderEvent[] => {
    const rest = scan.endBlock();
    if (last) scan.finish();
    if (scan.denied) return refuse(scan.denied);
    const out: ProviderEvent[] = [];
    // A block of empty deltas stays one, so the turn still counts as started.
    if (rest || (inBlock && !blockShown)) out.push(show(rest));
    if (behind) altered = true;
    behind = "";
    out.push(...takeCitations());
    out.push(...waiting);
    waiting = [];
    inBlock = false;
    blockShown = false;
    return out;
  };
  const settleChecked = (): void => {
    const { finalTexts } = scan;
    settle({ hits: scan.hits(), text: shown.join(""), ...(finalTexts ? { finalTexts } : {}) });
  };
  const refuse = (denied: ContentHit): readonly ProviderEvent[] => {
    waiting = [];
    settle({ denied, hits: [denied], text: shown.join("") });
    if (started) return [];
    // The kernel runs `model.response`, which rejects the turn, only for a turn that started.
    started = true;
    return [{ type: "message_start" }];
  };

  const addText = function* ({ text: added, citations }: TextContent): Generator<ProviderEvent> {
    // Offsets count from the start of their own delta.
    if (citations?.length)
      cited.push({ at: pushed + added.length, citations: citations.map((citation) => movedBack(citation, added.length)) });
    if (added || !citations?.length) {
      inBlock = true;
      pushed += added.length;
      behind += added;
      const ready = scan.push(added);
      if (scan.denied) yield* refuse(scan.denied);
      else if (ready) yield show(ready);
    }
    if (!scan.denied) yield* takeCitations();
  };

  for await (const event of source) {
    // The kernel checks the signal per event it receives, and it receives none while text is held.
    signal?.throwIfAborted();
    if (event.type === "error") {
      yield event;
      return;
    }
    if (event.type === "usage" || event.type === "message_start" || event.type === "continuation_required") {
      if (event.type === "message_start") started = true;
      yield event;
      continue;
    }
    if (scan.denied && event.type !== "done") continue;
    if (event.type === "content_delta" && event.content.type === "text") {
      yield* addText(event.content);
      continue;
    }
    if (event.type === "tool_call_delta") {
      if (scan.holds) waiting.push(event);
      else {
        started = true;
        yield event;
      }
      continue;
    }
    if (!scan.denied) yield* flush(event.type === "done");
    if (event.type === "done") {
      if (!scan.denied) settleChecked();
      yield event;
      return;
    }
    if (scan.denied) continue;
    started = true;
    yield event;
  }
  signal?.throwIfAborted();
  if (scan.denied) return;
  yield* flush(true);
  if (!scan.denied) settleChecked();
}

/**
 * Registers the stream check when an `output` rule can `deny` or `redact` by pattern or detector.
 * `flag` rules alone change nothing a host sees, so they stay on `model.response`.
 */
export function installOutputHoldback(
  prism: PackageAPI<unknown>,
  options: { readonly rules: readonly ContentRule[]; readonly maxScanChars: number; readonly holdbackChars: number },
): OutputHoldback | undefined {
  const rules = options.rules.filter((rule) => rule.stage === "output" && rule.judge === undefined);
  if (!rules.some((rule) => rule.action !== "flag")) return undefined;
  const turns = new Map<string, HeldTurn>();
  prism.hooks.on(
    "model.call",
    async (
      request: ProviderRequest,
      next: (request: ProviderRequest) => Promise<AsyncIterable<ProviderEvent>>,
      context: HookContext,
    ): Promise<AsyncIterable<ProviderEvent>> => {
      // A package's side call is not shown to the host, and it carries the active run's id.
      if (request.origin?.kind === "package") return next(request);
      // A retry or an interrupted turn leaves its result behind; it must not judge this call.
      turns.delete(context.runId);
      const scan = new OutputTextScan(rules, options.maxScanChars, options.holdbackChars);
      return holdStream(await next(request), scan, request.signal, (turn) => void turns.set(context.runId, turn));
    },
    { priority: GUARDRAIL_CONTENT_PRIORITY },
  );
  const forget = (_event: unknown, context: HookContext) => void turns.delete(context.runId);
  prism.hooks.on("run.completed", forget);
  prism.hooks.on("run.failed", forget);
  prism.hooks.on("run.suspended", forget);
  return {
    take(runId) {
      const turn = turns.get(runId);
      turns.delete(runId);
      return turn;
    },
  };
}

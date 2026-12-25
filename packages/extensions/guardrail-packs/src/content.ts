/**
 * Content-stage rules (plan 237 Task 2): `input` on `run.input`, `output` on `model.response`, and
 * `tool_result` on `tool.result`. A rule matches a pattern or a named detector across the item's text
 * and can `deny`, `redact`, or `flag`. Every stage shares one routine (`applyContentRules`); records
 * carry rule ids and counts, never the matched text.
 */
import {
  type ContentBlock,
  type GuardrailRecord,
  type GuardrailRecordStage,
  guardrailRefusalText,
  type HookContext,
  type JsonValue,
  type Message,
  type PackageAPI,
  type ToolResult,
  UNTRUSTED_EXTERNAL_TRUST,
} from "@arnilo/prism";
import type { GuardrailRule, GuardrailRuleStage } from "./contracts.js";
import { CONTENT_DETECTOR_IDS, CONTENT_DETECTORS, type ContentDetector } from "./detectors/index.js";
import { type JudgeRunner, type JudgeVerdict, type ResolvedJudge, resolveJudge } from "./judge.js";
import { type NormalizedText, normalizeForScan, originalSpan } from "./normalize.js";
import { GuardrailPackError } from "./packs/errors.js";
import { compilePattern } from "./patterns.js";
import { boundTexts } from "./scan-bound.js";
import type { OutputHoldback } from "./stream.js";

/** Content transforms run before every priority-0 handler on the same hook, whatever the load order. */
export const GUARDRAIL_CONTENT_PRIORITY = 10_000;
/** Default characters scanned per item (one run input, one assistant message, or one tool result). */
export const DEFAULT_MAX_SCAN_CHARS = 256 * 1024;

export type ContentStage = Exclude<GuardrailRuleStage, "tool_call">;
export type ContentAction = "deny" | "redact" | "flag";

const MAX_DETECTORS_PER_RULE = 16;
const MAX_ALSO_SCAN_TOOLS = 16;
const MAX_VALUE_SCAN_DEPTH = 8;
const MAX_VALUE_SCAN_STRINGS = 4096;
const MAX_TRACKED_RUNS = 1024;

const RECORD_STAGE: Readonly<Record<ContentStage, GuardrailRecordStage>> = {
  input: "input",
  output: "output",
  tool_result: "tool_output",
};

/** A compiled content rule. Matchers are global regexes, used synchronously, so a shared `lastIndex` is safe. */
export interface ContentRule {
  readonly packId: string;
  readonly ruleId: string;
  readonly name: string;
  readonly stage: ContentStage;
  readonly action: ContentAction;
  readonly reason: string;
  readonly marker: string;
  readonly matchers: readonly ContentDetector[];
  readonly tools?: readonly string[];
  readonly untrustedOnly: boolean;
  readonly alsoScanTools?: readonly string[];
  /** A model-judged rule (plan 237 Task 3): no matchers, one judge call per item. */
  readonly judge?: ResolvedJudge;
}

export function isContentStage(stage: unknown): stage is ContentStage {
  return stage === "input" || stage === "output" || stage === "tool_result";
}

/** Validates a content-stage rule (fail closed). `name` is the `pack:<pack>/<rule>` identity. */
export function resolveContentRule(
  packId: string,
  rule: GuardrailRule,
  stage: ContentStage,
  name: string,
  reason: string,
  tools: readonly string[] | undefined,
): ContentRule {
  const where = `guardrail pack "${packId}" rule "${rule.id}"`;
  const action = rule.action ?? "deny";
  if (action !== "deny" && action !== "redact" && action !== "flag") {
    throw new GuardrailPackError(`${where} on stage "${stage}" action must be "deny", "redact", or "flag" ("${action}" is tool_call only)`);
  }
  if (rule.deny !== undefined) throw new GuardrailPackError(`${where} on stage "${stage}" cannot use a "deny" predicate`);
  if (rule.argPath !== undefined) throw new GuardrailPackError(`${where} on stage "${stage}" cannot use "argPath"`);
  if (tools !== undefined && stage !== "tool_result")
    throw new GuardrailPackError(`${where} "tool" applies to tool_call and tool_result only`);
  const hasPattern = rule.pattern !== undefined;
  const hasDetector = rule.detector !== undefined;
  const hasJudge = rule.judge !== undefined;
  if (Number(hasPattern) + Number(hasDetector) + Number(hasJudge) !== 1) {
    throw new GuardrailPackError(`${where} requires exactly one of "pattern", "detector", or "judge"`);
  }
  if (hasJudge && action === "redact") {
    throw new GuardrailPackError(`${where} judge rule action must be "deny" or "flag": a judge finds no span to redact`);
  }
  const judge = hasJudge ? resolveJudge(where, rule.judge) : undefined;
  const matchers = hasJudge
    ? []
    : hasPattern
      ? [{ id: "pattern", pattern: compilePattern(where, rule.pattern as string | RegExp, true) }]
      : detectorMatchers(where, rule.detector);
  if (rule.untrustedOnly !== undefined && typeof rule.untrustedOnly !== "boolean") {
    throw new GuardrailPackError(`${where} untrustedOnly must be a boolean`);
  }
  const untrustedOnly = rule.untrustedOnly === true;
  if (untrustedOnly && stage !== "tool_result") throw new GuardrailPackError(`${where} "untrustedOnly" applies to tool_result only`);
  let alsoScanTools: readonly string[] | undefined;
  if (rule.alsoScanTools !== undefined) {
    if (!untrustedOnly) throw new GuardrailPackError(`${where} "alsoScanTools" requires "untrustedOnly"`);
    const list = rule.alsoScanTools;
    if (
      !Array.isArray(list) ||
      list.length > MAX_ALSO_SCAN_TOOLS ||
      list.some((tool: unknown) => typeof tool !== "string" || !tool.trim())
    ) {
      throw new GuardrailPackError(`${where} alsoScanTools must be an array of at most ${MAX_ALSO_SCAN_TOOLS} tool names`);
    }
    alsoScanTools = [...list];
  }
  return {
    packId,
    ruleId: rule.id,
    name,
    stage,
    action,
    reason,
    marker: `[redacted:${rule.id}]`,
    matchers,
    untrustedOnly,
    ...(tools ? { tools } : {}),
    ...(alsoScanTools ? { alsoScanTools } : {}),
    ...(judge ? { judge } : {}),
  };
}

/** Resolves a rule's `detector` name(s) to private copies of the catalog entries (fail closed). */
export function detectorMatchers(where: string, detector: unknown): readonly ContentDetector[] {
  const names = typeof detector === "string" ? [detector] : detector;
  if (!Array.isArray(names) || names.length === 0 || names.length > MAX_DETECTORS_PER_RULE) {
    throw new GuardrailPackError(`${where} detector must be a detector name or a non-empty array of at most ${MAX_DETECTORS_PER_RULE}`);
  }
  return names.map((name: unknown) => {
    const found = typeof name === "string" ? CONTENT_DETECTORS.get(name) : undefined;
    if (!found) {
      throw new GuardrailPackError(
        `${where} names unknown detector "${String(name)}"; known detectors: ${CONTENT_DETECTOR_IDS.join(", ")}`,
      );
    }
    // A private copy per rule: `lastIndex` is per-RegExp state.
    return { ...found, pattern: new RegExp(found.pattern.source, found.pattern.flags) };
  });
}

/** What an entropy detector found: its id and its highest bits per character, never the matched text. */
export interface EntropyFinding {
  readonly detector: string;
  readonly bits: number;
}

/** One fired rule on one item, or one rule's record of a truncated scan that found nothing. */
export interface ContentHit {
  readonly rule: ContentRule;
  readonly count: number;
  readonly truncated: boolean;
  /**
   * What was applied, when not the rule's action: a judge failure under `onError: "allow"` is `allow`;
   * a truncated scan that found nothing is `truncated` (plan 244 Task 5).
   */
  readonly outcome?: ContentAction | "allow" | "truncated";
  /** The record's reason, when not the rule's: a `deny` past the scan bound names the bound. */
  readonly reason?: string;
  /** Characters scanned and in the item, on a truncated scan. */
  readonly scannedChars?: number;
  readonly totalChars?: number;
  /** Characters a `redact` rule withheld unscanned. */
  readonly unscannedChars?: number;
  /** The highest-entropy match of an entropy detector, by detector id and bits per character. */
  readonly entropy?: EntropyFinding;
  /** A judge rule's answer: never the raw reply, never the content. */
  readonly judge?: Pick<JudgeVerdict, "path" | "probability" | "error">;
}

export interface ContentScanResult {
  /** The item's texts after redaction (same length and order as the input). */
  readonly texts: readonly string[];
  readonly changed: boolean;
  readonly hits: readonly ContentHit[];
  /** The first `deny` rule that matched, or failed closed past the bound; nothing else is applied when set. */
  readonly denied?: ContentHit;
  /** The `redact` rule whose marker replaced the unscanned part; the caller withholds what it did not collect. */
  readonly withheldBy?: ContentRule;
}

export interface ApplyContentRulesOptions {
  /** The caller stopped collecting texts at a limit (a value walk's depth or string count). */
  readonly truncated?: boolean;
}

/** `[redacted:<rule id>:unscanned <n> chars]`: what a `redact` rule puts in place of unscanned content. */
export function unscannedMarker(rule: ContentRule, chars: number): string {
  return `[redacted:${rule.ruleId}:unscanned ${chars} chars]`;
}

/** The hit of a `deny` rule that fails closed on content past the scan bound. */
export function boundDenial(rule: ContentRule, maxChars: number): ContentHit {
  return { rule, count: 0, truncated: true, reason: `content exceeds the guardrail scan bound (maxScanChars ${maxChars})` };
}

/**
 * The shared "apply rules to text" routine. Scans at most `maxChars` characters across `texts`
 * (`boundTexts`). `deny` rules run first, then `flag` rules, then `redact` rules in order. Matching runs
 * on the normalized text (`normalizeForScan`); a redaction replaces the original characters of each match.
 *
 * Past the bound (plan 244 Task 5) nothing passes unrecorded: a `deny` rule with no hit in the scanned
 * part denies the item, the first `redact` rule replaces each unscanned tail with `unscannedMarker`,
 * and every other rule that found nothing returns a `truncated` hit, so each emits a record.
 */
export function applyContentRules(
  rules: readonly ContentRule[],
  texts: readonly string[],
  maxChars: number,
  options: ApplyContentRulesOptions = {},
): ContentScanResult {
  const bound = boundTexts(texts, maxChars, options.truncated === true);
  const { truncated } = bound;
  const scanned = [...bound.scanned];
  const sizes = truncated ? { scannedChars: bound.scannedChars, totalChars: bound.totalChars } : {};
  const nothingFound = (rule: ContentRule): ContentHit => ({ rule, count: 0, truncated: true, outcome: "truncated", ...sizes });
  // Every rule matches the normalized text (plan 244 Task 4); a redaction maps back to the original span.
  const normalized: NormalizedText[] = scanned.map((text) => normalizeForScan(text));
  const hits: ContentHit[] = [];
  const denyRules = rules.filter((rule) => rule.action === "deny");
  for (const rule of denyRules) {
    const found = tallyMatches(rule.matchers, normalized);
    if (found.count > 0) {
      const hit: ContentHit = { rule, ...found, truncated, ...sizes };
      return { texts, changed: false, hits: [hit], denied: hit };
    }
  }
  const failClosed = truncated ? denyRules[0] : undefined;
  if (failClosed) {
    const hit: ContentHit = { ...boundDenial(failClosed, maxChars), ...sizes };
    return { texts, changed: false, hits: [hit], denied: hit };
  }
  for (const rule of rules) {
    if (rule.action !== "flag") continue;
    const found = tallyMatches(rule.matchers, normalized);
    if (found.count > 0) hits.push({ rule, ...found, truncated, ...sizes });
    else if (truncated) hits.push(nothingFound(rule));
  }
  let changed = false;
  let withheldBy: ContentRule | undefined;
  for (const rule of rules) {
    if (rule.action !== "redact") continue;
    let found: MatchTally = { count: 0 };
    for (let index = 0; index < scanned.length; index += 1) {
      for (const matcher of rule.matchers) {
        const text = scanned[index] ?? "";
        const view = normalized[index] ?? normalizeForScan(text);
        const { spans } = matchSpans(matcher, view);
        if (spans.length === 0) continue;
        found = addSpans(found, matcher, spans);
        scanned[index] = replaceSpans(text, spans, rule.marker);
        normalized[index] = normalizeForScan(scanned[index] as string);
      }
    }
    const withholds = truncated && withheldBy === undefined;
    if (withholds) withheldBy = rule;
    if (found.count > 0 || withholds) {
      changed = true;
      const unscannedChars = withholds ? bound.totalChars - bound.scannedChars : 0;
      hits.push({ rule, ...found, truncated, ...sizes, ...(unscannedChars > 0 ? { unscannedChars } : {}) });
    } else if (truncated) hits.push(nothingFound(rule));
  }
  const out = !changed
    ? texts
    : scanned.map((text, index) => {
        const tail = bound.tails[index] ?? "";
        if (!tail) return text;
        return withheldBy ? text + unscannedMarker(withheldBy, tail.length) : text + tail;
      });
  return { texts: out, changed, hits, ...(withheldBy ? { withheldBy } : {}) };
}

/** One accepted match, as a span of the original text. */
export interface MatchSpan {
  readonly from: number;
  readonly to: number;
  /** Set by an entropy detector only. */
  readonly bits?: number;
}

/** `text` between `from` and `to`, with each span replaced by `marker`. */
export function replaceSpans(text: string, spans: readonly MatchSpan[], marker: string, from = 0, to = text.length): string {
  let out = "";
  let cursor = from;
  for (const span of spans) {
    out += text.slice(cursor, span.from) + marker;
    cursor = span.to;
  }
  return out + text.slice(cursor, to);
}

/** Where a scan of text that is still arriving picks up, and where it must stop. */
export interface ScanWindow {
  /** Index in the normalized text the next match may start at. */
  readonly next: number;
  /** Original-text index everything before which is decided. */
  readonly released: number;
  /** Normalized index from which a match may still be unfinished; absent once the text is complete. */
  readonly unfinished?: number;
}

/**
 * Accepted, non-empty matches of `matcher` in the normalized view, as original-text spans in order.
 * With a `window`, only the matches no later text can change; `next` is where the following scan
 * starts, so scanning a text in pieces finds exactly what one scan of the whole finds.
 */
export function matchSpans(
  matcher: ContentDetector,
  view: NormalizedText,
  window: ScanWindow = { next: 0, released: 0 },
): { readonly spans: readonly MatchSpan[]; readonly next: number } {
  const spans: MatchSpan[] = [];
  const regex = matcher.pattern;
  regex.lastIndex = window.next;
  let { next, released: last, unfinished } = window;
  for (let match = regex.exec(view.text); match !== null; match = regex.exec(view.text)) {
    // A match that reaches the end can still grow, or be refused by what follows.
    if (unfinished !== undefined && (match.index >= unfinished || regex.lastIndex >= view.text.length)) {
      unfinished = Math.min(unfinished, match.index);
      break;
    }
    if (match[0].length === 0) regex.lastIndex += 1;
    next = regex.lastIndex;
    if (match[0].length === 0) continue;
    if (matcher.accept && !matcher.accept(match[0])) continue;
    const [from, to] = originalSpan(view, match.index, match.index + match[0].length);
    // Two normalized matches can share one original character (an NFKC expansion); never overlap.
    if (from < last) continue;
    const bits = matcher.entropy?.(match[0]);
    spans.push({ from, to, ...(bits !== undefined ? { bits } : {}) });
    last = to;
  }
  return { spans, next: unfinished === undefined ? view.text.length : Math.max(next, unfinished) };
}

/** How often a rule's matchers matched, and the highest-entropy match among them. */
export interface MatchTally {
  readonly count: number;
  readonly entropy?: EntropyFinding;
}

/** `tally` with one matcher's spans added. */
export function addSpans(tally: MatchTally, matcher: ContentDetector, spans: readonly MatchSpan[]): MatchTally {
  let { entropy } = tally;
  for (const { bits } of spans) if (bits !== undefined && bits > (entropy?.bits ?? 0)) entropy = { detector: matcher.id, bits };
  return { count: tally.count + spans.length, ...(entropy ? { entropy } : {}) };
}

/** Runs every matcher over every text. */
export function tallyMatches(matchers: readonly ContentDetector[], texts: readonly NormalizedText[]): MatchTally {
  let tally: MatchTally = { count: 0 };
  for (const view of texts) {
    if (!view.text) continue;
    for (const matcher of matchers) tally = addSpans(tally, matcher, matchSpans(matcher, view).spans);
  }
  return tally;
}

/** The record fields of an entropy hit: `detector`, and `entropy` rounded to one decimal. */
export function entropyMetadata(entropy: EntropyFinding | undefined): { readonly detector?: string; readonly entropy?: number } {
  return entropy ? { detector: entropy.detector, entropy: Math.round(entropy.bits * 10) / 10 } : {};
}

function hitRecord(hit: ContentHit, version: number): GuardrailRecord {
  const { rule } = hit;
  const outcome = hit.outcome ?? rule.action;
  return {
    guardrail: rule.name,
    stage: RECORD_STAGE[rule.stage],
    // A `redact` or `flag` must not read as a denial in the timeline or the `guardrail_pack` scorer.
    action: outcome === "deny" ? "block" : "allow",
    reason: hit.reason ?? rule.reason,
    metadata: {
      pack: rule.packId,
      rule: rule.ruleId,
      version,
      outcome,
      count: hit.count,
      ...entropyMetadata(hit.entropy),
      ...(hit.truncated ? { truncated: true } : {}),
      ...(hit.scannedChars !== undefined ? { scannedChars: hit.scannedChars } : {}),
      ...(hit.totalChars !== undefined ? { totalChars: hit.totalChars } : {}),
      ...(hit.unscannedChars !== undefined ? { unscannedChars: hit.unscannedChars } : {}),
      ...(hit.judge
        ? {
            judge: {
              path: hit.judge.path,
              ...(hit.judge.probability !== undefined ? { probability: hit.judge.probability } : {}),
              ...(hit.judge.error !== undefined ? { error: hit.judge.error } : {}),
            },
          }
        : {}),
    },
  };
}

/** Judge rules' hits on one item, all asked in parallel; the first `deny` (in rule order) wins. */
async function judgeItem(
  runner: JudgeRunner | undefined,
  rules: readonly ContentRule[],
  texts: readonly string[],
  context: HookContext,
): Promise<{ readonly hits: readonly ContentHit[]; readonly denied?: ContentHit }> {
  const judged = rules.flatMap((rule) => (rule.judge ? [{ rule, judge: rule.judge }] : []));
  if (!runner || judged.length === 0) return { hits: [] };
  const text = texts.filter(Boolean).join("\n");
  if (!text) return { hits: [] };
  const verdicts = await Promise.all(
    judged.map(({ rule, judge }) =>
      runner.judge({
        judge,
        ruleName: rule.name,
        stage: rule.stage,
        text,
        runId: context.runId,
        ...(context.session ? { session: context.session } : {}),
        signal: context.signal,
      }),
    ),
  );
  const hits: ContentHit[] = [];
  let denied: ContentHit | undefined;
  verdicts.forEach((verdict, index) => {
    const { rule, judge: config } = judged[index] ?? {};
    if (!rule || !config) return;
    if (verdict.answer === "no") {
      // The judge saw only the first `maxInputChars`: the record makes that window visible (plan 244 Task 5).
      if (verdict.truncated) hits.push({ rule, count: 0, truncated: true, outcome: "truncated", judge: { path: verdict.path } });
      return;
    }
    const judge = {
      path: verdict.path,
      ...(verdict.probability !== undefined ? { probability: verdict.probability } : {}),
      ...(verdict.error !== undefined ? { error: verdict.error } : {}),
    };
    const outcome: ContentHit["outcome"] = verdict.answer === "yes" ? rule.action : config.onError === "deny" ? "deny" : "allow";
    const hit: ContentHit = { rule, count: 1, truncated: verdict.truncated, outcome, judge };
    hits.push(hit);
    if (outcome === "deny" && !denied) denied = hit;
  });
  return denied ? { hits, denied } : { hits };
}

function emitHits(
  context: HookContext,
  hits: readonly ContentHit[],
  versions: ReadonlyMap<string, number>,
  tool?: { readonly toolCallId: string; readonly toolName: string },
): void {
  for (const hit of hits) {
    const record = hitRecord(hit, versions.get(hit.rule.packId) ?? 1);
    context.emit("guardrail.decision", { ...(tool ?? {}), record } as unknown as JsonValue);
  }
}

function refusal(hit: ContentHit, versions: ReadonlyMap<string, number>): string {
  const record = hitRecord(hit, versions.get(hit.rule.packId) ?? 1);
  return guardrailRefusalText(record) ?? `Blocked by guardrail rule ${hit.rule.name}`;
}

// --- per-stage text extraction ---------------------------------------------------------------

function messageTexts(messages: readonly Message[]): string[] {
  const texts: string[] = [];
  for (const message of messages) for (const block of message.content) if (block.type === "text") texts.push(block.text);
  return texts;
}

/** `block` with checked text. Citations point into the text by position, so changed text loses them. */
function withText(block: Extract<ContentBlock, { type: "text" }>, text: string): ContentBlock {
  if (text === block.text) return block;
  const { citations: _citations, ...rest } = block;
  return { ...rest, text };
}

function rebuildMessages(messages: readonly Message[], texts: readonly string[]): Message[] {
  let cursor = 0;
  return messages.map((message) => {
    if (!message.content.some((block) => block.type === "text")) return message;
    const content = message.content.map((block): ContentBlock => (block.type === "text" ? withText(block, texts[cursor++] ?? "") : block));
    return { ...message, content };
  });
}

interface ValueWalk {
  readonly out: string[];
  truncated: boolean;
}

function collectValueStrings(value: unknown, walk: ValueWalk, depth: number): void {
  if (depth > MAX_VALUE_SCAN_DEPTH) {
    if (value !== null && typeof value === "object") walk.truncated = true;
    else if (typeof value === "string") walk.truncated = true;
    return;
  }
  if (typeof value === "string") {
    if (walk.out.length >= MAX_VALUE_SCAN_STRINGS) {
      walk.truncated = true;
      return;
    }
    walk.out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectValueStrings(item, walk, depth + 1);
    return;
  }
  if (value && typeof value === "object") for (const item of Object.values(value)) collectValueStrings(item, walk, depth + 1);
}

/**
 * Rebuilds `value` in the same traversal order as `collectValueStrings`, swapping in `texts`. With
 * `withhold`, a string or subtree the walk did not collect becomes that rule's unscanned marker.
 */
function rebuildValue(value: unknown, texts: readonly string[], cursor: { index: number }, depth: number, withhold?: ContentRule): unknown {
  const unscanned = (): unknown => {
    if (!withhold || (typeof value !== "string" && (value === null || typeof value !== "object"))) return value;
    return unscannedMarker(withhold, typeof value === "string" ? value.length : (JSON.stringify(value)?.length ?? 0));
  };
  if (depth > MAX_VALUE_SCAN_DEPTH) return unscanned();
  if (typeof value === "string") {
    if (cursor.index >= texts.length) return unscanned();
    return texts[cursor.index++];
  }
  if (Array.isArray(value)) return value.map((item) => rebuildValue(item, texts, cursor, depth + 1, withhold));
  if (value && typeof value === "object") {
    // `fromEntries` defines every key as its own property, so a `__proto__` field is kept too.
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebuildValue(item, texts, cursor, depth + 1, withhold)]));
  }
  return value;
}

function ruleAppliesToResult(rule: ContentRule, result: ToolResult): boolean {
  if (rule.tools && !rule.tools.includes(result.name)) return false;
  if (!rule.untrustedOnly) return true;
  return result.metadata?.trust === UNTRUSTED_EXTERNAL_TRUST || (rule.alsoScanTools?.includes(result.name) ?? false);
}

// --- hook installation -----------------------------------------------------------------------

export interface ContentInstallOptions {
  readonly rules: readonly ContentRule[];
  /** Required when a rule has `judge`. */
  readonly judge?: JudgeRunner;
  /** Pack id → pack version, for records. */
  readonly versions: ReadonlyMap<string, number>;
  readonly maxScanChars: number;
  /** Present when `output` rules already ran on the stream (`streaming.mode: "holdback"`). */
  readonly holdback?: OutputHoldback;
}

/** Registers one transform per content stage a configured rule uses; nothing for unused stages. */
export function installContentStages(prism: PackageAPI<unknown>, options: ContentInstallOptions): void {
  const { versions, maxScanChars, judge, holdback } = options;
  const byStage = (stage: ContentStage) => options.rules.filter((rule) => rule.stage === stage);
  const patternRules = (rules: readonly ContentRule[]) => rules.filter((rule) => rule.judge === undefined);
  const judgeRules = (rules: readonly ContentRule[]) => rules.filter((rule) => rule.judge !== undefined);
  const priority = { priority: GUARDRAIL_CONTENT_PRIORITY };
  if (judge && options.rules.some((rule) => rule.judge)) {
    const forgetJudged = (_event: unknown, context: HookContext) => judge.forgetRun(context.runId);
    prism.hooks.on("run.completed", forgetJudged);
    prism.hooks.on("run.failed", forgetJudged);
    prism.hooks.on("run.suspended", forgetJudged);
  }

  const inputRules = byStage("input");
  if (inputRules.length > 0) {
    // The first `run.input` call for a run is its run-start input; later calls are steers. A reject at
    // run start fails the run; a reject on a steer would also fail it, so a denied steer is dropped (`[]`).
    const started = new Set<string>();
    const forget = (_event: unknown, context: HookContext) => void started.delete(context.runId);
    prism.hooks.on(
      "run.input",
      async (messages: readonly Message[], context: HookContext) => {
        const steer = started.has(context.runId);
        if (!steer) {
          if (started.size >= MAX_TRACKED_RUNS) {
            const oldest = started.values().next().value;
            if (oldest !== undefined) started.delete(oldest);
          }
          started.add(context.runId);
        }
        const texts = messageTexts(messages);
        if (texts.length === 0) return undefined;
        const scan = applyContentRules(patternRules(inputRules), texts, maxScanChars);
        if (scan.denied) {
          emitHits(context, [scan.denied], versions);
          return steer ? [] : context.reject(refusal(scan.denied, versions));
        }
        // The judge sees the item after redaction, so a redacted span never reaches the judge model.
        const judged = await judgeItem(judge, judgeRules(inputRules), scan.texts, context);
        emitHits(context, [...scan.hits, ...judged.hits], versions);
        if (judged.denied) return steer ? [] : context.reject(refusal(judged.denied, versions));
        return scan.changed ? rebuildMessages(messages, scan.texts) : undefined;
      },
      priority,
    );
    prism.hooks.on("run.completed", forget);
    prism.hooks.on("run.failed", forget);
    prism.hooks.on("run.suspended", forget);
  }

  const outputRules = byStage("output");
  if (outputRules.length > 0) {
    prism.hooks.on(
      "model.response",
      async (message: Message, context: HookContext) => {
        // Text blocks only: tool dispatch reads the provider's calls, not this message, so a rewritten
        // `tool_call` block would only make the transcript disagree with what ran.
        const held = holdback?.take(context.runId);
        if (held?.denied) {
          // Before the text check: a denied turn may have released no text at all.
          emitHits(context, [held.denied], versions);
          return context.reject(refusal(held.denied, versions));
        }
        const texts = messageTexts([message]);
        if (texts.length === 0) return undefined;
        // The stream check decided the text it released. Anything else (another handler rewrote the stream) is scanned here.
        const final = held?.finalTexts ?? texts;
        const checked = held !== undefined && held.text === texts.join("") && final.length === texts.length;
        const scan: ContentScanResult = checked
          ? { texts: final, changed: final.some((text, index) => text !== texts[index]), hits: held.hits }
          : applyContentRules(patternRules(outputRules), texts, maxScanChars);
        if (scan.denied) {
          emitHits(context, [scan.denied], versions);
          return context.reject(refusal(scan.denied, versions));
        }
        const judged = await judgeItem(judge, judgeRules(outputRules), scan.texts, context);
        emitHits(context, [...scan.hits, ...judged.hits], versions);
        if (judged.denied) return context.reject(refusal(judged.denied, versions));
        return scan.changed ? rebuildMessages([message], scan.texts)[0] : undefined;
      },
      priority,
    );
  }

  const resultRules = byStage("tool_result");
  if (resultRules.length > 0) {
    prism.hooks.on(
      "tool.result",
      async (result: ToolResult & { readonly sessionId?: string; readonly runId?: string }, context: HookContext) => {
        const rules = resultRules.filter((rule) => ruleAppliesToResult(rule, result));
        if (rules.length === 0) return undefined;
        // The same body the untrusted envelope is built from: text content blocks and `value` strings.
        const blockTexts: string[] = [];
        for (const block of result.content ?? []) if (block.type === "text") blockTexts.push(block.text);
        const walk: ValueWalk = { out: [], truncated: false };
        collectValueStrings(result.value, walk, 0);
        // An error result's text (an MCP `isError` body) reaches the model too, so it is scanned last.
        const errorText = typeof result.error?.message === "string" && result.error.message ? [result.error.message] : [];
        const texts = [...blockTexts, ...walk.out, ...errorText];
        if (texts.length === 0) return undefined;
        const scan = applyContentRules(patternRules(rules), texts, maxScanChars, { truncated: walk.truncated });
        const markTruncated = (hit: ContentHit): ContentHit => (walk.truncated && !hit.truncated ? { ...hit, truncated: true } : hit);
        const tool = { toolCallId: result.toolCallId, toolName: result.name };
        const judged = scan.denied ? { hits: [] } : await judgeItem(judge, judgeRules(rules), scan.texts, context);
        const denied = scan.denied ?? ("denied" in judged ? judged.denied : undefined);
        if (denied) {
          const hit = markTruncated(denied);
          if (!scan.denied)
            emitHits(context, [...scan.hits, ...judged.hits.filter((entry) => entry !== denied)].map(markTruncated), versions, tool);
          emitHits(context, [hit], versions, tool);
          // Never reject: a `tool.result` reject fails the whole run. The call becomes an error result.
          return {
            toolCallId: result.toolCallId,
            name: result.name,
            ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
            error: { code: "guardrail_denied", message: refusal(hit, versions) },
          } satisfies ToolResult;
        }
        emitHits(context, [...scan.hits, ...judged.hits].map(markTruncated), versions, tool);
        if (!scan.changed) return undefined;
        let cursor = 0;
        const content = result.content?.map(
          (block): ContentBlock => (block.type === "text" ? withText(block, scan.texts[cursor++] ?? "") : block),
        );
        const valueTexts = scan.texts.slice(blockTexts.length, blockTexts.length + walk.out.length);
        const value = rebuildValue(result.value, valueTexts, { index: 0 }, 0, scan.withheldBy);
        const error =
          result.error && errorText.length > 0 ? { ...result.error, message: scan.texts[texts.length - 1] ?? "" } : result.error;
        return {
          ...result,
          ...(result.content !== undefined ? { content } : {}),
          ...(result.value !== undefined ? { value } : {}),
          ...(error !== undefined ? { error } : {}),
        };
      },
      priority,
    );
  }
}

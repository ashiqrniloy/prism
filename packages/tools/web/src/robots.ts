/**
 * robots.txt (RFC 9309) for native fetch and `web_crawl`: a parser, a matcher, and a store that reads each origin's file once
 * and spaces requests by its `Crawl-delay` (internal, not re-exported from the package entry).
 *
 * The file is written by a stranger, so everything here takes time in proportion to its size: only the first 512 KiB are
 * read, at most 10,000 rules are kept, and a pattern is matched piece by piece without a regular expression. One URL gets a
 * fixed amount of matching work; a file that needs more for it refuses it.
 *
 * A file that answers 4xx allows everything. One that cannot be read (5xx, network failure, timeout, a redirect to another
 * site) refuses the whole origin until the entry expires. Requests go through the loader that the native backend supplies
 * (`robotsLoader` in `./native/fetch.ts`), so they get its address and egress checks.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { ToolExecutionContext } from "@arnilo/prism";
import { WebToolError } from "./transport.js";
import type { WebEgressReport } from "./types.js";

/** Read from the start of a robots.txt; RFC 9309 asks for at least 500 KiB. */
export const ROBOTS_MAX_BYTES = 512 * 1024;
/** `fetch.robotsTtlSeconds` default. */
export const DEFAULT_ROBOTS_TTL_SECONDS = 3_600;
/** `fetch.maxCrawlDelayMs` default. */
export const DEFAULT_MAX_CRAWL_DELAY_MS = 10_000;

const MAX_RULES = 10_000;
/** Characters of rules with a wildcard and of the path that are compared for one URL, about 10 ms. */
const MAX_MATCH_WORK = 1_000_000;
const MAX_SITEMAPS = 10;
/** Origins whose file is kept, and whose last request is remembered; the least recently used goes first. */
const MAX_ORIGINS = 100;
const MAX_MESSAGE_PATH_CHARS = 200;

export interface RobotsRule {
  readonly allow: boolean;
  /** Normalized; `*` is a wildcard and a trailing `$` the end of the path. */
  readonly pattern: string;
}

/** What one robots.txt says to one crawler. */
export interface RobotsFile {
  readonly rules: readonly RobotsRule[];
  /** As written in the file, not capped. */
  readonly crawlDelayMs?: number;
  /** The `Sitemap:` lines, unchecked. */
  readonly sitemaps: readonly string[];
  /** Why the file could not be read; then nothing on the origin may be fetched. */
  readonly unavailable?: string;
}

const NO_RULES: RobotsFile = { rules: [], sitemaps: [] };

interface Group {
  readonly agents: string[];
  readonly rules: RobotsRule[];
  crawlDelayMs?: number;
}

/**
 * The rules for the first name in `agents` that has a group, else those for `*`. Groups that name the same crawler are
 * merged, and of several delays the longest counts.
 */
export function parseRobots(text: string, agents: readonly string[]): RobotsFile {
  const { groups, sitemaps } = readGroups(text);
  for (const agent of [...agents.map((name) => name.toLowerCase()), "*"]) {
    const named = groups.filter((group) => group.agents.includes(agent));
    if (named.length === 0) continue;
    const delays = named.flatMap(({ crawlDelayMs }) => (crawlDelayMs === undefined ? [] : [crawlDelayMs]));
    return {
      rules: named.flatMap(({ rules }) => rules).slice(0, MAX_RULES),
      ...(delays.length === 0 ? {} : { crawlDelayMs: delays.reduce((a, b) => Math.max(a, b)) }),
      sitemaps,
    };
  }
  return { rules: [], sitemaps };
}

function readGroups(text: string): { readonly groups: readonly Group[]; readonly sitemaps: readonly string[] } {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let group: Group | undefined;
  let hasRules = false;
  for (const line of text.replace(/^\uFEFF/u, "").split(/[\r\n]+/u)) {
    const { key, value } = record(line);
    if (key === "user-agent") {
      // Only a rule ends the list of names. An empty line or any other record does not (RFC 9309, 2.2.4).
      if (group === undefined || hasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        hasRules = false;
      }
      group.agents.push(agentToken(value).toLowerCase());
    } else if (key === "allow" || key === "disallow") {
      hasRules = true;
      // An empty value matches nothing, and a rule before the first group belongs to nobody.
      if (group !== undefined && /^[/*]/u.test(value)) group.rules.push({ allow: key === "allow", pattern: normalizePattern(value) });
    } else if (key === "crawl-delay") {
      if (group !== undefined && /^(?:\d{1,9}(?:\.\d{0,9})?|\.\d{1,9})$/u.test(value))
        group.crawlDelayMs = Math.max(group.crawlDelayMs ?? 0, Math.ceil(Number(value) * 1_000));
    } else if (key === "sitemap" && value !== "" && sitemaps.length < MAX_SITEMAPS) sitemaps.push(value);
  }
  return { groups, sitemaps };
}

function record(line: string): { readonly key: string; readonly value: string } {
  const comment = line.indexOf("#");
  const content = comment === -1 ? line : line.slice(0, comment);
  const colon = content.indexOf(":");
  if (colon === -1) return { key: "", value: "" };
  return { key: content.slice(0, colon).trim().toLowerCase(), value: content.slice(colon + 1).trim() };
}

/** The product token of a `user-agent` value: `MyBot/1.2 (+https://…)` is `MyBot`. */
export function agentToken(userAgent: string): string {
  return /^[^\s/;,()]*/u.exec(userAgent.trim())?.[0] ?? "";
}

/** RFC 9309, 2.2.2: the longest matching rule wins, and `Allow` wins a tie. The file itself is always allowed. A URL that would take too long to match is not. */
export function isAllowed(rules: readonly RobotsRule[], url: URL): boolean {
  if (url.pathname === "/robots.txt") return true;
  const path = normalizePath(url.pathname + url.search);
  let longest = -1;
  let allowed = true;
  let work = 0;
  for (const { allow, pattern } of rules) {
    if (pattern.length < longest || (pattern.length === longest && (allowed || !allow))) continue;
    const wildcard = pattern.indexOf("*");
    if (wildcard !== -1 && path.startsWith(pattern.slice(0, wildcard))) {
      work += pattern.length + path.length;
      if (work > MAX_MATCH_WORK) return false;
    }
    if (!matches(pattern, path)) continue;
    longest = pattern.length;
    allowed = allow;
  }
  return allowed;
}

/** One spelling for every path: `%7E` is `~`, `%2f` stays `%2F`, and what a URL may not hold is percent-encoded. */
export function normalizePath(path: string): string {
  return normalize(path).replaceAll("*", "%2A").replaceAll("$", "%24");
}

/** Like a path, but `*` and a trailing `$` keep their meaning. */
function normalizePattern(value: string): string {
  const anchored = value.endsWith("$");
  const body = normalize(anchored ? value.slice(0, -1) : value)
    .replaceAll("$", "%24")
    .replace(/\*{2,}/gu, "*");
  return anchored ? `${body}$` : body;
}

/** Escapes of unreserved characters are undone, all others are upper-cased, and everything outside RFC 3986 is escaped. */
function normalize(text: string): string {
  return text.replace(/%[0-9A-Fa-f]{2}|[^\w\-.~:/?#[\]@!$&()*+,;=]/gu, (part) => {
    if (part.length === 3 && part.startsWith("%")) {
      const char = String.fromCharCode(Number.parseInt(part.slice(1), 16));
      return /[\w\-.~]/u.test(char) ? char : part.toUpperCase();
    }
    return [...new TextEncoder().encode(part)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  });
}

/** The pieces between the wildcards, each at its first place after the one before it. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const [first = "", ...rest] = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(first)) return false;
  const last = anchored ? rest.pop() : undefined;
  if (anchored && last === undefined) return path.length === first.length;
  let at = first.length;
  for (const piece of rest) {
    at = indexAfter(path, piece, at);
    if (at === -1) return false;
  }
  return last === undefined || (path.length - at >= last.length && path.endsWith(last));
}

/** The index after the first `piece` at or past `from`, or -1. Knuth-Morris-Pratt, so no file makes it slower than its length. */
function indexAfter(text: string, piece: string, from: number): number {
  if (piece === "") return from;
  if (piece.length > text.length - from) return -1;
  const fallback = [0];
  for (let index = 1, length = 0; index < piece.length; index++) {
    while (length > 0 && piece[index] !== piece[length]) length = fallback[length - 1] ?? 0;
    if (piece[index] === piece[length]) length++;
    fallback.push(length);
  }
  for (let index = from, length = 0; index < text.length; index++) {
    while (length > 0 && text[index] !== piece[length]) length = fallback[length - 1] ?? 0;
    if (text[index] === piece[length]) length++;
    if (length === piece.length) return index + 1;
  }
  return -1;
}

/** Throws `ERR_PRISM_WEB_ROBOTS` unless `file` lets `url` be fetched. The message has the path without its query. */
export function assertRobots(file: RobotsFile, url: URL): void {
  if (file.unavailable !== undefined)
    throw new WebToolError(
      ROBOTS_ERROR,
      `robots.txt of ${url.origin} could not be read (${file.unavailable}), so nothing is fetched there`,
    );
  if (!isAllowed(file.rules, url))
    throw new WebToolError(ROBOTS_ERROR, `robots.txt disallows ${url.pathname.slice(0, MAX_MESSAGE_PATH_CHARS)}`);
}

export const ROBOTS_ERROR = "ERR_PRISM_WEB_ROBOTS";

/** Who asks, for the proxy, the audit trail and the abort. */
export interface RobotsCall {
  readonly signal: AbortSignal;
  readonly caller?: ToolExecutionContext;
  readonly onEgress?: (report: WebEgressReport) => void;
}

/** `text`, or `undefined` for a 4xx; `unavailable` says why the file could not be read. Rejects only when `signal` aborts. */
export type RobotsAnswer = { readonly text: string | undefined } | { readonly unavailable: string };
export type RobotsLoader = (origin: string, call: RobotsCall) => Promise<RobotsAnswer>;

export interface RobotsStoreOptions {
  readonly load: RobotsLoader;
  /** Names of this crawler, the preferred one first. */
  readonly agents: readonly string[];
  readonly ttlMs: number;
  readonly maxCrawlDelayMs: number;
  /**
   * Separates callers whose requests leave through different proxies: a file read (or not read) with one tenant's proxy and
   * credential never decides for another tenant. Callers without a proxy share one entry per origin.
   */
  readonly scope?: (caller: ToolExecutionContext | undefined) => string;
  /** A monotonic clock in milliseconds, and a wait on it. Replaced in tests. */
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

export interface RobotsStore {
  /** The origin's file, read at most once per TTL. An unreadable file is a value with `unavailable`. */
  read(origin: string, call: RobotsCall): Promise<RobotsFile>;
  /**
   * Resolves when `url` may be requested now: allowed by the file, and its turn under `Crawl-delay` has come. Fails at once
   * when the turn comes later than `remainingMs()`.
   */
  admit(url: URL, call: RobotsCall, remainingMs: () => number): Promise<void>;
}

/** One shared read and how many callers still wait on it. */
interface Pending {
  readonly promise: Promise<RobotsFile>;
  readonly controller: AbortController;
  waiters: number;
}

export function createRobotsStore(options: RobotsStoreOptions): RobotsStore {
  const now = options.now ?? (() => performance.now());
  const files = new Map<string, { readonly file: RobotsFile; readonly until: number }>();
  const pending = new Map<string, Pending>();
  const clock = createCrawlClock(now, options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })));

  const start = (key: string, origin: string, call: RobotsCall): Pending => {
    // Its own signal: a caller that leaves does not fail the others, and an abort is never kept as an answer.
    const controller = new AbortController();
    const load = async () => {
      const answer = await options.load(origin, { ...call, signal: controller.signal });
      const file = "unavailable" in answer ? { ...NO_RULES, unavailable: answer.unavailable } : parseAnswer(answer.text, options.agents);
      remember(files, key, { file, until: now() + options.ttlMs });
      return file;
    };
    const entry: Pending = { promise: load(), controller, waiters: 0 };
    pending.set(key, entry);
    const settle = () => {
      if (pending.get(key) === entry) pending.delete(key);
    };
    // The caught branch also keeps a read that everyone left from becoming an unhandled rejection.
    entry.promise.then(settle, settle);
    return entry;
  };
  const read = async (origin: string, call: RobotsCall): Promise<RobotsFile> => {
    call.signal.throwIfAborted();
    const key = `${origin}\u0000${options.scope?.(call.caller) ?? ""}`;
    const kept = files.get(key);
    if (kept !== undefined && now() < kept.until) {
      remember(files, key, kept);
      return kept.file;
    }
    const running = pending.get(key);
    return wait(running === undefined || running.controller.signal.aborted ? start(key, origin, call) : running, call.signal);
  };
  return {
    read,
    async admit(url, call, remainingMs) {
      const file = await read(url.origin, call);
      assertRobots(file, url);
      const delayMs = Math.min(file.crawlDelayMs ?? 0, options.maxCrawlDelayMs);
      if (delayMs > 0) await clock.turn(url.origin, delayMs, remainingMs(), call.signal);
    },
  };
}

function parseAnswer(text: string | undefined, agents: readonly string[]): RobotsFile {
  return text === undefined ? NO_RULES : parseRobots(text, agents);
}

function wait(entry: Pending, signal: AbortSignal): Promise<RobotsFile> {
  entry.waiters += 1;
  return new Promise((resolve, reject) => {
    const leave = () => {
      entry.waiters -= 1;
      if (entry.waiters === 0) entry.controller.abort(signal.reason);
      reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    entry.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });
}

/**
 * Turns per origin, `delayMs` apart from start to start. They are reserved before the wait, so requests made at the same
 * time are spaced too. All callers share one clock per origin: the site counts requests, not tenants.
 */
function createCrawlClock(now: () => number, sleep: (ms: number, signal: AbortSignal) => Promise<unknown>) {
  const origins = new Map<string, { last: number; reserved: number[] }>();
  return {
    async turn(origin: string, delayMs: number, remainingMs: number, signal: AbortSignal): Promise<void> {
      const at = now();
      const state = origins.get(origin) ?? { last: Number.NEGATIVE_INFINITY, reserved: [] };
      remember(origins, origin, state);
      state.last = Math.max(state.last, ...state.reserved.filter((time) => time <= at));
      state.reserved = state.reserved.filter((time) => time > at);
      const mine = Math.max(at, Math.max(state.last, ...state.reserved) + delayMs);
      if (mine - at > remainingMs) throw new WebToolError(ROBOTS_ERROR, "crawl delay exceeds the request timeout");
      state.reserved.push(mine);
      if (mine === at) return;
      try {
        await sleep(mine - at, signal);
      } catch (error) {
        // Given back, so that a caller who left does not hold up the next one.
        state.reserved = state.reserved.filter((time) => time !== mine);
        throw error;
      }
    },
  };
}

/** Sets the newest entry and drops the oldest past `MAX_ORIGINS`. */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= MAX_ORIGINS) break;
    map.delete(oldest);
  }
}

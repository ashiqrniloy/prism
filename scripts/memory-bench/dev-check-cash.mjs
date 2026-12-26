/**
 * Plan 223 Task 1 (gate A-dev): the cash cap, enforced on every request that leaves a job.
 *
 * Loaded as a preload in every child of the campaign (`BUN_OPTIONS=--preload=…`, set by `dev-check.mjs`), it wraps
 * `fetch`. A model call to a host other than this machine reserves its largest possible price in one SQLite ledger before
 * it is sent, and is settled from the usage the reply reports. Agents, workers, the simulator, judges and retries all
 * leave through the same `fetch` (the wire proxy's, in the child), so nothing is counted twice and nothing is missed.
 *
 * Why at the request and not per job: plan 223 Task 0.5 estimated $38 and spent $54.41 at these prices. Its guard read
 * finished reports only, so running jobs were invisible; it priced judges at the answer model's rate, left out the
 * cache-write price and the higher price over 100K-token prompts; and a judge that failed made the other judge pay three times.
 *
 * Invariant, over all processes and restarts: settled + reserved never passes the cap when a call is admitted. A call
 * whose reply never came keeps its reservation. A route without a price here is refused, never sent for free.
 * Counts, prices and routes only: no prompt, reply or key is stored.
 */
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLoopbackHost, normalizeUsageMetrics, parseRawUpstreamUsage } from "../wire-proxy.mjs";

/** The owner's cap (2026-12-26): every process of gate A-dev, its smoke, probes, judges and a later bisection. */
export const ADEV_CASH_CAP_USD = 45;
/** The gate phases stop here, so a bisection still has $3 (design section 5). */
export const ADEV_GATE_CEILING_USD = 42;
/** Everything one leg's smoke may cost. */
export const ADEV_LEG_SMOKE_CAP_USD = 2.5;
/**
 * Registered prices, USD per million tokens. Claude Haiku 5.5: `packages/providers/anthropic/src/models.ts`, with the 5-minute
 * cache write at 1.25x input (every write in Task 0.5's logs) and five times every price once a prompt passes 100,000
 * tokens. The judges are Task 0.5's (`deferred-mt.mjs` `DMT_JUDGE_PRICE`): gpt-6.1-terra runs on a subscription and is counted
 * at Ergo 1.0's list price as an upper bound.
 */
/**
 * GLM 4.7 Flash, Nemotron 3 Super, gpt-oss-120b (amendment 1): the AWS price list for us-west-2, on demand, Standard tier,
 * published 2026-12-23, read 2026-12-26 (https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-west-2/index.json).
 * It lists no cache price and the routes report no cached tokens, so a cached or written token is priced as a fresh one.
 * The Flex tier costs half, but AWS documents it for work that can wait longer. No request asks for it.
 */
const noCache = (input, output, maxOutput) => Object.freeze({ input, cacheRead: input, cacheWrite: input, output, maxOutput });
const JUDGE = Object.freeze({ input: 1, cacheRead: 0.03, cacheWrite: 1.25, output: 3, maxOutput: 131_072 });
export const ADEV_PRICES = Object.freeze({
  "anthropic/claude-haiku-5-5": Object.freeze({
    input: 0.1,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    output: 0.5,
    maxOutput: 131_072,
    longPrompt: Object.freeze({ over: 100_000, times: 5 }),
  }),
  "bedrock/zai.glm-4.7-flash": noCache(0.07, 0.4, 131_072),
  "bedrock/nvidia.nemotron-super-3-120b": noCache(0.15, 0.65, 32_768),
  "bedrock/openai.gpt-oss-120b-1:0": noCache(0.15, 0.6, 16_384),
  "bedrock/global.amazon.ergo-1.0": JUDGE,
  // Its requests name no output limit. No cash is at stake, so its reservation is a large reply, not the longest one.
  "openai-codex/gpt-6.1-terra": Object.freeze({ ...JUDGE, maxOutput: 32_768 }),
});

/** What one call costs. `inputTokens` holds the cached and cache-written tokens, as the wire proxy reports them. */
export function callUsd(ref, { inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0 }) {
  const price = ADEV_PRICES[ref];
  if (!price) throw new Error(`AdevCash: no registered price for ${ref}`);
  const times = price.longPrompt && inputTokens > price.longPrompt.over ? price.longPrompt.times : 1;
  const fresh = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  return (
    (times *
      (fresh * price.input + cacheReadTokens * price.cacheRead + cacheWriteTokens * price.cacheWrite + outputTokens * price.output)) /
    1e6
  );
}

/** The most one request can cost: a token per two bytes, all of it a cache write, and the whole output limit. */
export function reserveUsd(ref, bodyText, body) {
  const price = ADEV_PRICES[ref];
  if (!price) throw new Error(`AdevCash: no registered price for ${ref}`);
  const inputTokens = Math.ceil(Buffer.byteLength(bodyText) / 2);
  const cap = body?.max_output_tokens ?? body?.max_completion_tokens ?? body?.max_tokens;
  const outputTokens = Number.isSafeInteger(cap) && cap > 0 ? cap : price.maxOutput;
  return callUsd(ref, { inputTokens, cacheWriteTokens: inputTokens, outputTokens });
}

const HOSTS = [
  [/^api\.anthropic\.com$/, "anthropic"],
  [/^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/, "bedrock"],
  [/^(api\.openai\.com|chatgpt\.com)$/, "openai-codex"],
];
const MODEL_PATH = /\/(messages|responses|completions|embeddings|invoke|invoke-with-response-stream|converse|converse-stream)$/;
/**
 * What the guard does with a request: `null` lets it pass (this machine, reads, sign-in, token counts), a `ref` meters it.
 * A POST to a model host that is not a known model call, and a model call to any other host, come back without a price.
 */
export function classifyRequest(url, method, body) {
  if (method === "GET" || method === "HEAD" || isLoopbackHost(url.hostname)) return null;
  if (url.pathname.endsWith("/count_tokens")) return null;
  const provider = HOSTS.find(([host]) => host.test(url.hostname))?.[1];
  if (!provider && !MODEL_PATH.test(url.pathname)) return null;
  const model = typeof body?.model === "string" ? body.model : "unknown";
  return { ref: `${provider ?? url.hostname}/${model}` };
}

/** Which part of the product made the call, from the tools it offers. Health only. */
export function callRole(bodyText) {
  if (bodyText.includes('"record_event"') || bodyText.includes('"record_task_state"')) return "stm";
  if (bodyText.includes('"write_note"') || bodyText.includes('"write_episode"')) return "rehearsal";
  return /"tools":\s*\[\s*\{/.test(bodyText) ? "agent" : "other";
}

/** A 2xx reply with no text and no tool call, and one the model declined. */
export function replyFlags(text) {
  const content =
    /"(?:text|content|delta|arguments|partial_json|output_text)":\s*"(?!")/.test(text) ||
    /"type":\s*"(?:tool_use|function_call)"/.test(text);
  return { empty: !content, refused: /"stop_reason":\s*"refusal"|"type":\s*"refusal"|"finish_reason":\s*"content_filter"/.test(text) };
}

const LEAKED = /<\/?think>|<\/?reasoning>|<\/?tool_call>|<\/?arg_(?:key|value)>|<\|[a-z_]+\|>/i;
/** Bedrock's Chat stream puts each piece of reasoning in an element of its own; the provider reads those as thinking. */
const INLINE_REASONING = /^<reasoning>[\s\S]*<\/reasoning>$/;
/**
 * Counts for the go rule, from one Chat Completions reply (streamed or not), read as the provider's codec reads it: empty
 * (reasoning or blanks only), cut by the output limit, tool calls, those no tool could run (a name that was not offered,
 * arguments that are no JSON object, a required field missing), and reasoning or tool markup left in the text. Null for
 * another wire.
 */
export function replyHealth(text, body) {
  const events = text.trimStart().startsWith("{")
    ? [text]
    : text.split("\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trim()] : []));
  const calls = [];
  /** The open call at each wire index. A new id at a held index is a new call: some gateways send every call at 0. */
  const open = new Map();
  let content = "";
  let cut = false;
  let chat = false;
  for (const event of events) {
    let choices;
    try {
      choices = JSON.parse(event).choices;
    } catch {
      continue;
    }
    if (!Array.isArray(choices)) continue;
    chat = true;
    for (const choice of choices) {
      const part = choice.delta ?? choice.message ?? {};
      if (typeof part.content === "string" && !INLINE_REASONING.test(part.content)) content += part.content;
      if (choice.finish_reason === "length") cut = true;
      for (const [at, call] of (part.tool_calls ?? []).entries()) {
        const key = call.index ?? at;
        let kept = open.get(key);
        if (!kept || (call.id && kept.id && call.id !== kept.id)) {
          kept = { id: "", name: "", args: "" };
          open.set(key, kept);
          calls.push(kept);
        }
        kept.id ||= call.id ?? "";
        kept.name ||= call.function?.name ?? "";
        kept.args += call.function?.arguments ?? "";
      }
    }
  }
  if (!chat) return null;
  const offered = new Map((body?.tools ?? []).map((tool) => [tool.function?.name, tool.function?.parameters?.required ?? []]));
  const runs = ({ name, args }) => {
    try {
      const value = JSON.parse(args.trim() || "{}");
      return value !== null && typeof value === "object" && !Array.isArray(value) && offered.get(name).every((key) => key in value);
    } catch {
      return false;
    }
  };
  const badToolCalls = calls.filter((call) => !offered.has(call.name) || !runs(call)).length;
  return { empty: !content.trim() && !calls.length, cut, toolCalls: calls.length, badToolCalls, leaked: LEAKED.test(content) };
}

/**
 * False for an Anthropic stream that ended before `message_stop`: its first event names the input and a token or two of
 * output, so its usage would price a long reply at almost nothing. Other routes report usage only at the end.
 */
const wholeReply = (text) => !/"type":\s*"message_start"/.test(text) || /"type":\s*"message_stop"/.test(text);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY, phase TEXT NOT NULL, job TEXT NOT NULL, attempt TEXT, ref TEXT NOT NULL, role TEXT,
  reserved REAL NOT NULL, charged REAL, http INTEGER, input INTEGER, cached INTEGER, written INTEGER, output INTEGER,
  empty INTEGER, refused INTEGER, startedAt TEXT NOT NULL, endedAt TEXT);
CREATE INDEX IF NOT EXISTS calls_job ON calls (job);
CREATE TABLE IF NOT EXISTS jobs (
  job TEXT PRIMARY KEY, phase TEXT NOT NULL, expected REAL NOT NULL, cap REAL, pid INTEGER, running INTEGER NOT NULL, stoppedBy TEXT);
`;
const COMMITTED = "COALESCE(SUM(COALESCE(charged, reserved)), 0)";
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/** Opens the one ledger. Its cap is set when it is made and never changes; another cap is refused. */
export function openCashLedger(path, { cap = ADEV_CASH_CAP_USD } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true });
  db.run("PRAGMA busy_timeout = 60000");
  db.run("PRAGMA journal_mode = WAL");
  // A child killed by the host must not lose a reservation the call was already sent on.
  db.run("PRAGMA synchronous = FULL");
  db.run(SCHEMA);
  db.query("INSERT OR IGNORE INTO meta VALUES ('cap', ?)").run(String(cap));
  const kept = Number(db.query("SELECT value FROM meta WHERE key = 'cap'").get().value);
  if (kept !== cap) {
    db.close();
    throw new Error(`AdevCash: the ledger's cap is $${kept}, not $${cap}`);
  }
  const total = () => db.query(`SELECT ${COMMITTED} AS usd FROM calls`).get().usd;
  const ofJob = (job) => db.query(`SELECT ${COMMITTED} AS usd FROM calls WHERE job = ?`).get(job).usd;
  /** What every job whose id starts with `prefix` has committed; an empty prefix is all of them. */
  const ofGroup = (prefix) => db.query(`SELECT ${COMMITTED} AS usd FROM calls WHERE substr(job, 1, ?) = ?`).get(prefix.length, prefix).usd;
  const immediate = (work) => db.transaction(work).immediate();
  return {
    path,
    cap,
    total,
    ofJob,
    ofGroup,
    /**
     * Reserve one call, or say why not: `cap` (the owner's cap), `group-cap` (`group`: `{ prefix, cap }`, one leg's smoke or
     * all gate jobs), `job-cap` (the job's own) or `superseded`: `campaign` is
     * the process that started the caller, and another campaign has since taken the job. A child that outlived a killed
     * campaign stops there, so the restart does not pay for the same work beside it.
     */
    reserve: ({ phase, job, attempt = null, ref, role = null, usd, campaign = null, group = null }) =>
      immediate(() => {
        if (campaign !== null) {
          const owner = db.query("SELECT pid FROM jobs WHERE job = ?").get(job)?.pid ?? campaign;
          if (owner !== campaign) return { refused: "superseded" };
        }
        if (total() + usd > cap) {
          db.query("UPDATE jobs SET stoppedBy = 'cap' WHERE job = ?").run(job);
          return { refused: "cap" };
        }
        if (group && ofGroup(group.prefix) + usd > group.cap) {
          db.query("UPDATE jobs SET stoppedBy = 'group-cap' WHERE job = ?").run(job);
          return { refused: "group-cap" };
        }
        const limit = db.query("SELECT cap FROM jobs WHERE job = ?").get(job)?.cap;
        if (typeof limit === "number" && ofJob(job) + usd > limit) {
          db.query("UPDATE jobs SET stoppedBy = 'job-cap' WHERE job = ?").run(job);
          return { refused: "job-cap" };
        }
        const { lastInsertRowid } = db
          .query("INSERT INTO calls (phase, job, attempt, ref, role, reserved, startedAt) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(phase, job, attempt, ref, role, usd, new Date().toISOString());
        return { id: Number(lastInsertRowid) };
      }),
    /** `usd` null keeps the reservation as the charge: the reply reported no usage, or never came. */
    settle: (id, { usd = null, http = null, usage = {}, empty = false, refused = false } = {}) =>
      db
        .query(
          "UPDATE calls SET charged = COALESCE(?, reserved), http = ?, input = ?, cached = ?, written = ?, output = ?, empty = ?, refused = ?, endedAt = ? WHERE id = ? AND charged IS NULL",
        )
        .run(
          usd,
          http,
          usage.inputTokens ?? null,
          usage.cacheReadTokens ?? null,
          usage.cacheWriteTokens ?? null,
          usage.outputTokens ?? null,
          Number(empty),
          Number(refused),
          new Date().toISOString(),
          id,
        ),
    /**
     * May this job start? Yes when what is committed, what the running jobs are still expected to need and what this one
     * is expected to need fit under the cap together, and under `group`'s. `margin` widens what the running jobs may still
     * need: a job outside the verdict must not take their cash. A yes books the job; a job whose campaign died frees its booking.
     */
    admit: ({ phase, job, expected, cap: jobCap = null, pid = process.pid, group = null, margin = 1 }) =>
      immediate(() => {
        for (const row of db.query("SELECT job, pid FROM jobs WHERE running = 1").all())
          if (row.job === job || !alive(row.pid)) db.query("UPDATE jobs SET running = 0 WHERE job = ?").run(row.job);
        const running = db.query("SELECT job, expected FROM jobs WHERE running = 1").all();
        const open = running.reduce((sum, row) => sum + Math.max(0, margin * row.expected - ofJob(row.job)), 0);
        const committed = total();
        // A resumed job repeats at most what it had not saved: never less than a tenth of its price.
        const need = Math.max(expected - ofJob(job), expected / 10);
        const over = (spent, limit) => spent + open + need > limit;
        const refused = over(committed, cap) || (group && over(ofGroup(group.prefix), group.cap));
        if (refused) return { admitted: false, committed, open, need, running: running.length };
        db.query(
          "INSERT INTO jobs VALUES (?, ?, ?, ?, ?, 1, NULL) ON CONFLICT (job) DO UPDATE SET phase = excluded.phase, expected = excluded.expected, cap = excluded.cap, pid = excluded.pid, running = 1, stoppedBy = NULL",
        ).run(job, phase, expected, jobCap, pid);
        return { admitted: true, committed, open, need };
      }),
    finish: (job) => db.query("UPDATE jobs SET running = 0 WHERE job = ?").run(job),
    stoppedBy: (job) => db.query("SELECT stoppedBy FROM jobs WHERE job = ?").get(job)?.stoppedBy ?? null,
    jobs: () => db.query("SELECT * FROM jobs ORDER BY job").all(),
    /** Per job, route and role: what the health monitor and the report read. */
    summary: () =>
      db
        .query(
          `SELECT phase, job, ref, COALESCE(role, 'other') AS role, COUNT(*) AS calls, ${COMMITTED} AS usd, SUM(charged IS NULL) AS open,
           SUM(http BETWEEN 200 AND 299) AS ok, SUM(http >= 400) AS httpErrors, SUM(empty = 1) AS empty, SUM(refused = 1) AS refused,
           COALESCE(SUM(input), 0) AS input, COALESCE(SUM(cached), 0) AS cached, COALESCE(SUM(written), 0) AS written,
           COALESCE(SUM(output), 0) AS output, COALESCE(MAX(input), 0) AS largestPrompt, MAX(COALESCE(endedAt, startedAt)) AS lastAt
           FROM calls GROUP BY phase, job, ref, role ORDER BY job, ref, role`,
        )
        .all(),
    close: () => db.close(),
  };
}

/** The refusal every runner already stops cleanly on (`quota.mjs`): a 402 that names a usage limit. */
const refusal = (why) =>
  new Response(JSON.stringify({ type: "error", error: { type: "billing_error", message: `usage limit: A-dev cash guard (${why})` } }), {
    status: 402,
    headers: { "content-type": "application/json" },
  });

const ERROR_TEXT_CHARS = 300;
/** A run of this many characters that the message shares with the request is request text (a prompt, a tool result). */
const REQUEST_RUN = 24;
const SECRET = /(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_.-]{20,}|(?:bearer|api[-_ ]?key)\s*[:=]?\s+\S{8,}|[A-Za-z0-9+/=_-]{40,})/gi;

/**
 * What a provider said when it refused a call: the error's type and message, at most 300 characters, without key-shaped
 * text and without anything it quotes from the request. The smoke's one 400 left a status and nothing to read.
 */
export function providerErrorNote(status, replyText, requestText = "") {
  let error;
  try {
    const parsed = JSON.parse(replyText);
    error = (Array.isArray(parsed) ? parsed[0] : parsed)?.error ?? parsed;
  } catch {}
  const type = [error?.type, error?.code, error?.status, error?.__type].find((value) => typeof value === "string") ?? null;
  const said = [error?.message, error?.Message, error].find((value) => typeof value === "string") ?? (error ? "" : replyText);
  // Bounded before the scan: the tail past it is never kept.
  const text = said.slice(0, 4 * ERROR_TEXT_CHARS).replace(SECRET, "[redacted]");
  let message = "";
  for (let at = 0; at < text.length && message.length < ERROR_TEXT_CHARS; ) {
    let end = at + REQUEST_RUN;
    if (end <= text.length && requestText.includes(text.slice(at, end))) {
      while (end < text.length && requestText.includes(text.slice(at, end + 1))) end += 1;
      message += "[request text]";
      at = end;
    } else message += text[at++];
  }
  return { status, errorType: type?.replace(SECRET, "[redacted]").slice(0, 80) ?? null, message: message.slice(0, ERROR_TEXT_CHARS) };
}

/** `fetch` behind the ledger. `note(row)` receives one counts-only row per call, for the job's own journal. */
export function guardedFetch(inner, { ledger, phase, job, attempt, campaign = null, group = null, note = () => {} }) {
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "GET" || method === "HEAD" || isLoopbackHost(url.hostname)) return inner(input, init);
    let bodyText = init?.body;
    if (bodyText === undefined && input instanceof Request) bodyText = await input.clone().text();
    else if (bodyText !== undefined && typeof bodyText !== "string") bodyText = await new Response(bodyText).text();
    let body;
    try {
      body = JSON.parse(bodyText ?? "");
    } catch {}
    const call = classifyRequest(url, method, body);
    const forward = () => (input instanceof Request ? inner(input, init) : inner(input, { ...init, body: bodyText }));
    if (!call) return forward();
    const { ref } = call;
    const at = new Date().toISOString();
    if (!ADEV_PRICES[ref]) {
      note({ type: "guard", at, ref, reason: "no-price" });
      return refusal(`no registered price for ${ref}`);
    }
    const role = callRole(bodyText);
    const reserved = reserveUsd(ref, bodyText, body);
    const booked = ledger.reserve({ phase, job, attempt, ref, role, campaign, group, usd: reserved });
    if (booked.refused) {
      note({ type: "guard", at, ref, reason: booked.refused });
      return refusal(booked.refused);
    }
    const settle = (result) => {
      const { health, ...settled } = result;
      ledger.settle(booked.id, settled);
      const { usage = {}, usd = null, http = null, empty = false, refused = false } = settled;
      // A reply without usage keeps its reservation in the ledger, so the journal prices it the same: never as free.
      note({
        type: "call",
        at,
        ref,
        role,
        http,
        usd: usd ?? reserved,
        input: usage.inputTokens,
        output: usage.outputTokens,
        empty,
        refused,
        ...health,
      });
    };
    let response;
    try {
      response = await forward();
    } catch (error) {
      // The model may have worked on it: the reservation stands.
      settle({ http: 0 });
      throw error;
    }
    // A provider bills no failed request.
    if (!response.ok || !response.body) {
      settle({ usd: response.ok ? null : 0, http: response.status });
      if (response.status >= 400)
        void response
          .clone()
          .text()
          .catch(() => "")
          .then((text) => note({ type: "error", at, ref, role, ...providerErrorNote(response.status, text, bodyText) }))
          .catch(() => {});
      return response;
    }
    const [out, mine] = response.body.tee();
    void new Response(mine)
      .text()
      .then((text) => {
        const usage = normalizeUsageMetrics(parseRawUpstreamUsage(text));
        const flags = replyFlags(text);
        const health = replyHealth(text, body);
        settle({
          usd: usage?.inputTokens && wholeReply(text) ? callUsd(ref, usage) : null,
          http: response.status,
          usage: usage ?? {},
          ...flags,
          empty: health?.empty ?? flags.empty,
          health,
        });
      })
      .catch(() => settle({ http: response.status }));
    return new Response(out, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/** Every SQLite file a job opens, once each: the monitor shows the store paths a job really used. */
function watchStores(note, ledgerPath) {
  const seen = new Set([ledgerPath, "", ":memory:"]);
  for (const name of ["prepare", "query", "run", "exec"]) {
    const original = Database.prototype[name];
    Database.prototype[name] = function (...args) {
      if (!seen.has(this.filename)) {
        seen.add(this.filename);
        note({ type: "store", at: new Date().toISOString(), path: this.filename });
      }
      return original.apply(this, args);
    };
  }
}

export const jobJournalPath = (home, job) => join(home, "jobs", `${job.replace(/[^\w.+-]/g, "_")}.jsonl`);

/** Installed only when the campaign named the ledger and the job; a job without a name is refused, never unmetered. */
export function installCashGuard(env = process.env) {
  const path = env.PRISM_ADEV_CASH;
  if (!path) return null;
  const { PRISM_ADEV_JOB: job, PRISM_ADEV_PHASE: phase } = env;
  const campaign = Number(env.PRISM_ADEV_CAMPAIGN) || null;
  if (!job || !phase) throw new Error("AdevCash: PRISM_ADEV_JOB and PRISM_ADEV_PHASE are required beside PRISM_ADEV_CASH");
  const groupCap = Number(env.PRISM_ADEV_GROUP_CAP);
  const group = groupCap > 0 ? { prefix: env.PRISM_ADEV_GROUP ?? "", cap: groupCap } : null;
  const ledger = openCashLedger(path);
  const journal = jobJournalPath(dirname(path), job);
  mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
  const note = (row) => appendFileSync(journal, `${JSON.stringify({ attempt: env.PRISM_MEMORY_BENCH_ATTEMPT ?? null, ...row })}\n`);
  watchStores(note, path);
  globalThis.fetch = Object.assign(
    guardedFetch(globalThis.fetch, { ledger, phase, job, attempt: env.PRISM_MEMORY_BENCH_ATTEMPT ?? null, campaign, group, note }),
    { cashGuard: true },
  );
  return ledger;
}

installCashGuard();

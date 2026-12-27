/**
 * Plan 223.1 Task 2: which records of one memory scope may be folded into a survivor, and which are purged. Pure: no
 * I/O, no clock, no randomness; the same input gives the same output. Task 5's product job is a port of this file.
 * The rules, knobs and limits are registered in `docs/_evidence/memory-bench/223.1/design.md`; where that text leaves
 * room, the more cautious reading is taken and marked `Reading:` here.
 */

/** Every knob and its registered values, the base first in {@link BASE_VARIANT}. */
export const KNOBS = Object.freeze({
  carry: Object.freeze(["strict", "loose", "values"]),
  exchange: Object.freeze([false, 0.9, 0.8, 0.7, 0.5, 0.3]),
  episode: Object.freeze([false, "verified", "used", "any"]),
  exchangeToEpisode: Object.freeze([false, true]),
  purgeOrphans: Object.freeze([false, true]),
  keepRecent: Object.freeze([0, 3, 10]),
  grace: Object.freeze([0, 3, 10]),
});
export const BASE_VARIANT = Object.freeze({
  carry: "loose",
  exchange: 0.8,
  episode: "used",
  exchangeToEpisode: false,
  purgeOrphans: false,
  keepRecent: 3,
  grace: 3,
});
/** All that one survivor may carry, block headers included. */
export const SURVIVOR_CAP_BYTES = 8 * 1024;
/** Words in a run, and how many of the newest kept exchanges one run remembers (keeps the search near-linear). */
const RUN_WORDS = 8;
const HOLDERS_PER_RUN = 32;
/** How many candidate survivors are tried before a source is left alone. */
const SURVIVORS_TRIED = 3;
const LOOSE_WORDS = 3;

export function resolveVariant(input = {}) {
  for (const [knob, value] of Object.entries(input))
    if (!KNOBS[knob]?.includes(value)) throw new Error(`ConsolidateRules: ${knob}=${JSON.stringify(value)} is not a registered value`);
  return { ...BASE_VARIANT, ...input };
}

const bytes = (text) => Buffer.byteLength(text);

// --- text --------------------------------------------------------------------------------------------------------------

/** Text as the rules read and carry it: JSON-escaped quotes undone at any depth (so cleaning twice changes nothing), transcript entry references gone. */
export const cleanText = (text) =>
  text
    .replace(/\\+"/g, '"')
    .replace(/\s*\(entry entry_[^)]*\)/g, "")
    .replace(/\bentry_[0-9a-f-]{8,}/g, "");

/** Lines, then the sentences of a line. */
export const linesOf = (text) =>
  cleanText(text)
    .split("\n")
    .flatMap((line) => line.split(/(?<=[.!?][`"')\]]?)\s+(?=[\p{Lu}`"'([])/u))
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line));

const STOPWORDS = new Set(
  (
    "the and for that this with from was were are has have had not but you your his her its our their they them then than there here " +
    "will would can could should shall may might must been being into onto over under also any all each both more most some such only " +
    "very just when where which who whom whose what why how did does done doing about after before because while until during between " +
    "out off per via too own same other another these those she him let get got user assistant steps"
  ).split(" "),
);
/** Content words: letters only, three or more, never a piece of an id or a value such as `r-c73f5d`. */
export const contentWords = (text) =>
  (
    cleanText(text)
      .toLowerCase()
      .match(/(?<![\p{L}\p{N}_])\p{L}{3,}(?![\p{L}\p{N}_])/gu) ?? []
  ).filter((word) => !STOPWORDS.has(word));

const NOTE_ID = /^[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?$/;
const TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g;
const isDetailToken = (token) =>
  !NOTE_ID.test(token) &&
  !ISO_TIME.test(token) &&
  !/^<\/?[\w-]+>$/.test(token) && // a markup tag
  (/^https?:\/\//.test(token) ||
    /[\p{L}\p{N}>]\/|\/[\p{L}\p{N}<]/u.test(token) || // path
    /^v?\d+(?:\.\d+)+$/.test(token) || // version
    /^[\w-]{2,}\.[a-z]{1,5}$/i.test(token) || // file name
    (/\p{L}/u.test(token) && (/\d|_|[\p{L}\p{N}]-[\p{L}\p{N}]/u.test(token) || /\p{Ll}\p{Lu}/u.test(token))) || // identifier, error code
    /^\d{3,}$/.test(token));

/** The exact values a text holds: quoted and back-ticked spans, paths, URLs, versions, codes, identifiers, long numbers. */
export function detailValues(text) {
  const clean = cleanText(text).replace(TIMESTAMP, " ");
  const values = new Set();
  for (const [, tick, quote] of clean.matchAll(/`([^`\n]+)`|"([^"\n]+)"/g)) {
    const span = (tick ?? quote).trim();
    if (/\p{L}|\d{3}/u.test(span) && !NOTE_ID.test(span) && !ISO_TIME.test(span)) values.add(span);
  }
  for (const [raw] of clean.matchAll(/https?:\/\/[^\s"'`)\]]+|[\p{L}\p{N}_@~./<>*-]+/gu)) {
    const token = raw.replace(/^[-*<>]+(?=[\p{L}\p{N}])|[.,;:]+$|(?<![\p{L}\p{N}>])[-*]+$/gu, "");
    if (token && isDetailToken(token)) values.add(token);
  }
  return values;
}

const inWord = (char) => char !== undefined && /[\p{L}\p{N}_-]/u.test(char);
/** Whether `text` shows `value` whole: `s1` is not held by `alpha-s1`. */
export function holdsValue(text, value) {
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1))
    if (!(inWord(value[0]) && inWord(text[at - 1])) && !(inWord(value.at(-1)) && inWord(text[at + value.length]))) return true;
  return false;
}

/** The set of 8-word runs, over words with ids, times and session counters taken out. */
export function wordRuns(text) {
  const words = cleanText(text)
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((word) => word && !NOTE_ID.test(word) && !ISO_TIME.test(word) && !/^\d{1,2}$/.test(word));
  if (words.length < RUN_WORDS) return new Set([words.join(" ")]);
  return new Set(Array.from({ length: words.length - RUN_WORDS + 1 }, (_, at) => words.slice(at, at + RUN_WORDS).join(" ")));
}

/** A user turn's own words (an exchange), or the title (an episode); otherwise the first line. */
export function requestOf(note) {
  if (note.kind === "episode") return note.title ?? "";
  if (note.kind === "exchange" && note.text.startsWith("user:"))
    return note.text
      .slice(5)
      .split(/\n\s*\nassistant:/)[0]
      .trim();
  return note.text.split("\n")[0];
}

/** Everything a record says: recall shows and indexes an episode's title beside its text. */
export const fullText = (note) => (note.title ? `${note.title}\n${note.text}` : note.text);

const FEATURES = new WeakMap();
function featuresOf(note) {
  let features = FEATURES.get(note);
  if (!features) {
    const lines = linesOf(fullText(note)).map((text) => ({
      text,
      values: [...detailValues(text)],
      words: [...new Set(contentWords(text))],
    }));
    features = { clean: cleanText(fullText(note)), lines, words: new Set(contentWords(fullText(note))), runs: undefined };
    FEATURES.set(note, features);
  }
  return features;
}
const runsOf = (note) => (featuresOf(note).runs ??= wordRuns(note.text));

// --- records ------------------------------------------------------------------------------------------------------------

/** A stored record as the rules read it. */
export function noteOf(record) {
  const { fabric = {}, status = "verified", generated } = record.metadata ?? {};
  return {
    id: record.id,
    text: record.text,
    at: record.createdAt,
    status,
    kind: fabric.kind,
    created: fabric.created ?? 0,
    session: fabric.session,
    by: generated?.by,
    pinned: fabric.pinned === true,
    level: fabric.scope ?? "project",
    flagged: (fabric.flags?.length ?? 0) > 0,
    failed: fabric.episode ? fabric.episode.outcome !== "done" : (fabric.tags ?? []).some((tag) => tag.startsWith("failure:")),
    title: fabric.episode?.title,
    scopeHash: fabric.episode?.scopeHash,
    corrects: fabric.episode?.corrects,
    entries: fabric.sourceEntryIds ?? [],
    cites: (fabric.links ?? []).filter((link) => link.relation === "evidence").map((link) => link.id),
    used: (fabric.uses?.length ?? 0) > 0 || (fabric.useSessions ?? 0) > 0,
    supersedes: fabric.supersedes,
    mergedInto: fabric.mergedInto,
    archivedAt: fabric.archivedAt ?? fabric.validTo,
  };
}

const isActive = (note) => note.status !== "archived" && note.status !== "retired";
const newestFirst = (a, b) => b.created - a.created || (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1);

/**
 * The task each record belongs to. Reading: the design does not define a task. Sessions are one task when their episode
 * scope hash is equal, or when their first requests have the same words once numbers are dropped.
 */
function tasksOf(notes) {
  const parent = new Map();
  const find = (key) => {
    let root = key;
    while (parent.has(root)) root = parent.get(root);
    return root;
  };
  const join = (a, b) => {
    const [left, right] = [find(a), find(b)];
    if (left !== right) parent.set(left, right);
  };
  const sessionKey = (note) => `session:${note.session ?? note.id}`;
  const first = new Map();
  for (const note of [...notes].sort(newestFirst)) {
    if (note.kind === "exchange") first.set(sessionKey(note), note);
    if (note.scopeHash) join(sessionKey(note), `scope:${note.scopeHash}`);
  }
  for (const [key, note] of first) join(key, `request:${contentWords(requestOf(note).split("\n")[0]).join(" ")}`);
  return (note) => find(sessionKey(note));
}

/** Records no rule may fold or purge, with the reason. */
function protections(notes, { protectedIds = [], heldIds = [] }) {
  const out = new Map();
  const protect = (id, reason) => out.has(id) || out.set(id, reason);
  const [seeded, held] = [new Set(protectedIds), new Set(heldIds)];
  for (const note of notes) {
    if (note.pinned) protect(note.id, "pinned");
    if (held.has(note.id)) protect(note.id, "held");
    if (note.by === "human" || note.by === "import") protect(note.id, "human");
    if (note.level === "team") protect(note.id, "team");
    // Reading: a flagged (untrusted) note neither absorbs nor is absorbed, as in the product's duplicate merge.
    if (note.flagged) protect(note.id, "flagged");
    if (seeded.has(note.id) && isActive(note)) protect(note.id, "seeded");
    if (note.corrects && isActive(note)) protect(note.corrects, "corrected");
  }
  // Reading: "record of a task" is taken per kind, so a task keeps its newest episode and its newest exchange.
  const taskOf = tasksOf(notes);
  const seen = new Set();
  for (const note of notes.filter(({ kind }) => kind === "episode" || kind === "exchange").sort(newestFirst)) {
    const key = `${taskOf(note)}|${note.kind}|${note.failed}`;
    if (!seen.has(key)) protect(note.id, note.failed ? "newest-failed" : "newest-successful");
    seen.add(key);
  }
  return out;
}

// --- decisions ----------------------------------------------------------------------------------------------------------

/** What a survivor's carried blocks look like in text; the simulator appends exactly this. */
export const renderCarried = (carried) =>
  carried.map(({ sourceId, at, lines }) => `[from ${sourceId} ${at.slice(0, 10)}]\n${lines.join("\n")}`).join("\n");

/**
 * The source lines a survivor does not cover, in order; each one counts as covered once it is taken. `owed` are exact
 * values of records folded into the source, which the source may hold as plain words only: they still have to move on.
 */
function novelLines(lines, survivor, carried, mode, owed = []) {
  const own = featuresOf(survivor);
  const words = new Set(own.words);
  let text = own.clean;
  const add = (line) => {
    text += `\n${line.text}`;
    for (const word of line.words) words.add(word);
  };
  for (const block of carried) for (const line of block.lines) add({ text: line, words: contentWords(line) });
  const out = [];
  for (const line of lines) {
    const missingWords = line.words.filter((word) => !words.has(word)).length;
    const wordsNeeded = mode === "strict" ? 1 : mode === "loose" ? LOOSE_WORDS : Number.POSITIVE_INFINITY;
    const uncovered = (value) => !holdsValue(text, value);
    if (
      missingWords < wordsNeeded &&
      !line.values.some(uncovered) &&
      !owed.some((value) => holdsValue(line.text, value) && uncovered(value))
    )
      continue;
    out.push(line.text);
    add(line);
  }
  return out;
}

/**
 * Decide one scope. `notes` are {@link noteOf} records, `clock` is the scope's session ordinal, `protectedIds` the seeded
 * notes and `heldIds` the ids under legal hold.
 *
 * Returns `folds` ({ sourceId, survivorId, carried lines, purged }), with `survivorId` the last record of the chain;
 * `carried` (per survivor, the blocks it ends up holding); `purges` ({ id, reason }) and `skips` ({ id, reason }).
 */
export function decide({ notes, clock, protectedIds, heldIds }, variantInput) {
  const variant = resolveVariant(variantInput);
  const byId = new Map(notes.map((note) => [note.id, note]));
  const guarded = protections(notes, { protectedIds, heldIds });
  const skips = new Map();
  const into = new Map(); // source id -> survivor id, one step
  const carried = new Map(); // survivor id -> blocks
  const novel = new Map(); // source id -> its own novel lines
  const owes = new Map(); // record id -> the exact values of everything folded into it
  const age = (note) => clock - note.created;
  const open = (note) => {
    const reason = guarded.get(note.id) ?? (age(note) < variant.keepRecent ? "recent" : undefined);
    if (reason) skips.set(note.id, reason);
    return reason === undefined;
  };

  /** Copy what only `source` (and what it already carries) holds onto the first survivor it fits; nothing is cut. */
  function fold(source, survivors) {
    const owed = owes.get(source.id) ?? [];
    for (const survivor of survivors) {
      const held = carried.get(survivor.id) ?? [];
      const own = novelLines(featuresOf(source).lines, survivor, held, variant.carry, owed);
      if (bytes(own.join("\n")) > bytes(cleanText(source.text)) / 2) continue;
      const blocks = own.length ? [...held, { sourceId: source.id, at: source.at, lines: own }] : [...held];
      // A chain: what the source carried moves on with it.
      for (const block of carried.get(source.id) ?? []) {
        const lines = block.lines.map((text) => ({ text, values: [...detailValues(text)], words: contentWords(text) }));
        const left = novelLines(lines, survivor, blocks, variant.carry, owed);
        if (left.length) blocks.push({ ...block, lines: left });
      }
      if (blocks.length > held.length && bytes(renderCarried(blocks)) > SURVIVOR_CAP_BYTES) continue;
      if (blocks.length) carried.set(survivor.id, blocks);
      carried.delete(source.id);
      const values = featuresOf(source).lines.flatMap((line) => line.values);
      owes.set(survivor.id, [...new Set([...(owes.get(survivor.id) ?? []), ...owed, ...values])]);
      into.set(source.id, survivor.id);
      novel.set(source.id, own);
      skips.delete(source.id);
      return;
    }
    skips.set(source.id, survivors.length ? "details-do-not-fit" : "no-survivor");
  }

  // Newest first: an exchange only folds into a newer one that stays, so this rule makes no chains of its own.
  const exchanges = notes.filter((note) => note.kind === "exchange" && isActive(note)).sort(newestFirst);
  const holders = new Map();
  for (const source of exchanges) {
    if (variant.exchange !== false && open(source)) {
      const counts = new Map();
      for (const run of runsOf(source)) for (const holder of holders.get(run) ?? []) counts.set(holder, (counts.get(holder) ?? 0) + 1);
      const survivors = [...counts]
        .filter(([, count]) => count / runsOf(source).size >= variant.exchange)
        .sort((a, b) => b[1] - a[1] || newestFirst(a[0], b[0]))
        .slice(0, SURVIVORS_TRIED)
        .map(([holder]) => holder);
      fold(source, survivors);
    }
    // Reading: only the survivor's own words count towards the share, not the lines it carries.
    if (!into.has(source.id) && !source.flagged)
      for (const run of runsOf(source)) {
        const list = holders.get(run);
        if (!list) holders.set(run, [source]);
        else if (list.length < HOLDERS_PER_RUN) list.push(source);
      }
  }

  const episodes = notes.filter((note) => note.kind === "episode").sort(newestFirst);
  if (variant.exchangeToEpisode) {
    const bySession = Map.groupBy(
      episodes.filter((note) => isActive(note) && note.session !== undefined && !note.flagged),
      (note) => note.session,
    );
    for (const source of exchanges) {
      if (into.has(source.id) || source.session === undefined || !open(source)) continue;
      const entries = new Set(source.entries);
      const cited = (episode) => episode.entries.filter((id) => entries.has(id)).length;
      const survivors = [...(bySession.get(source.session) ?? [])].sort((a, b) => cited(b) - cited(a) || newestFirst(a, b));
      fold(source, survivors.slice(0, SURVIVORS_TRIED));
    }
  }

  // Reading: a Sleep note is a fact, preference or procedure; a trigger is not a place recall reads details from.
  const sleepNotes = notes
    .filter((note) => note.by === "sleep" && note.kind !== "trigger" && note.kind !== "episode" && isActive(note) && !note.flagged)
    .sort(newestFirst);
  if (variant.episode !== false) {
    const proven = (note) => variant.episode === "any" || note.status === "verified" || (variant.episode === "used" && note.used);
    const citing = new Map();
    for (const note of sleepNotes) if (proven(note)) for (const id of note.cites) citing.set(id, [...(citing.get(id) ?? []), note]);
    for (const source of episodes) {
      if (!open(source)) continue;
      // The note that needs the fewest carried bytes first.
      const cost = (note) =>
        bytes(novelLines(featuresOf(source).lines, note, carried.get(note.id) ?? [], variant.carry, owes.get(source.id)).join("\n"));
      const survivors = (citing.get(source.id) ?? [])
        .map((note) => [cost(note), note])
        .sort((a, b) => a[0] - b[0] || newestFirst(a[1], b[1]))
        .slice(0, SURVIVORS_TRIED)
        .map(([, note]) => note);
      fold(source, survivors);
    }
  }

  const last = (id) => {
    let at = into.get(id);
    while (into.has(at)) at = into.get(at);
    return at;
  };
  const gone = variant.keepRecent + variant.grace;
  const purges = [];
  const folds = [...into.keys()].map((id) => {
    const purged = age(byId.get(id)) >= gone;
    if (purged) purges.push({ id, reason: "folded" });
    return { sourceId: id, survivorId: last(id), via: into.get(id), lines: novel.get(id), purged };
  });

  if (variant.purgeOrphans) {
    const superseded = new Set(notes.map((note) => note.supersedes).filter(Boolean));
    const cited = new Set(sleepNotes.flatMap((note) => note.cites));
    const clockAt = (time) => notes.reduce((max, note) => (note.at <= time ? Math.max(max, note.created) : max), 0);
    for (const note of notes) {
      if (isActive(note) || into.has(note.id)) continue;
      // Reading: a merged or superseded note has a successor, so it is left alone. So is one an active Sleep note cites
      // whose fold was refused or not allowed: its details have not moved, and D1 allows the deletion only once they have.
      if (cited.has(note.id) && !guarded.has(note.id)) {
        if (!skips.has(note.id)) skips.set(note.id, "cited");
        continue;
      }
      const reason =
        guarded.get(note.id) ??
        (note.mergedInto || superseded.has(note.id)
          ? "has-successor"
          : // Reading: the grace runs from the archiving, not only from the writing.
            age(note) < gone || note.archivedAt === undefined || clock - clockAt(note.archivedAt) < variant.grace
            ? "in-grace"
            : undefined);
      if (reason) skips.set(note.id, reason);
      else {
        skips.delete(note.id);
        purges.push({ id: note.id, reason: "orphan" });
      }
    }
  }
  return { folds, carried, purges, skips: [...skips].map(([id, reason]) => ({ id, reason })) };
}

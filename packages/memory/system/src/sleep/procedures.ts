/**
 * Sleep's `procedures` job (plan 221 Task 5, design §5.6.2, §5.7): a way of doing a task that repeats across successful
 * episodes becomes a candidate `procedure` note. One success is anecdote and Rehearsal already records an explicit
 * how-to, so extraction is gated on repetition and runs offline.
 *
 * - **Selection, lexical and offline.** Each successful episode (`outcome: "done"`) written since the job's cursor
 *   seeds one cluster: the scope's other successful episodes that share a file area (a file or its directory), a cue
 *   entity or key, or enough words (term-set Dice at least {@link PROCEDURE_DICE}). A cluster is asked only when it
 *   holds at least `minEpisodes` episodes from at least 2 sessions, and not when a Sleep procedure already cites its
 *   seed or an earlier cluster of the run holds all its episodes.
 * - **Write.** One `sleep.model` call per cluster, at most `maxClustersPerRun` per scope in one sleep. The model gives
 *   one procedure in plan 220 Task 2's shape citing its episodes, or none; the shared validator checks the shape. The
 *   job checks the support itself (at least `minEpisodes` cited episodes from at least 2 sessions), then writes
 *   through Rehearsal's write gate as a `candidate` stamped `generated.by: "sleep"`, citing the episodes as evidence.
 * - **One subject per procedure.** An existing procedure the model names in `replaces`, or one with the same `when` or
 *   the same key, is superseded with lineage. When every cited episode records the same single failure, the procedure
 *   takes that failure's `fix-<signature>` key, the key the deterministic fix writer and Rehearsal give it (plan 220.1
 *   Task 12.5), so the three writers meet on one note. A human-written or graduated procedure is never superseded.
 *
 * Episodes are read, never edited (I8).
 */
import type { JsonObject, ModelClient } from "@arnilo/prism";
import { analyzeLexical, lexicalDice, type Memory, type VectorStore } from "@arnilo/prism-memory-system/core";
import { fixProcedureKey } from "../ltm/fix-procedures.js";
import { EVIDENCE_RELATION, MAX_EVIDENCE_IDS } from "../ltm/lessons.js";
import type { MemoryProcedureWhen } from "../ltm/procedures.js";
import type { RehearsalWriteContext, RehearsalWriteInput, RehearsalWriteResult } from "../ltm/rehearsal-write.js";
import { FAILURE_TAG_PREFIX } from "../ltm/rehearsal-write.js";
import { globMatches } from "../ltm/scope/glob.js";
import type { MemoryNoteScope } from "../ltm/types.js";
import { readSleepPosition } from "./cursor.js";
import type { SleepCursorPosition, SleepJob, SleepJobRun, SleepUsage } from "./jobs.js";
import { addUsage, askSleepModel } from "./model.js";
import { declinesProcedure, PROCEDURES_SYSTEM, type ProposedProcedure, parseProcedure, proceduresPrompt } from "./procedures-prompt.js";
import { type ScannedNote, scanScopeNotes } from "./scan.js";

/** `sleep.procedures.minEpisodes`: successful episodes, from at least 2 sessions, a procedure must repeat in. */
export const DEFAULT_PROCEDURES_MIN_EPISODES = 3;
/** `sleep.procedures.maxClustersPerRun`: clusters (one model call each) per scope in one sleep. */
export const DEFAULT_PROCEDURES_MAX_CLUSTERS = 8;
/** Term-set Dice at which two episodes are about the same kind of task. */
export const PROCEDURE_DICE = 0.35;
/** Episodes one cluster shows the model, the seed first. */
export const MAX_PROCEDURE_EPISODES = 12;
/** Stored procedures one cluster shows the model. */
export const MAX_CLUSTER_PROCEDURES = 4;
/** Sessions that must show a procedure, whatever `minEpisodes` is: one session repeating itself is not repetition. */
const MIN_SESSIONS = 2;
const SIGNATURE = /^[0-9a-f]{12}$/;

export type ProceduresWrite = (input: RehearsalWriteInput, context: RehearsalWriteContext) => Promise<RehearsalWriteResult>;

export interface ProceduresDeps {
  readonly memories: readonly Memory[];
  /** Each scope's level, in the memories' order. Sleep writes only into a `project` or `user` scope. */
  readonly levels: readonly MemoryNoteScope[];
  readonly store: VectorStore;
  /** `sleep.model`, else the agent's model. */
  readonly client?: () => ModelClient;
  /** Rehearsal's write gate. Absent: the job proposes nothing. */
  readonly write?: ProceduresWrite;
  readonly minEpisodes?: number;
  readonly maxClustersPerRun?: number;
  readonly now?: () => number;
}

interface Episode {
  readonly note: ScannedNote;
  readonly title: string;
  readonly excerpts: readonly string[];
  readonly files: ReadonlySet<string>;
  /** Directories of `files`: the file area. */
  readonly areas: ReadonlySet<string>;
  readonly subjects: ReadonlySet<string>;
  readonly terms: ReadonlySet<string>;
  readonly failures: ReadonlySet<string>;
  readonly date: string;
}

interface Procedure {
  readonly note: ScannedNote;
  readonly when?: MemoryProcedureWhen;
  readonly key?: string;
  readonly terms: ReadonlySet<string>;
  /** Ids this procedure cites as evidence, when Sleep wrote it. */
  readonly sleepCites: readonly string[];
  /** Human-written or graduated: never superseded by Sleep. */
  readonly protected: boolean;
}

interface Cluster {
  readonly seedAt: number;
  readonly episodes: readonly Episode[];
  readonly procedures: readonly Procedure[];
}

interface ProceduresItem {
  readonly level: "project" | "user";
  readonly clusters: readonly Cluster[];
  /** Every current procedure of the scope: what a proposal may supersede. */
  readonly stored: readonly Procedure[];
  readonly base: Pick<SleepCursorPosition, "changes" | "sessions">;
}

type Outcome = "procedures" | "unsupported" | "refused" | "kept";

export function createProceduresJob(deps: ProceduresDeps): SleepJob<ProceduresItem> {
  const now = deps.now ?? Date.now;
  const minEpisodes = deps.minEpisodes ?? DEFAULT_PROCEDURES_MIN_EPISODES;
  const maxClusters = deps.maxClustersPerRun ?? DEFAULT_PROCEDURES_MAX_CLUSTERS;
  return {
    name: "procedures",
    usesModel: true,
    async select(cursor, scope, signal) {
      const at = now();
      const { changes } = await readSleepPosition(deps.store, scope, signal);
      const position = { ...(changes === undefined ? {} : { changes }), at };
      if (cursor?.changes !== undefined && changes !== undefined && cursor.changes === changes) return { items: [], position };
      const memory = deps.memories[scope.index];
      const level = deps.levels[scope.index];
      if (memory === undefined || (level !== "project" && level !== "user")) return { items: [], position };
      const notes = await scanScopeNotes(deps.store, memory, scope, {
        accept: (metadata) => (metadata.kind === "episode" && metadata.episode?.outcome === "done") || metadata.kind === "procedure",
        ...(signal === undefined ? {} : { signal }),
      });
      const episodes = notes.filter((note) => note.metadata.kind === "episode" && note.text.trim().length > 0).map(toEpisode);
      const stored = notes.filter((note) => note.metadata.kind === "procedure").map(toProcedure);
      const clusters = clustersOf(episodes, stored, cursor?.at, minEpisodes);
      if (clusters.length === 0) return { items: [], position };
      const base = {
        ...(cursor?.changes === undefined ? {} : { changes: cursor.changes }),
        ...(cursor?.sessions === undefined ? {} : { sessions: cursor.sessions }),
      };
      const next = clusters[maxClusters];
      return {
        items: [{ level, clusters: clusters.slice(0, maxClusters), stored, base }],
        position: next === undefined ? position : { ...base, at: next.seedAt - 1 },
      };
    },
    async run(items, budget) {
      let read = 0;
      let written = 0;
      let rejected = 0;
      let calls = 0;
      let usage: SleepUsage | undefined;
      let resume: SleepCursorPosition | undefined;
      const detail = { clusters: 0, procedures: 0, superseded: 0, none: 0, malformed: 0, unsupported: 0, refused: 0, kept: 0 };
      // The write gate's reason per refused proposal, counted (a code, never the procedure's text).
      const refusedBy: Record<string, number> = {};
      scopes: for (const item of items) {
        for (const cluster of item.clusters) {
          if (
            budget.signal?.aborted ||
            budget.expired() ||
            budget.remainingCalls() === 0 ||
            deps.client === undefined ||
            deps.write === undefined
          ) {
            resume = { ...item.base, at: cluster.seedAt - 1 };
            break scopes;
          }
          const sessions = sessionLabels(cluster.episodes);
          const prompt = proceduresPrompt(
            {
              episodes: cluster.episodes.map((episode) => ({
                date: episode.date,
                session: sessions.get(episode.note.session ?? "") ?? "?",
                title: episode.title,
                text: episode.note.text,
                ...(episode.files.size === 0 ? {} : { files: [...episode.files] }),
              })),
              procedures: cluster.procedures.map((procedure) => ({
                text: procedure.note.text,
                ...(procedure.when === undefined ? {} : { when: procedure.when }),
              })),
            },
            minEpisodes,
          );
          const answer = await askSleepModel(deps.client, PROCEDURES_SYSTEM, prompt, budget);
          calls += 1;
          usage = addUsage(usage, answer.usage);
          if (answer.failed) {
            // A provider failure judged nothing: this cluster and the rest stay for the next sleep.
            resume = { ...item.base, at: cluster.seedAt - 1 };
            break scopes;
          }
          detail.clusters += 1;
          read += cluster.episodes.length;
          const proposal = parseProcedure(answer.text, { episodes: cluster.episodes.length, procedures: cluster.procedures.length });
          if (proposal === undefined) {
            if (declinesProcedure(answer.text)) detail.none += 1;
            else {
              detail.malformed += 1;
              rejected += 1;
            }
            continue;
          }
          const result = await writeProposal(deps.write, item, cluster, proposal, minEpisodes, budget.signal);
          detail[result.outcome] += 1;
          if (result.reason !== undefined) refusedBy[result.reason] = (refusedBy[result.reason] ?? 0) + 1;
          if (result.outcome === "procedures") {
            written += 1;
            if (result.superseded) detail.superseded += 1;
          } else rejected += 1;
        }
      }
      return {
        read,
        written,
        rejected,
        calls,
        ...(usage === undefined ? {} : { usage }),
        complete: resume === undefined,
        ...(resume === undefined ? {} : { resume }),
        detail: { ...detail, refusedBy } as unknown as JsonObject,
      } satisfies SleepJobRun;
    },
  };
}

/** One proposal: the support rule, the subject it replaces, then Rehearsal's write gate. */
async function writeProposal(
  write: ProceduresWrite,
  item: ProceduresItem,
  cluster: Cluster,
  proposal: ProposedProcedure,
  minEpisodes: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly outcome: Outcome; readonly superseded?: boolean; readonly reason?: string }> {
  const episodes = proposal.episodes.flatMap((index) => cluster.episodes[index] ?? []);
  // Repetition is counted here, never taken from the model: enough episodes, and more than one session.
  const sessions = new Set(episodes.flatMap((episode) => (episode.note.session === undefined ? [] : [episode.note.session])));
  if (episodes.length < minEpisodes || sessions.size < MIN_SESSIONS) return { outcome: "unsupported" };
  // Plan 220.1 Task 12.5: every cited episode fixed the same one failure → the shared fix key.
  const common = [...(episodes[0]?.failures ?? [])].filter((signature) => episodes.every((episode) => episode.failures.has(signature)));
  const fixKey = common.length === 1 && common[0] !== undefined ? fixProcedureKey(common[0]) : undefined;
  const wantedKey = proposal.key ?? fixKey;
  const named = proposal.replaces === undefined ? undefined : cluster.procedures[proposal.replaces];
  const target =
    named ??
    item.stored.find((procedure) => wantedKey !== undefined && procedure.key === wantedKey) ??
    item.stored.find((procedure) => procedure.when !== undefined && sameWhen(procedure.when, proposal.when));
  if (target?.protected === true) return { outcome: "kept" };
  const key = wantedKey ?? target?.key;
  const cited = episodes.slice(0, MAX_EVIDENCE_IDS);
  const ids = cited.map((episode) => episode.note.id);
  const result = await write(
    {
      kind: "procedure",
      text: proposal.text,
      scope: item.level,
      sourceIds: ids,
      evidence: ids,
      when: proposal.when,
      ...(proposal.steps === undefined ? {} : { steps: proposal.steps }),
      ...(proposal.preconditions === undefined ? {} : { preconditions: proposal.preconditions }),
      ...(key === undefined ? {} : { key }),
      ...(target === undefined ? {} : { supersedes: target.note.id }),
    },
    {
      writer: "sleep",
      // Grounding: every content term of the summary, steps and preconditions must appear in the cited episodes.
      sourceTexts: cited.map((episode) =>
        [episode.title, episode.note.text, ...episode.excerpts].filter((text) => text.length > 0).join("\n"),
      ),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return result.ok ? { outcome: "procedures", superseded: target !== undefined } : { outcome: "refused", reason: result.reason };
}

function toEpisode(note: ScannedNote): Episode {
  const episode = note.metadata.episode;
  const title = episode?.title ?? "";
  const files = new Set((episode?.files ?? []).map((file) => file.trim().toLowerCase()));
  const areas = new Set([...files].map((file) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".")));
  return {
    note,
    title,
    excerpts: (episode?.excerpts ?? []).map((excerpt) => excerpt.text),
    files,
    areas,
    subjects: subjectsOf(note),
    terms: analyzeLexical(`${title}\n${note.text}`),
    failures: new Set(
      (note.metadata.tags ?? [])
        .filter((tag) => tag.startsWith(FAILURE_TAG_PREFIX))
        .map((tag) => tag.slice(FAILURE_TAG_PREFIX.length))
        .filter((signature) => SIGNATURE.test(signature)),
    ),
    date: (episode?.startedAt ?? new Date(note.writtenAt).toISOString()).slice(0, 10),
  };
}

function toProcedure(note: ScannedNote): Procedure {
  const procedure = note.metadata.procedure;
  return {
    note,
    ...(procedure?.when === undefined ? {} : { when: procedure.when }),
    ...(note.metadata.key === undefined ? {} : { key: note.metadata.key }),
    terms: analyzeLexical(`${procedure?.when?.task ?? ""}\n${note.text}`),
    sleepCites:
      note.by === "sleep" ? (note.metadata.links ?? []).filter((link) => link.relation === EVIDENCE_RELATION).map((link) => link.id) : [],
    protected: note.by === "human" || procedure?.skill?.state === "graduated",
  };
}

function subjectsOf(note: ScannedNote): ReadonlySet<string> {
  return new Set(
    [...(note.metadata.cues?.entities ?? []), ...(note.metadata.key === undefined ? [] : [note.metadata.key])].map((value) =>
      value.trim().toLowerCase(),
    ),
  );
}

/** How strongly two episodes are the same kind of task: shared files, file areas and subjects, then words; 0 when not. */
function affinity(a: Episode, b: Episode): number {
  let shared = 0;
  for (const file of a.files) if (b.files.has(file)) shared += 1;
  for (const area of a.areas) if (b.areas.has(area)) shared += 1;
  for (const subject of a.subjects) if (b.subjects.has(subject)) shared += 1;
  const dice = lexicalDice(a.terms, b.terms);
  if (shared === 0 && dice < PROCEDURE_DICE) return 0;
  return shared + dice;
}

/** How strongly a stored procedure is about the seed's task: its globs or tool, its key, or its words. */
function relevance(seed: Episode, procedure: Procedure): number {
  let score = 0;
  const paths = procedure.when?.paths ?? [];
  for (const file of seed.files) if (paths.some((glob) => globMatches(glob, file))) score += 1;
  if (procedure.key !== undefined && seed.subjects.has(procedure.key.toLowerCase())) score += 1;
  const dice = lexicalDice(seed.terms, procedure.terms);
  return score === 0 && dice < PROCEDURE_DICE ? 0 : score + dice;
}

function clustersOf(
  episodes: readonly Episode[],
  stored: readonly Procedure[],
  since: number | undefined,
  minEpisodes: number,
): readonly Cluster[] {
  const cited = new Set(stored.flatMap((procedure) => procedure.sleepCites));
  const seeds = episodes
    .filter((episode) => since === undefined || episode.note.writtenAt > since)
    .sort((a, b) => a.note.writtenAt - b.note.writtenAt || a.note.id.localeCompare(b.note.id));
  const clusters: Cluster[] = [];
  const held: ReadonlySet<string>[] = [];
  for (const seed of seeds) {
    if (cited.has(seed.note.id)) continue;
    const neighbours = episodes
      .filter((episode) => episode.note.id !== seed.note.id)
      .map((episode) => ({ episode, score: affinity(seed, episode) }))
      .filter(({ score }) => score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || a.episode.note.writtenAt - b.episode.note.writtenAt || a.episode.note.id.localeCompare(b.episode.note.id),
      )
      .slice(0, MAX_PROCEDURE_EPISODES - 1)
      .map(({ episode }) => episode);
    const members = [seed, ...neighbours];
    const sessions = new Set(members.flatMap((episode) => (episode.note.session === undefined ? [] : [episode.note.session])));
    if (members.length < minEpisodes || sessions.size < MIN_SESSIONS) continue;
    const ids = new Set(members.map((episode) => episode.note.id));
    if (held.some((earlier) => [...ids].every((id) => earlier.has(id)))) continue;
    held.push(ids);
    const procedures = stored
      .map((procedure) => ({
        procedure,
        score: (procedure.sleepCites.some((id) => ids.has(id)) ? 10 : 0) + relevance(seed, procedure),
      }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.procedure.note.id.localeCompare(b.procedure.note.id))
      .slice(0, MAX_CLUSTER_PROCEDURES)
      .map(({ procedure }) => procedure);
    clusters.push({ seedAt: seed.note.writtenAt, episodes: members, procedures });
  }
  return clusters;
}

/** Two `when` clauses that set the same fields to the same values (case-folded phrases, globs as a set). */
export function sameWhen(a: MemoryProcedureWhen, b: MemoryProcedureWhen): boolean {
  const fold = (text: string | undefined) => text?.toLowerCase().replace(/\s+/g, " ").trim();
  const globs = (paths: readonly string[] | undefined) => (paths === undefined ? undefined : [...new Set(paths)].sort().join("\n"));
  return fold(a.task) === fold(b.task) && fold(a.scope) === fold(b.scope) && a.tool === b.tool && globs(a.paths) === globs(b.paths);
}

/** S1, S2, ... per distinct session in the cluster, in episode order: the model sees grouping, never ids. */
function sessionLabels(episodes: readonly Episode[]): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const episode of episodes) {
    const session = episode.note.session;
    if (session !== undefined && !labels.has(session)) labels.set(session, `S${labels.size + 1}`);
  }
  return labels;
}

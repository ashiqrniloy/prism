/**
 * Sleep's `semanticize` job (plan 221 Task 4, design §5.7): a claim that recurs across episodes becomes a semantic
 * note, the complementary-learning-systems step from episodes to knowledge that Rehearsal cannot take inside one
 * session.
 *
 * - **Selection, lexical and offline.** Each episode written since the job's cursor seeds one cluster: the active
 *   episodes of the same scope that share a file, a cue entity or key, or enough words (term-set Dice at least
 *   {@link SEMANTICIZE_DICE}) with it, and the stored facts, decisions and preferences about them. A cluster is a
 *   candidate only when it holds at least `minEpisodes` episodes from at least 2 sessions. A cluster whose seed a
 *   Sleep note already cites, or whose episodes another cluster of this run already holds, is not asked.
 * - **Write.** One model call per cluster, at most `maxClustersPerRun` clusters per scope in one sleep. The model
 *   proposes `fact`, `decision` or `preference` notes that cite their episodes, with cues, or none. The job checks
 *   the support itself: a note must cite at least `minEpisodes` of the cluster's episodes from at least 2 sessions.
 *   Each note then goes through Rehearsal's write gate (trust, secret, ephemeral, derivable, grounding in the cited
 *   texts, same-subject collision) as a `candidate` stamped `generated.by: "sleep"`, with the cited ids as
 *   `evidence` links, so it can earn trust on probation and by use like Rehearsal's.
 * - **Scope.** A scope's episodes write only into that scope: a project episode never yields a user note. The
 *   `evidence` links enforce it again on write.
 *
 * Episodes are read, never edited (I8), and never deleted here: the `forget` job archives them later by strength.
 */
import type { JsonObject, ModelClient } from "@arnilo/prism";
import { analyzeLexical, lexicalDice, type Memory, type VectorStore } from "@arnilo/prism-memory-system/core";
import { EVIDENCE_RELATION, MAX_EVIDENCE_IDS } from "../ltm/lessons.js";
import { normalizeNoteStatus } from "../ltm/lifecycle/status.js";
import type { RehearsalWriteContext, RehearsalWriteInput, RehearsalWriteResult } from "../ltm/rehearsal-write.js";
import { type MemoryNoteMetadata, type MemoryNoteScope, parseMemoryNoteMetadata } from "../ltm/types.js";
import { readSleepPosition } from "./cursor.js";
import type { SleepCursorPosition, SleepJob, SleepJobRun, SleepScope, SleepUsage } from "./jobs.js";
import { addUsage, askSleepModel } from "./model.js";
import {
  type ProposedSemanticNote,
  parseSemanticNotes,
  SEMANTIC_KINDS,
  SEMANTICIZE_SYSTEM,
  semanticizePrompt,
} from "./semanticize-prompt.js";

/** `sleep.semanticize.minEpisodes`: episodes a claim must recur in (from at least 2 sessions). */
export const DEFAULT_SEMANTICIZE_MIN_EPISODES = 3;
/** `sleep.semanticize.maxClustersPerRun`: clusters (one model call each) per scope in one sleep. */
export const DEFAULT_SEMANTICIZE_MAX_CLUSTERS = 8;
/** Term-set Dice at which two episodes, or an episode and a note, share a subject. */
export const SEMANTICIZE_DICE = 0.35;
/** Episodes one cluster shows the model, the seed first. */
export const MAX_CLUSTER_EPISODES = 12;
/** Stored notes one cluster shows the model. */
export const MAX_CLUSTER_NOTES = 6;
const SCAN_PAGE = 500;
const GET_BATCH = 1_000;
/** Sessions that must show a claim, whatever `minEpisodes` is: one session repeating itself is not recurrence. */
const MIN_SESSIONS = 2;

const NOTE_KINDS: ReadonlySet<string> = new Set(SEMANTIC_KINDS);

export type SemanticizeWrite = (input: RehearsalWriteInput, context: RehearsalWriteContext) => Promise<RehearsalWriteResult>;

export interface SemanticizeDeps {
  readonly memories: readonly Memory[];
  /** Each scope's level, in the memories' order. Sleep writes only into a `project` or `user` scope. */
  readonly levels: readonly MemoryNoteScope[];
  readonly store: VectorStore;
  /** `sleep.model`, else the agent's model. */
  readonly client?: () => ModelClient;
  /** Rehearsal's write gate. Absent: the job proposes nothing. */
  readonly write?: SemanticizeWrite;
  readonly minEpisodes?: number;
  readonly maxClustersPerRun?: number;
  readonly now?: () => number;
}

interface Member {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly title: string;
  /** Excerpt texts an episode keeps: part of what a written note may be grounded in. */
  readonly excerpts: readonly string[];
  readonly files: ReadonlySet<string>;
  /** Cue entities and the key, lower-cased. */
  readonly subjects: ReadonlySet<string>;
  readonly terms: ReadonlySet<string>;
  readonly writtenAt: number;
  readonly date: string;
  readonly session?: string;
  /** Ids a Sleep-written note cites as evidence. */
  readonly sleepCites: readonly string[];
}

interface Cluster {
  readonly seedAt: number;
  readonly episodes: readonly Member[];
  readonly notes: readonly Member[];
}

interface SemanticizeItem {
  readonly scope: SleepScope;
  readonly level: "project" | "user";
  readonly clusters: readonly Cluster[];
  /** The cursor's change and clock fields before this read, kept in a partial position so the next sleep reads again. */
  readonly base: Pick<SleepCursorPosition, "changes" | "sessions">;
}

export function createSemanticizeJob(deps: SemanticizeDeps): SleepJob<SemanticizeItem> {
  const now = deps.now ?? Date.now;
  const minEpisodes = deps.minEpisodes ?? DEFAULT_SEMANTICIZE_MIN_EPISODES;
  const maxClusters = deps.maxClustersPerRun ?? DEFAULT_SEMANTICIZE_MAX_CLUSTERS;
  return {
    name: "semanticize",
    usesModel: true,
    async select(cursor, scope, signal) {
      const at = now();
      const { changes } = await readSleepPosition(deps.store, scope, signal);
      const position = { ...(changes === undefined ? {} : { changes }), at };
      if (cursor?.changes !== undefined && changes !== undefined && cursor.changes === changes) return { items: [], position };
      const memory = deps.memories[scope.index];
      const level = deps.levels[scope.index];
      if (memory === undefined || (level !== "project" && level !== "user")) return { items: [], position };
      const { episodes, notes } = await members(deps.store, memory, scope, signal);
      const clusters = clustersOf(episodes, notes, cursor?.at, minEpisodes);
      const base = {
        ...(cursor?.changes === undefined ? {} : { changes: cursor.changes }),
        ...(cursor?.sessions === undefined ? {} : { sessions: cursor.sessions }),
      };
      if (clusters.length === 0) return { items: [], position };
      // More clusters than one sleep may ask: the rest wait, re-read from the first one left out.
      const next = clusters[maxClusters];
      const kept = clusters.slice(0, maxClusters);
      return {
        items: [{ scope, level, clusters: kept, base }],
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
      const detail = { clusters: 0, notes: 0, none: 0, unsupported: 0, refused: 0 };
      // The write gate's reason per refused proposal, counted (a code, never the note's text).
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
          const prompt = semanticizePrompt(
            {
              episodes: cluster.episodes.map((episode) => ({
                date: episode.date,
                session: sessions.get(episode.session ?? "") ?? "?",
                title: episode.title,
                text: episode.text,
                ...(episode.files.size === 0 ? {} : { files: [...episode.files] }),
              })),
              notes: cluster.notes.map((note) => ({ kind: note.kind, text: note.text })),
            },
            minEpisodes,
          );
          const answer = await askSleepModel(deps.client, SEMANTICIZE_SYSTEM, prompt, budget);
          calls += 1;
          usage = addUsage(usage, answer.usage);
          if (answer.failed) {
            // A provider failure judged nothing: this cluster and the rest stay for the next sleep.
            resume = { ...item.base, at: cluster.seedAt - 1 };
            break scopes;
          }
          detail.clusters += 1;
          read += cluster.episodes.length;
          const proposals = parseSemanticNotes(answer.text, { episodes: cluster.episodes.length, notes: cluster.notes.length });
          if (proposals.length === 0) detail.none += 1;
          for (const proposal of proposals) {
            const { outcome, reason } = await writeProposal(deps.write, item.level, cluster, proposal, minEpisodes, budget.signal);
            detail[outcome] += 1;
            if (reason !== undefined) refusedBy[reason] = (refusedBy[reason] ?? 0) + 1;
            if (outcome === "notes") written += 1;
            else rejected += 1;
          }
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

/** One proposal: the support rule, then Rehearsal's write gate. */
async function writeProposal(
  write: SemanticizeWrite,
  level: "project" | "user",
  cluster: Cluster,
  proposal: ProposedSemanticNote,
  minEpisodes: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly outcome: "notes" | "unsupported" | "refused"; readonly reason?: string }> {
  const episodes = proposal.episodes.flatMap((index) => cluster.episodes[index] ?? []);
  const notes = proposal.notes.flatMap((index) => cluster.notes[index] ?? []);
  // Recurrence is counted here, never taken from the model: enough episodes, and more than one session.
  const sessions = new Set(episodes.flatMap((episode) => (episode.session === undefined ? [] : [episode.session])));
  if (episodes.length < minEpisodes || sessions.size < MIN_SESSIONS) return { outcome: "unsupported" };
  const cited = [...episodes, ...notes].slice(0, MAX_EVIDENCE_IDS);
  const ids = cited.map((member) => member.id);
  const result = await write(
    {
      kind: proposal.kind,
      text: proposal.text,
      scope: level,
      sourceIds: ids,
      evidence: ids,
      ...(proposal.key === undefined ? {} : { key: proposal.key }),
      ...(proposal.cues === undefined ? {} : { cues: proposal.cues }),
    },
    {
      writer: "sleep",
      // Grounding: every content term of the note must appear in what it cites.
      sourceTexts: cited.map((member) => [member.title, member.text, ...member.excerpts].filter((text) => text.length > 0).join("\n")),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return result.ok ? { outcome: "notes" } : { outcome: "refused", reason: result.reason };
}

/** The scope's active, unflagged episodes and semantic notes, with their text. */
async function members(
  store: VectorStore,
  memory: Memory,
  scope: SleepScope,
  signal?: AbortSignal,
): Promise<{ readonly episodes: readonly Member[]; readonly notes: readonly Member[] }> {
  const scan = store.scanMetadata;
  if (scan === undefined) return { episodes: [], notes: [] };
  const rows: { id: string; metadata: MemoryNoteMetadata; writtenAt: number; by?: string; session?: string }[] = [];
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await scan({
      scope: { tenantId: scope.tenantId, resourceId: scope.resourceId },
      limit: SCAN_PAGE,
      ...(cursor === undefined ? {} : { cursor }),
      ...(signal === undefined ? {} : { signal }),
    });
    for (const row of page.rows) {
      const metadata = parseMemoryNoteMetadata(row.metadata);
      if (metadata === undefined || (metadata.kind !== "episode" && !NOTE_KINDS.has(metadata.kind))) continue;
      if ((metadata.flags?.length ?? 0) > 0 || metadata.validTo !== undefined) continue;
      const status = normalizeNoteStatus(row.metadata?.status as string | undefined, "verified");
      if (status !== "candidate" && status !== "verified") continue;
      const generated = row.metadata?.generated as { by?: unknown; at?: unknown; session?: unknown } | undefined;
      const stamped = typeof generated?.at === "string" ? Date.parse(generated.at) : Number.NaN;
      const created = Date.parse(row.createdAt);
      const session = metadata.session ?? (typeof generated?.session === "string" ? generated.session : undefined);
      rows.push({
        id: row.id,
        metadata,
        writtenAt: Math.max(Number.isFinite(created) ? created : 0, Number.isFinite(stamped) ? stamped : 0),
        ...(typeof generated?.by === "string" ? { by: generated.by } : {}),
        ...(session === undefined ? {} : { session }),
      });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  const text = new Map<string, string>();
  for (let index = 0; index < rows.length; index += GET_BATCH) {
    const ids = rows.slice(index, index + GET_BATCH).map((row) => row.id);
    for (const record of await memory.get(ids, signal === undefined ? {} : { signal })) text.set(record.id, record.text);
  }
  const episodes: Member[] = [];
  const notes: Member[] = [];
  for (const row of rows) {
    const body = text.get(row.id);
    if (body === undefined || body.trim().length === 0) continue;
    const episode = row.metadata.episode;
    const title = episode?.title ?? "";
    const subjects = new Set(
      [...(row.metadata.cues?.entities ?? []), ...(row.metadata.key === undefined ? [] : [row.metadata.key])].map((value) =>
        value.trim().toLowerCase(),
      ),
    );
    const member: Member = {
      id: row.id,
      kind: row.metadata.kind,
      text: body,
      title,
      excerpts: (episode?.excerpts ?? []).map((excerpt) => excerpt.text),
      files: new Set((episode?.files ?? []).map((file) => file.trim().toLowerCase())),
      subjects,
      terms: analyzeLexical(`${title}\n${body}`),
      writtenAt: row.writtenAt,
      date: (episode?.startedAt ?? new Date(row.writtenAt).toISOString()).slice(0, 10),
      ...(row.session === undefined ? {} : { session: row.session }),
      sleepCites:
        row.by === "sleep" ? (row.metadata.links ?? []).filter((link) => link.relation === EVIDENCE_RELATION).map((link) => link.id) : [],
    };
    (row.metadata.kind === "episode" ? episodes : notes).push(member);
  }
  return { episodes, notes };
}

/** How strongly two members share a subject: shared files and subjects first, then words; 0 when they do not. */
function affinity(a: Member, b: Member): number {
  let shared = 0;
  for (const file of a.files) if (b.files.has(file)) shared += 1;
  for (const subject of a.subjects) if (b.subjects.has(subject)) shared += 1;
  const dice = lexicalDice(a.terms, b.terms);
  if (shared === 0 && dice < SEMANTICIZE_DICE) return 0;
  return shared + dice;
}

/**
 * One cluster per episode written since `since`, oldest seed first: the seed and its neighbours. A cluster with too
 * few episodes or sessions, one whose seed a Sleep note already cites, and one whose episodes an earlier cluster
 * holds are dropped.
 */
function clustersOf(
  episodes: readonly Member[],
  notes: readonly Member[],
  since: number | undefined,
  minEpisodes: number,
): readonly Cluster[] {
  const cited = new Set(notes.flatMap((note) => note.sleepCites));
  const seeds = episodes
    .filter((episode) => since === undefined || episode.writtenAt > since)
    .sort((a, b) => a.writtenAt - b.writtenAt || a.id.localeCompare(b.id));
  const clusters: Cluster[] = [];
  const held: ReadonlySet<string>[] = [];
  for (const seed of seeds) {
    if (cited.has(seed.id)) continue;
    const neighbours = episodes
      .filter((episode) => episode.id !== seed.id)
      .map((episode) => ({ episode, score: affinity(seed, episode) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.episode.writtenAt - b.episode.writtenAt || a.episode.id.localeCompare(b.episode.id))
      .slice(0, MAX_CLUSTER_EPISODES - 1)
      .map(({ episode }) => episode);
    const members = [seed, ...neighbours];
    const sessions = new Set(members.flatMap((episode) => (episode.session === undefined ? [] : [episode.session])));
    if (members.length < minEpisodes || sessions.size < MIN_SESSIONS) continue;
    const ids = new Set(members.map((episode) => episode.id));
    if (held.some((earlier) => [...ids].every((id) => earlier.has(id)))) continue;
    held.push(ids);
    const related = notes
      .map((note) => {
        const citing = note.sleepCites.some((id) => ids.has(id));
        return { note, score: (citing ? 10 : 0) + affinity(seed, note) };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.note.id.localeCompare(b.note.id))
      .slice(0, MAX_CLUSTER_NOTES)
      .map(({ note }) => note);
    clusters.push({ seedAt: seed.writtenAt, episodes: members, notes: related });
  }
  return clusters;
}

/** S1, S2, ... per distinct session in the cluster, in episode order: the model sees grouping, never ids. */
function sessionLabels(episodes: readonly Member[]): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const episode of episodes) {
    if (episode.session !== undefined && !labels.has(episode.session)) labels.set(episode.session, `S${labels.size + 1}`);
  }
  return labels;
}
